import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  PLUGIN_VERSION,
  UI_PROJECT_PREVIEW_CHARS,
  UI_SNAPSHOT_PATH,
  UI_SNAPSHOT_SCHEMA,
  buildUiSnapshot,
  registerUiSnapshotRoute,
} from '../lib/ui-snapshot.js'

const NOW = Date.UTC(2026, 11, 19, 14, 30, 0)

function fakeEngine({ failStatus = false, failProject = false } = {}) {
  const calls = { status: 0, memory: 0, project: 0 }
  return {
    calls,
    status(session) {
      calls.status += 1
      if (failStatus) throw new Error('status exploded')
      return {
        enabled: true,
        running: false,
        scheduled: false,
        snapshotReady: true,
        hasSnapshot: true,
        coveredMessages: 8,
        summaryChars: 1234,
        updatedAt: NOW - 20000,
        snapshotRoute: 'demo-provider/DeepSeek-V4.1-Flash',
        currentRoute: 'demo-provider/DeepSeek-V4.1-Flash',
        conversationMessages: 12,
        eligibleMessages: 10,
        rewrites: 3,
        lastRewriteAt: NOW - 5000,
        lastAttemptAt: NOW - 22000,
        lastSuccessAt: NOW - 20000,
        lastError: null,
        failures: 0,
        memoryReady: true,
        memoryFocusId: 'n2',
        memoryFocusTitle: 'Wire the visual panel',
        memoryNodeCount: 2,
        memoryReactivateNodes: ['n1'],
        timerPending: false,
        // Deliberately present in engine status and must never reach the wire:
        state: { session: { secret: 'RAW-SESSION-SECRET' } },
        promise: Promise.resolve('SECRET-PROMISE'),
      }
    },
    memoryStatus() {
      calls.memory += 1
      return {
        enabled: true,
        ready: true,
        coveredCount: 8,
        updatedAt: NOW - 19000,
        lastError: null,
        failures: 0,
        plan: {
          version: 2,
          goal: 'Ship a native rolling-compression dashboard',
          focus: { nodeId: 'n2', reason: 'Current implementation is the active mainline.' },
          mustKeep: ['keep the goal'],
          canCompress: ['old research'],
          branchState: ['branch parked'],
          nodes: [
            {
              id: 'n1', title: 'Inspect slots', kind: 'research', role: 'support', status: 'done',
              parentId: null, dependsOn: [], summary: 'Read the installed slot contract.', evidence: [0, 2],
              rehydrateWhen: 'If the dock registration breaks.', extra: 'DROPPED',
            },
            {
              id: 'n2', title: 'Wire the visual panel', kind: 'subtask', role: 'spine', status: 'active',
              parentId: 'n1', dependsOn: ['n1'], summary: 'Register the composer dock and render derived state.', evidence: [4],
              rehydrateWhen: '',
            },
          ],
          reactivate: [{ nodes: ['n1'], reason: 'Confirm the slot contract while wiring.' }],
          rehydrateRules: [{ id: 'r1', when: 'If registration fails', nodes: ['n1'], instruction: 'Read the original contract again.' }],
        },
      }
    },
    projectStatus() {
      calls.project += 1
      if (failProject) throw new Error('project exploded')
      return {
        enabled: true,
        available: true,
        reason: null,
        scopeRoot: 'C:\\workspace\\project',
        running: false,
        waitingTimedRefresh: false,
        indexReady: true,
        text: `PROJECT-INDEX-HEAD-${'P'.repeat(UI_PROJECT_PREVIEW_CHARS)}-PROJECT-INDEX-TAIL-SECRET`,
        updatedAt: NOW - 60000,
        sessionsTotal: 12,
        sessionsSelected: 10,
        sessionsSynthesized: 10,
        sessionsIncludedInPrompt: 9,
        sessionsOmitted: 3,
        dossiersCached: 10,
        lastDossierFailures: 1,
        refreshMs: 300000,
        route: { provider: 'demo-provider', model: 'DeepSeek-V4.1-Flash', secret: 'ROUTE-SECRET' },
        lastAttemptAt: NOW - 61000,
        lastError: null,
        privateField: 'UNKNOWN-STATUS-FIELD',
      }
    },
  }
}

function responseRecorder() {
  const response = {
    statusCode: 0,
    headers: {},
    body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    end(body = '') { this.body += body },
  }
  return response
}

test('UI snapshot is a bounded JSON projection with no raw status object or full project text', () => {
  const session = { id: 'session-ui-1' }
  const snapshot = buildUiSnapshot(fakeEngine(), session, { now: () => NOW })
  assert.equal(snapshot.schema, UI_SNAPSHOT_SCHEMA)
  assert.equal(snapshot.pluginVersion, PLUGIN_VERSION)
  assert.equal(snapshot.generatedAt, '2026-12-19T14:30:00.000Z')
  assert.equal(snapshot.enabled, true)
  assert.equal(snapshot.snapshotReady, true)
  assert.equal(snapshot.coveredMessages, 8)
  assert.equal(snapshot.conversationMessages, 12)
  assert.equal(snapshot.eligibleMessages, 10)
  assert.equal(snapshot.summaryChars, 1234)
  assert.equal(snapshot.rewrites, 3)
  assert.equal(snapshot.memory.ready, true)
  assert.equal(snapshot.memory.focusId, 'n2')
  assert.equal(snapshot.memory.nodes.length, 2)
  assert.deepEqual(snapshot.memory.nodes[0].dependsOn, [])
  assert.deepEqual(snapshot.memory.nodes[0].evidence, [0, 2])
  assert.deepEqual(snapshot.memory.autoReactivateNodes, ['n1'])
  assert.equal('extra' in snapshot.memory.nodes[0], false)
  assert.equal(snapshot.memory.nodes[0].rehydrateWhen, 'If the dock registration breaks.')
  assert.deepEqual(snapshot.memory.reactivate, [{ nodes: ['n1'], reason: 'Confirm the slot contract while wiring.' }])
  assert.equal(snapshot.memory.rehydrateRules[0].id, 'r1')
  assert.equal(snapshot.project.indexReady, true)
  assert.equal(snapshot.project.previewChars, UI_PROJECT_PREVIEW_CHARS + 19 + 26)
  assert.equal(snapshot.project.preview.length, UI_PROJECT_PREVIEW_CHARS)
  assert.equal(snapshot.project.previewTruncated, true)
  assert.deepEqual(snapshot.project.route, { provider: 'demo-provider', model: 'DeepSeek-V4.1-Flash' })
  assert.equal(snapshot.project.lastDossierFailures, 1)
  assert.equal(snapshot.project.refreshMs, 300000)
  const serialized = JSON.stringify(snapshot)
  for (const forbidden of ['RAW-SESSION-SECRET', 'SECRET-PROMISE', 'ROUTE-SECRET', 'UNKNOWN-STATUS-FIELD', 'PROJECT-INDEX-TAIL-SECRET']) {
    assert.equal(serialized.includes(forbidden), false, `snapshot leaked ${forbidden}`)
  }
  assert.equal('state' in snapshot || 'promise' in snapshot, false)
  assert.equal('text' in snapshot.project, false)
  assert.equal('privateField' in snapshot.project, false)
  assert.equal('messages' in snapshot, false)
  assert.doesNotThrow(() => JSON.parse(serialized))
})

test('UI snapshot handles empty, disabled and unavailable states with stable defaults', () => {
  const engine = {
    status() {
      return {
        enabled: false, running: false, scheduled: false, snapshotReady: false, hasSnapshot: false,
        coveredMessages: 0, summaryChars: 0, updatedAt: null, currentRoute: null, conversationMessages: 1,
        eligibleMessages: 0, rewrites: 0, lastError: null, memoryReactivateNodes: [],
      }
    },
    memoryStatus() { return { enabled: true, ready: false, coveredCount: 0, updatedAt: null, plan: null, lastError: null, failures: 0 } },
    projectStatus() { return { enabled: true, available: false, reason: '缺少 sessionQuery 服务' } },
  }
  const snapshot = buildUiSnapshot(engine, { id: 'short' }, { now: () => NOW })
  assert.equal(snapshot.enabled, false)
  assert.equal(snapshot.memory.ready, false)
  assert.deepEqual(snapshot.memory.nodes, [])
  assert.equal(snapshot.memory.focusId, null)
  assert.equal(snapshot.project.available, false)
  assert.equal(snapshot.project.reason, '缺少 sessionQuery 服务')
  assert.equal(snapshot.project.indexReady, false)
  assert.equal(snapshot.project.preview, '')
  assert.equal(snapshot.project.refreshMs, null)
  assert.throws(() => buildUiSnapshot(engine, null), /当前对话未打开/)
  assert.throws(() => buildUiSnapshot(null, { id: 'x' }), /增量压缩引擎不可用/)
})

test('snapshot route is exact, authenticated, owner-only, GET-only and never creates state for closed sessions', () => {
  let options
  const dispose = () => {}
  const webServer = { register(route) { options = route; return dispose } }
  const engine = fakeEngine()
  const session = { id: 'session /odd' }
  const sessions = { get(id) { return id === session.id ? session : undefined } }
  const returned = registerUiSnapshotRoute(webServer, { engine, getSessions: () => sessions, version: '9.9.9-test' })
  assert.equal(returned, dispose)
  assert.equal(options.kind, 'exact')
  assert.equal(options.path, UI_SNAPSHOT_PATH)
  assert.equal(options.auth, 'required')
  assert.equal(typeof options.handler, 'function')

  const owner = { principal: { kind: 'owner' } }
  const call = (overrides = {}) => {
    const req = { method: 'GET', url: `/ctxpack/ui/snapshot?sessionId=${encodeURIComponent(session.id)}`, ...overrides }
    const res = responseRecorder()
    options.handler(req, res, 'peer' in overrides ? overrides.peer : owner)
    return res
  }
  const ok = call()
  assert.equal(ok.statusCode, 200)
  assert.equal(ok.headers['content-type'], 'application/json; charset=utf-8')
  assert.equal(ok.headers['cache-control'], 'no-store')
  assert.equal(ok.headers['x-content-type-options'], 'nosniff')
  const body = JSON.parse(ok.body)
  assert.equal(body.schema, UI_SNAPSHOT_SCHEMA)
  assert.equal(body.pluginVersion, '9.9.9-test')
  assert.equal(body.enabled, true)
  assert.equal(engine.calls.status, 1)

  const denied = call({ peer: { principal: { kind: 'viewer' } } })
  assert.equal(denied.statusCode, 403)
  assert.equal(JSON.parse(denied.body).code, 'forbidden')
  assert.equal(denied.body.includes('Ship a native'), false)

  const noPeer = call({ peer: undefined })
  assert.equal(noPeer.statusCode, 403)

  const post = call({ method: 'POST' })
  assert.equal(post.statusCode, 405)
  assert.equal(post.headers.allow, 'GET')
  assert.equal(JSON.parse(post.body).code, 'method-not-allowed')

  const missing = responseRecorder()
  options.handler({ method: 'GET', url: '/ctxpack/ui/snapshot' }, missing, owner)
  assert.equal(missing.statusCode, 400)
  assert.equal(JSON.parse(missing.body).code, 'bad-request')

  const closed = responseRecorder()
  options.handler({ method: 'GET', url: '/ctxpack/ui/snapshot?sessionId=not-open' }, closed, owner)
  assert.equal(closed.statusCode, 404)
  assert.equal(JSON.parse(closed.body).code, 'session-not-open')
  assert.equal(engine.calls.status, 1, 'closed session must not call engine.status')

  const noSessions = responseRecorder()
  registerUiSnapshotRoute({ register(route) { options = route; return dispose } }, { engine, getSessions: () => undefined })
  options.handler({ method: 'GET', url: `/ctxpack/ui/snapshot?sessionId=${encodeURIComponent(session.id)}` }, noSessions, owner)
  assert.equal(noSessions.statusCode, 404)
  assert.equal(JSON.parse(noSessions.body).code, 'session-not-open')
})

test('snapshot route contains engine failures as JSON instead of leaking a stack or crashing', () => {
  let options
  registerUiSnapshotRoute(
    { register(route) { options = route; return () => {} } },
    { engine: fakeEngine({ failStatus: true }), getSessions: () => ({ get: id => ({ id }) }) },
  )
  const res = responseRecorder()
  options.handler({ method: 'GET', url: '/ctxpack/ui/snapshot?sessionId=boom' }, res, { principal: { kind: 'owner' } })
  assert.equal(res.statusCode, 500)
  const body = JSON.parse(res.body)
  assert.equal(body.code, 'snapshot-failed')
  assert.match(body.message, /status exploded/)
  assert.equal('stack' in body, false)
})

test('plugin version in the UI snapshot module matches package.json', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.version, PLUGIN_VERSION)
  assert.equal(pkg.exports['./client'], './client.js')
  assert.equal(pkg.dsh.client.platform, 'web')
  assert.ok(pkg.files.includes('client.js'))
})
