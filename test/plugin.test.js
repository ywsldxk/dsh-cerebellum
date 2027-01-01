import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, inject, name } from '../lib/index.js'
import { FakeLlm, FakeSession, scriptedStream, mainRequest, seedConversation } from './helpers.js'

async function waitFor(fn, label, timeoutMs = 1500) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test('Host wiring: command registration, per-session toggle, stream pass-through and background rewrite', async () => {
  const previousHome = process.env.DSH_HOME
  const previousProfile = process.env.DSH_PROFILE
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-icc-plugin-'))
  process.env.DSH_HOME = tempHome
  process.env.DSH_PROFILE = 'unit-test'

  const events = new Map()
  const disposers = []
  let command
  let uiRoute
  let cleanup
  const llm = new FakeLlm(() => scriptedStream('WIRED BACKGROUND SUMMARY'))
  const ctx = {
    logger: { info() {}, warn() {} },
    llm,
    on(event, fn) {
      const list = events.get(event) ?? []
      list.push(fn)
      events.set(event, list)
      return () => {}
    },
    effect(fn) {
      const result = fn()
      if (typeof result === 'function') disposers.push(result)
      else if (result && typeof result.then === 'function') disposers.push(result)
      return () => {}
    },
    commands: {
      register(definition) {
        command = definition
        return () => { command = undefined }
      },
    },
    inject(dependencies, callback) {
      assert.deepEqual(dependencies, ['webServer'])
      callback({
        effect(fn) {
          const result = fn()
          if (typeof result === 'function') disposers.push(result)
          return () => {}
        },
        webServer: {
          register(route) {
            uiRoute = route
            return () => { uiRoute = undefined }
          },
        },
      })
    },
  }
  const session = seedConversation(new FakeSession('session-wired'), 5)
  const agent = { session }
  const run = rawInput => command.handler({ agent, rawInput, attachments: [], signal: new AbortController().signal })
  const request = mainRequest(session)
  let nextCalls = 0
  const next = () => { nextCalls += 1; return scriptedStream('ORIGINAL PASSTHROUGH') }

  try {
    assert.equal(name, 'incremental-context-compress')
    assert.deepEqual(inject, ['llm', 'commands'])
    apply(ctx, { injectMode: 'selective-prefix', backgroundMode: 'clean-incremental', recentMessages: 6, minNewMessages: 2, minNewCharsWithMsgs: 0, summaryMaxTokens: 512, timeoutMs: 3000, projectIndexEnabled: false, memoryFocusEnabled: false, backgroundTwoPass: true, backgroundReasoningEffort: 'inherit' })
    const streamListener = events.get('llm/stream')[0]
    const eventListener = events.get('session/event')[0]
    assert.ok(command)
    assert.equal(command.name, 'ctxpack')
    assert.equal(uiRoute?.path, '/ctxpack/ui/snapshot')
    assert.equal(uiRoute?.kind, 'exact')
    assert.equal(uiRoute?.auth, 'required')

    // Disabled by default: every main request goes to the untouched next().
    const status0 = await run(' status ')
    assert.equal(status0.kind, 'success')
    assert.match(status0.text, /增量上下文压缩（0\.8\.1）：未开启/)
    const passthrough = streamListener(request, next)
    for await (const _ of passthrough) { /* drain */ }
    assert.equal(nextCalls, 1)
    assert.equal(llm.calls.length, 0)
    const refreshOff = await run('refresh')
    assert.equal(refreshOff.kind, 'error')
    assert.match(refreshOff.text, /尚未开启/)
    const unknown = await run('bogus')
    assert.equal(unknown.kind, 'error')
    assert.match(unknown.text, /用法/)
    const memoryOff = await run(' memory show ')
    assert.equal(memoryOff.kind, 'error')
    assert.match(memoryOff.text, /任务记忆已关闭/)

    // Enable only this conversation's state; the command returns before the
    // background model answer exists.
    const on = await run('on')
    assert.equal(on.kind, 'success')
    assert.match(on.text, /已为当前对话开启/)
    await waitFor(async () => (await run('status')).text.includes('Epoch 快照：已提交'), 'background summary')
    assert.equal(llm.calls.length, 1)
    assert.equal(llm.calls[0].provider, 'demo-provider')

    // Durable state lives in this isolated DSH_HOME, not in the session log.
    const stateDir = path.join(tempHome, 'storages', 'dsh-incremental-context-compress', 'unit-test')
    const file = path.join(stateDir, 'session-wired.json')
    await waitFor(() => {
      if (!fs.existsSync(file)) return false
      try { return JSON.parse(fs.readFileSync(file, 'utf8')).snapshot !== null } catch { return false }
    }, 'durable snapshot write')
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.enabled, true)
    assert.equal(saved.snapshot.coveredCount, 7)
    assert.equal(seedConversation(new FakeSession('untouched'), 2).messages.length > 0, true)

    // Main request handler substitutes a new call marked with FORWARD_PURPOSE;
    // it does not call next() with the original frozen request and sends no await.
    const rewrittenStream = streamListener(request, next)
    assert.ok(rewrittenStream && typeof rewrittenStream[Symbol.asyncIterator] === 'function')
    assert.equal(nextCalls, 1, 'rewritten request must not call next() with the original request')
    assert.equal(llm.calls.length, 2)
    const forwarded = llm.calls[1]
    assert.equal(forwarded.purpose, 'incremental-context-compress-forward')
    assert.equal('toolHistory' in forwarded, false)
    assert.equal(forwarded.provider, request.provider)
    assert.equal(forwarded.model, request.model)
    assert.ok(forwarded.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('WIRED BACKGROUND SUMMARY'))))
    assert.ok(forwarded.messages.some(m => m.source?.kind === 'agent-instructions'))
    for await (const _ of rewrittenStream) { /* drain the forwarded stream */ }

    // A newly appended turn triggers non-blocking follow-up scheduling through
    // the session event hook (assistant/message, tool/result, turn/end).
    session.human('TURN6: continue wired test')
    session.assistant('TURN6 ANSWER')
    eventListener(session, { type: 'assistant/message' })
    await waitFor(() => llm.calls.length >= 3, 'third model call from event hook')
    const update = await run('status')
    assert.match(update.text, /增量上下文压缩（0\.8\.1）：已开启/)

    const off = await run('off')
    assert.equal(off.kind, 'success')
    assert.match(off.text, /已关闭当前对话/)
    const savedOff = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(savedOff.enabled, false)
    const afterOff = streamListener(mainRequest(session), next)
    for await (const _ of afterOff) { /* drain */ }
    assert.equal(nextCalls, 2, 'after off the original DSH request is dispatched')

    // /ctxpack reset drops the snapshot but keeps the enable flag; /ctxpack on
    // again is idempotent; status reflects each state.
    const onAgain = await run('on')
    assert.equal(onAgain.kind, 'success')
    const reset = await run('reset')
    assert.equal(reset.kind, 'success')
    assert.match(reset.text, /已丢弃旧摘要/)
    assert.equal((await run('status')).kind, 'success')
    await run('off')
  } finally {
    for (const dispose of disposers.reverse()) {
      try { await dispose() } catch { /* best effort */ }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousProfile === undefined) delete process.env.DSH_PROFILE
    else process.env.DSH_PROFILE = previousProfile
    fs.rmSync(tempHome, { recursive: true, force: true })
  }
})
