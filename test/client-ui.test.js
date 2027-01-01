import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const code = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
let captured
const vmContext = {
  window: { __ModuleLoader__: { load(value) { captured = value } } },
  console,
}
vm.runInNewContext(code, vmContext, { filename: 'client.js' })
const definition = captured

const ReactStub = {
  Fragment: Symbol('Fragment'),
  createElement() { throw new Error('render not needed for pure helper tests') },
  useCallback(fn) { return fn },
  useEffect() {},
  useId() { return 'test-id' },
  useMemo(fn) { return fn() },
  useRef(value) { return { current: value } },
  useState(value) { return [value, () => {}] },
}
const requireStub = id => {
  if (id === 'react') return ReactStub
  assert.equal(id, 'react-dom')
  return { createPortal() { throw new Error('render not needed for pure helper tests') } }
}
const mod = definition.factory(requireStub)
const T = mod.__test
const plain = value => JSON.parse(JSON.stringify(value))

test('client artifact registers the installed package id and browser baseline services', () => {
  assert.equal(definition.id, 'dsh-incremental-context-compress')
  assert.deepEqual(Array.from(mod.inject), ['slots', 'locale', 'remote'])
  assert.equal(typeof mod.apply, 'function')
  for (const name of ['coverageOf', 'computeLayout', 'timeAgo', 'formatCompact', 'statusView', 'readSnapshot', 'executeCommand', 'CSS']) {
    assert.ok(T[name], `missing test helper ${name}`)
  }
})

test('zh/en dictionaries have identical keys and placeholders; every literal UI key exists', () => {
  const zhKeys = Object.keys(T.ZH).sort()
  const enKeys = Object.keys(T.EN).sort()
  assert.deepEqual(zhKeys, enKeys)
  for (const key of zhKeys) {
    assert.ok(T.ZH[key].trim().length > 0, `empty zh copy for ${key}`)
    assert.ok(T.EN[key].trim().length > 0, `empty en copy for ${key}`)
    const placeholders = value => [...value.matchAll(/\{(\w+)\}/g)].map(match => match[1]).sort()
    assert.deepEqual(placeholders(T.ZH[key]), placeholders(T.EN[key]), `placeholder mismatch for ${key}`)
  }
  const literalKeys = [...code.matchAll(/\bt\('([^']+)'/g)].map(match => match[1])
  assert.ok(literalKeys.length > 50)
  for (const key of literalKeys) {
    assert.ok(key in T.ZH, `missing zh key ${key}`)
    assert.ok(key in T.EN, `missing en key ${key}`)
  }
  for (const kind of ['goal', 'constraint', 'research', 'prerequisite', 'subtask', 'decision', 'artifact', 'verification', 'risk']) {
    assert.ok(`kind.${kind}` in T.ZH)
  }
  for (const status of ['active', 'done', 'pending', 'failed', 'blocked', 'reopened', 'paused']) {
    assert.ok(`nodeStatus.${status}` in T.ZH)
  }
})

test('client apply registers a localized composer dock panel through ctx.slots.inject', () => {
  let registration
  let injectedKey
  let locale
  let component
  const disposers = []
  const ctx = {
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); return dispose },
    locale: {
      register(namespace, dictionaries) { locale = { namespace, dictionaries }; return () => {} },
      bind(namespace) { assert.equal(namespace, T.NS); return (key, params = {}) => T.ZH[key].replace(/\{(\w+)\}/g, (m, n) => params[n] ?? m) },
    },
    slots: {
      inject(key, callback) { injectedKey = key; return callback() },
      register(options, value) { registration = options; component = value; return () => {} },
    },
  }
  mod.apply(ctx)
  assert.equal(locale.namespace, T.NS)
  assert.equal(locale.dictionaries.zh, T.ZH)
  assert.equal(locale.dictionaries.en, T.EN)
  assert.equal(injectedKey, 'conversation.composer.dock')
  assert.equal(registration.name, 'conversation.composer.dock')
  assert.equal(registration.id, 'incremental-context-compress')
  assert.equal(registration.order, 20)
  assert.equal(registration.locale, T.NS)
  assert.equal(typeof component, 'function')
  assert.equal(disposers.length, 1)
})

test('coverageOf computes honest partial coverage and never counts an invalid snapshot', () => {
  assert.deepEqual(plain(T.coverageOf(null)), { covered: 0, goal: 0, ratio: 0, percent: 0, tail: 0, hasGoal: false })
  assert.deepEqual(plain(T.coverageOf({ snapshotReady: true, coveredMessages: 8, eligibleMessages: 10, conversationMessages: 12 })), {
    covered: 8, goal: 10, ratio: 0.8, percent: 80, tail: 4, hasGoal: true,
  })
  assert.deepEqual(plain(T.coverageOf({ snapshotReady: false, coveredMessages: 9, eligibleMessages: 10, conversationMessages: 12 })), {
    covered: 0, goal: 10, ratio: 0, percent: 0, tail: 12, hasGoal: true,
  })
  const short = T.coverageOf({ snapshotReady: true, coveredMessages: 0, eligibleMessages: 0, conversationMessages: 2 })
  assert.equal(short.hasGoal, false)
  assert.equal(short.ratio, 0)
})

test('computeLayout places dependencies before dependents and keeps cycles finite', () => {
  const nodes = [
    { id: 'a', dependsOn: [] },
    { id: 'b', dependsOn: ['a'] },
    { id: 'c', dependsOn: ['b'] },
    { id: 'd', dependsOn: ['a', 'missing', 'd'] },
    { id: 'e', dependsOn: [] },
  ]
  const layout = T.computeLayout(nodes)
  assert.equal(layout.positions.get('a').level, 0)
  assert.equal(layout.positions.get('e').level, 0)
  assert.equal(layout.positions.get('b').level, 1)
  assert.equal(layout.positions.get('d').level, 1)
  assert.equal(layout.positions.get('c').level, 2)
  assert.ok(layout.positions.get('a').x < layout.positions.get('b').x)
  assert.ok(layout.positions.get('b').x < layout.positions.get('c').x)
  assert.equal(layout.edges.length, 3)
  assert.equal(layout.width, 16 * 2 + 2 * 196 + 164)
  assert.equal(layout.height, 16 * 2 + 67 + 52)
  assert.equal(layout.maxRows, 2)
  assert.equal(layout.maxLevel, 2)
  assert.ok(layout.edges.every(edge => edge.d.startsWith('M ') && Number.isFinite(edge.dotX) && Number.isFinite(edge.dotY)))

  const cyclic = T.computeLayout([{ id: 'x', dependsOn: ['y'] }, { id: 'y', dependsOn: ['x'] }])
  assert.equal(cyclic.positions.size, 2)
  assert.ok(cyclic.width > 0 && cyclic.height > 0)
  assert.ok(cyclic.maxLevel <= 32)
  assert.equal(cyclic.edges.length, 2)
  assert.deepEqual(T.computeLayout([]).positions.size, 0)
  assert.equal(T.computeLayout([]).edges.length, 0)
})

test('timeAgo and formatCompact use stable localized UI units', () => {
  const t = (key, params = {}) => T.ZH[key].replace(/\{(\w+)\}/g, (m, n) => params[n] ?? m)
  const now = Date.UTC(2026, 11, 19, 14, 0, 0)
  assert.equal(T.timeAgo(null, t, now), '尚未更新')
  assert.equal(T.timeAgo(new Date(now - 3000).toISOString(), t, now), '刚刚更新')
  assert.equal(T.timeAgo(new Date(now - 42000).toISOString(), t, now), '42 秒前更新')
  assert.equal(T.timeAgo(new Date(now - 3 * 60000).toISOString(), t, now), '3 分钟前更新')
  assert.equal(T.timeAgo(new Date(now - 2 * 3600000).toISOString(), t, now), '2 小时前更新')
  assert.equal(T.timeAgo(new Date(now - 2 * 86400000).toISOString(), t, now), '2 天前更新')
  assert.equal(T.formatCompact(999), '999')
  assert.equal(T.formatCompact(1234), '1.2k')
  assert.equal(T.formatCompact(12345), '12.3k')
  assert.equal(T.formatCompact(123456), '123k')
  assert.equal(T.formatCompact(1500000), '1.5M')
})

test('statusView prioritizes off, running, error, scheduled, ready and waiting states', () => {
  const t = (key, params = {}) => T.ZH[key].replace(/\{(\w+)\}/g, (m, n) => params[n] ?? m)
  assert.equal(T.statusView(null, t, null).tone, 'off')
  assert.equal(T.statusView(null, t, { message: 'offline' }).label, T.ZH['error.snapshotFetch'])
  const base = {
    enabled: true, running: false, scheduled: false, snapshotReady: true, hasSnapshot: true,
    coveredMessages: 8, eligibleMessages: 10, conversationMessages: 12, lastError: null,
  }
  assert.equal(T.statusView({ ...base, enabled: false }, t).label, T.ZH['status.off'])
  assert.equal(T.statusView({ ...base, running: true }, t).label, T.ZH['status.running'])
  assert.equal(T.statusView({ ...base, lastError: 'boom' }, t).label, T.ZH['status.error'])
  assert.equal(T.statusView({ ...base, scheduled: true }, t).label, T.ZH['status.scheduled'])
  assert.equal(T.statusView(base, t).label, T.ZH['status.ready'])
  assert.equal(T.statusView({ ...base, snapshotReady: false }, t).label, T.ZH['status.waiting'])
})

test('readSnapshot encodes the session id, rejects bad schemas and surfaces HTTP status', async () => {
  const savedFetch = vmContext.fetch
  try {
    vmContext.window.location = { origin: 'http://127.0.0.1:46089' }
    let requested
    vmContext.fetch = async (url, options) => {
      requested = { url, options }
      return { ok: true, status: 200, async json() { return { schema: 'ctxpack.ui.v1', enabled: true } } }
    }
    const snapshot = await T.readSnapshot('session a/b')
    assert.equal(snapshot.enabled, true)
    assert.equal(requested.url, 'http://127.0.0.1:46089/ctxpack/ui/snapshot?sessionId=session%20a%2Fb')
    assert.equal(requested.options.method, 'GET')
    assert.equal(requested.options.credentials, 'same-origin')
    assert.equal(requested.options.cache, 'no-store')

    vmContext.fetch = async () => ({ ok: true, status: 200, async json() { return { schema: 'wrong' } } })
    await assert.rejects(() => T.readSnapshot('s'), /unexpected snapshot schema/)

    vmContext.fetch = async () => ({ ok: false, status: 404, async json() { return { message: '当前对话未打开' } } })
    await assert.rejects(() => T.readSnapshot('s'), error => {
      assert.equal(error.message, '当前对话未打开')
      assert.equal(error.httpStatus, 404)
      return true
    })
  } finally {
    delete vmContext.window.location
    if (savedFetch === undefined) delete vmContext.fetch
    else vmContext.fetch = savedFetch
  }
})

test('executeCommand unwraps the Host command execution and preserves failures', async () => {
  const calls = []
  const ctx = {
    remote: {
      commands: {
        async execute(...args) {
          calls.push(args)
          return { ok: true, value: { commandId: 'c1', result: { kind: 'success', text: 'ok' } } }
        },
      },
    },
  }
  const result = await T.executeCommand(ctx, 'session-1', '/ctxpack on')
  assert.equal(result.kind, 'success')
  assert.equal(result.text, 'ok')
  assert.deepEqual(plain(calls[0]), ['session-1', '/ctxpack on', []])

  ctx.remote.commands.execute = async () => ({ ok: true, value: { commandId: 'c2', result: { kind: 'error', text: 'nope' } } })
  await assert.rejects(() => T.executeCommand(ctx, 's', '/ctxpack refresh'), /nope/)
  ctx.remote.commands.execute = async () => ({ ok: true, value: undefined })
  await assert.rejects(() => T.executeCommand(ctx, 's', '/ctxpack missing'), /command not found/)
  ctx.remote.commands.execute = async () => ({ ok: false, error: { message: 'offline' } })
  await assert.rejects(() => T.executeCommand(ctx, 's', '/ctxpack on'), /offline/)

  const cordisProxyCtx = {
    get(name) {
      if (name === 'remote:commands') {
        return {
          async execute(...args) {
            calls.push(['via-get', ...args])
            return { ok: true, value: { commandId: 'c3', result: { kind: 'success', text: 'via-get-ok' } } }
          },
        }
      }
      return undefined
    },
    get remote() {
      return {
        get commands() {
          throw new Error('cannot get property "remote:commands" without inject')
        },
      }
    },
  }
  const viaGet = await T.executeCommand(cordisProxyCtx, 'session-2', '/ctxpack on')
  assert.equal(viaGet.text, 'via-get-ok')
  assert.deepEqual(plain(calls.at(-1)), ['via-get', 'session-2', '/ctxpack on', []])
})

test('useSnapshot keeps its cached content when only the polling interval changes and ignores idle polls', async () => {
  const savedFetch = vmContext.fetch
  const savedSetInterval = vmContext.setInterval
  const savedClearInterval = vmContext.clearInterval
  const savedDocument = vmContext.document
  const timers = new Map()
  let timerId = 0
  const pendingFetches = []
  try {
    vmContext.window.location = { origin: 'http://127.0.0.1:46089' }
    vmContext.document = { hidden: false, addEventListener() {}, removeEventListener() {} }
    vmContext.setInterval = (fn, ms) => {
      const id = ++timerId
      timers.set(id, { fn, ms })
      return id
    }
    vmContext.clearInterval = id => timers.delete(id)
    vmContext.fetch = async () => new Promise(resolve => pendingFetches.push(resolve))

    // Tiny synchronous hook runtime sufficient for useSnapshot.
    const slots = []
    let cursor = 0
    let dirty = false
    let drawing = false
    let rootFn
    let latest
    let renderCount = 0
    let effects = []
    const changed = (a, b) => !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]))
    const schedule = () => {
      dirty = true
      if (!drawing) queueMicrotask(() => { if (dirty) draw() })
    }
    const hooks = {
      useState(initial) {
        const index = cursor++
        if (!(index in slots)) slots[index] = { value: typeof initial === 'function' ? initial() : initial }
        const slot = slots[index]
        return [slot.value, next => {
          const value = typeof next === 'function' ? next(slot.value) : next
          if (Object.is(value, slot.value)) return
          slot.value = value
          schedule()
        }]
      },
      useRef(initial) {
        const index = cursor++
        if (!(index in slots)) slots[index] = { current: initial }
        return slots[index]
      },
      useCallback(fn, deps) {
        const index = cursor++
        if (!(index in slots) || changed(slots[index].deps, deps)) slots[index] = { fn, deps }
        return slots[index].fn
      },
      useEffect(fn, deps) {
        const index = cursor++
        effects.push({ index, fn, deps })
      },
    }
    const draw = () => {
      do {
        dirty = false
        drawing = true
        cursor = 0
        effects = []
        latest = rootFn()
        renderCount += 1
        drawing = false
        for (const effect of effects) {
          const slot = slots[effect.index] || (slots[effect.index] = {})
          if ('deps' in slot && !changed(slot.deps, effect.deps)) continue
          if (typeof slot.cleanup === 'function') slot.cleanup()
          slot.deps = effect.deps
          slot.cleanup = effect.fn()
        }
      } while (dirty)
    }
    const second = definition.factory(id => {
      if (id === 'react') return hooks
      assert.equal(id, 'react-dom')
      return { createPortal() { throw new Error('not needed') } }
    })
    let interval = 3600
    rootFn = () => second.__test.useSnapshot('session-a', interval)
    rootFn()
    draw()
    const flush = () => new Promise(resolve => setTimeout(resolve, 0))
    const resolveFetch = async payload => {
      assert.equal(pendingFetches.length, 1)
      pendingFetches.shift()({ ok: true, status: 200, async json() { return payload } })
      await flush()
    }
    const snapshot = (extra = {}) => ({ schema: 'ctxpack.ui.v1', generatedAt: 't1', enabled: false, ...extra })

    assert.equal(timers.size, 1)
    assert.equal([...timers.values()][0].ms, 3600)
    await resolveFetch(snapshot())
    const cached = latest[0]
    assert.equal(cached.snapshot.enabled, false)
    assert.equal(pendingFetches.length, 0)

    // Opening switches 3600 -> 1800: same view object, no refetch, one timer.
    interval = 1800
    draw()
    await flush()
    assert.equal(latest[0], cached)
    assert.equal(pendingFetches.length, 0)
    assert.equal(timers.size, 1)
    assert.equal([...timers.values()][0].ms, 1800)

    // Idle poll: only generatedAt differs, so keep the state object and skip render.
    const beforeIdle = renderCount
    Array.from(timers.values())[0].fn()
    await resolveFetch(snapshot({ generatedAt: 't2' }))
    assert.equal(latest[0], cached)
    assert.equal(renderCount, beforeIdle)

    // Real change still reaches the UI.
    Array.from(timers.values())[0].fn()
    await resolveFetch(snapshot({ generatedAt: 't3', enabled: true }))
    assert.equal(latest[0].snapshot.enabled, true)
    assert.notEqual(latest[0], cached)
  } finally {
    delete vmContext.window.location
    if (savedFetch === undefined) delete vmContext.fetch
    else vmContext.fetch = savedFetch
    if (savedSetInterval === undefined) delete vmContext.setInterval
    else vmContext.setInterval = savedSetInterval
    if (savedClearInterval === undefined) delete vmContext.clearInterval
    else vmContext.clearInterval = savedClearInterval
    if (savedDocument === undefined) delete vmContext.document
    else vmContext.document = savedDocument
  }
})

test('client CSS uses host theme tokens instead of hard-coded palette values and includes reduced-motion handling', () => {
  assert.ok(T.CSS.includes('var(--dsw-alias-brand-primary)'))
  assert.ok(T.CSS.includes('@media (prefers-reduced-motion:reduce)'))
  assert.equal(/#[0-9a-f]{3,8}\b/i.test(T.CSS), false)
  assert.equal(/\brgba?\(/i.test(T.CSS), false)
  assert.ok(T.CSS.includes('.ctxp-switch[aria-checked="true"]'))
  assert.ok(T.CSS.includes('@media (max-width:760px)'))
  assert.ok(T.CSS.includes('.ctxp-floating .ctxp-panel'))
  assert.ok(T.CSS.includes('position:fixed'))
  assert.ok(T.CSS.includes('place-items:center'))
  assert.ok(T.CSS.includes('backdrop-filter:blur('))
  assert.match(T.CSS, /\.ctxp-bar\{[^}]*height:24px[^}]*border:0[^}]*background:transparent/s)
  assert.match(T.CSS, /\.ctxp-switch\{[^}]*width:28px;height:16px/s)
  assert.match(T.CSS, /\.ctxp-expand\{[^}]*border:0/s)
  assert.ok(T.CSS.includes('backdrop-filter:blur(14px) saturate(125%)'))
  assert.equal(T.CSS.includes('animation:ctxp-glass-in'), false)
  assert.match(T.CSS, /\.ctxp-floating \.ctxp-panel\{[^}]*animation:none/s)
})
