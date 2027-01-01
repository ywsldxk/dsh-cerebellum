import test from 'node:test'
import assert from 'node:assert/strict'
import { IncrementalCompressionEngine, consumeSummaryStream } from '../lib/engine.js'
import { MemoryStateStore } from '../lib/store.js'
import { conversationOf, SUMMARY_PURPOSE, FORWARD_PURPOSE } from '../lib/messages.js'
import { FakeLlm, FakeSession, deferred, scriptedStream, mainRequest, seedConversation } from './helpers.js'

const quietLogger = { info() {}, warn() {} }

function makeEngine(llm, config = {}, store = new MemoryStateStore()) {
  return new IncrementalCompressionEngine({
    llm,
    store,
    logger: quietLogger,
    config: { injectMode: 'selective-prefix', backgroundMode: 'clean-incremental', backgroundTwoPass: true, backgroundReasoningEffort: 'inherit',  recentMessages: 6, minNewMessages: 2, minNewCharsWithMsgs: 0, summaryMaxTokens: 1000, summaryMaxChars: 4000, timeoutMs: 5000, projectIndexEnabled: false, memoryFocusEnabled: false, ...config },
  })
}

test('new conversations are disabled: no background call and no request rewrite', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const llm = new FakeLlm(() => { throw new Error('must not be called') })
  const engine = makeEngine(llm)
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null)
  assert.equal(engine.kick(session), false)
  await engine.settle(session.id)
  assert.equal(llm.calls.length, 0)
  const status = engine.status(session)
  assert.equal(status.enabled, false)
  assert.equal(status.snapshotReady, false)
  engine.dispose()
})

test('enable -> background summary inherits DSH route/config -> main rewrite uses ready snapshot', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const llm = new FakeLlm(() => scriptedStream('SUMMARY v1: alpha was read; task 1 done.'))
  const store = new MemoryStateStore()
  const engine = makeEngine(llm, {}, store)
  const before = mainRequest(session)

  await engine.setEnabled(session, true)
  await engine.settle(session.id)
  assert.equal(store.saves > 0, true)
  assert.equal(llm.calls.length, 1)
  const call = llm.calls[0]
  // Model route and call controls inherited from DSH request/header.
  assert.equal(call.provider, 'demo-provider')
  assert.equal(call.model, 'DeepSeek-V4.1-Flash')
  assert.equal(call.reasoningEffort, 'high')
  assert.equal(call.temperature, 0.2)
  // Output cap is bounded for the auxiliary call without exceeding the DSH header cap.
  assert.equal(call.maxTokens, 1000)
  assert.equal(call.purpose, SUMMARY_PURPOSE)
  assert.equal(call.sessionId, session.id)
  assert.ok(call.signal instanceof AbortSignal)
  assert.equal('tools' in call, false)
  assert.equal(call.messages.length, 1)
  const prompt = call.messages[0].content[0].text
  assert.match(prompt, /TURN1: read file alpha and report/)
  assert.match(prompt, /ALPHA CONTENTS/)
  assert.match(prompt, /TURN2 ANSWER/)
  assert.doesNotMatch(prompt, /WORKSPACE RULES/, 'injected static instructions stay outside the rolling summary')
  assert.doesNotMatch(prompt, /TURN5 ANSWER/, 'recent tail stays verbatim and is not yet summarized')

  const status = engine.status(session)
  assert.equal(status.enabled, true)
  assert.equal(status.snapshotReady, true)
  assert.equal(status.coveredMessages, 7)
  assert.equal(status.snapshotRoute, 'demo-provider/DeepSeek-V4.1-Flash')
  assert.equal(status.running, false)

  const rewritten = engine.rewriteIfReady(before)
  assert.ok(rewritten, 'a ready snapshot must rewrite the next main request')
  assert.notEqual(rewritten, before)
  assert.equal(rewritten.purpose, FORWARD_PURPOSE)
  assert.equal('toolHistory' in rewritten, false)
  assert.equal(rewritten.tools, before.tools)
  assert.equal(rewritten.provider, before.provider)
  assert.equal(rewritten.model, before.model)
  assert.equal(rewritten.sessionId, before.sessionId)
  assert.equal(rewritten.signal, before.signal)
  assert.equal('purpose' in before, false, 'original request stays untouched')
  const rewrittenConv = conversationOf(rewritten.messages)
  assert.ok(rewrittenConv[0].content.some(b => b.text?.includes('SUMMARY v1: alpha was read; task 1 done.')))
  assert.equal(rewrittenConv.length, conversationOf(before.messages).length - status.coveredMessages + 1)
  assert.ok(rewritten.messages.some(m => m.source?.kind === 'agent-instructions'))
  assert.ok(rewritten.messages.some(m => m.source?.kind === 'skill-catalog'))
  assert.equal(rewritten.messages.some(m => m.role === 'developer'), false)
  assert.equal(engine.rewriteIfReady(rewritten), null, 'forwarded auxiliary requests must pass through')
  assert.equal(engine.rewriteIfReady({ ...before, purpose: 'compaction' }), null)
  assert.equal(engine.status(session).rewrites, 1)
  engine.dispose()
})

test('main path never waits for an in-flight background job; a previous snapshot remains usable', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const gate1 = deferred()
  const gate2 = deferred()
  const gates = [gate1, gate2]
  const llm = new FakeLlm((options, n) => scriptedStream(`SUMMARY v${n}`, { gate: gates[n - 1], signal: options.signal }))
  const engine = makeEngine(llm)
  await engine.setEnabled(session, true)

  // Let the zero-delay timer launch the first background job, but hold the model response.
  await new Promise(resolve => setTimeout(resolve, 8))
  assert.equal(engine.status(session).running, true)
  assert.equal(engine.status(session).snapshotReady, false)
  const started = Date.now()
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null, 'no snapshot yet => original request, immediately')
  assert.ok(Date.now() - started < 50)
  gate1.resolve()
  await engine.settle(session.id)
  assert.equal(engine.status(session).snapshotReady, true)

  // More turns arrive; start a second background update and hold it open.
  session.human('TURN6: new work arrives')
  session.assistant('TURN6 ANSWER: new work acknowledged')
  engine.kick(session)
  await new Promise(resolve => setTimeout(resolve, 8))
  assert.equal(llm.calls.length, 2)
  assert.equal(engine.status(session).running, true)

  // The main request uses the old ready snapshot without awaiting the second job.
  const request = mainRequest(session)
  const t0 = performance.now()
  const rewritten = engine.rewriteIfReady(request)
  const elapsed = performance.now() - t0
  assert.ok(rewritten, 'previous completed snapshot must still be available')
  assert.ok(elapsed < 50, `rewrite should be synchronous and fast, took ${elapsed}ms`)
  assert.ok(rewritten.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('SUMMARY v1'))))
  assert.ok(rewritten.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('TURN6: new work arrives'))))
  assert.equal(llm.calls.length, 2, 'main rewrite must not start another model call')
  assert.equal(engine.status(session).coveredMessages, 7, 'still the last completed snapshot')

  gate2.resolve()
  await engine.settle(session.id)
  const updated = engine.rewriteIfReady(request)
  assert.ok(updated.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('SUMMARY v2'))))
  assert.equal(engine.status(session).coveredMessages, 9)
  assert.equal(llm.calls[1].messages[0].content[0].text.includes('SUMMARY v1'), true, 'incremental prompt includes prior summary')
  assert.match(llm.calls[1].messages[0].content[0].text, /TURN3:/)
  assert.doesNotMatch(llm.calls[1].messages[0].content[0].text, /TURN1: read file alpha/, 'already-covered messages are not resent')
  engine.dispose()
})

test('a failed background call never fails the main path; next turn can retry and recover', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const llm = new FakeLlm((options, n) => scriptedStream(n === 1 ? null : 'RECOVERED SUMMARY', { error: n === 1 ? 'provider down' : null }))
  const engine = makeEngine(llm)
  await engine.setEnabled(session, true)
  await engine.settle(session.id)
  let status = engine.status(session)
  assert.equal(status.failures, 1)
  assert.match(status.lastError, /RATE_LIMIT/)
  assert.equal(status.snapshotReady, false)
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null)

  session.human('TURN6: continue')
  session.assistant('TURN6 ANSWER')
  engine.kick(session)
  await engine.settle(session.id)
  status = engine.status(session)
  assert.equal(llm.calls.length, 2)
  assert.equal(status.failures, 1)
  assert.equal(status.lastError, null)
  assert.equal(status.snapshotReady, true)
  assert.ok(engine.rewriteIfReady(mainRequest(session)))
  engine.dispose()
})

test('disable aborts in-flight work, stops rewriting and persists the per-session switch', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const gate = deferred()
  const llm = new FakeLlm(options => scriptedStream('SHOULD NOT LAND', { gate, signal: options.signal }))
  const store = new MemoryStateStore()
  const engine = makeEngine(llm, {}, store)
  await engine.setEnabled(session, true)
  await new Promise(resolve => setTimeout(resolve, 8))
  assert.equal(engine.status(session).running, true)
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null)

  await engine.setEnabled(session, false)
  await engine.settle(session.id)
  const status = engine.status(session)
  assert.equal(status.enabled, false)
  assert.equal(status.running, false)
  assert.equal(status.snapshotReady, false)
  assert.equal(status.lastError, null)
  assert.equal(store.values.get(session.id).enabled, false)
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null)
  engine.dispose()

  // Reload in a new engine: the conversation stays opt-out.
  const llm2 = new FakeLlm(() => scriptedStream('unused'))
  const engine2 = makeEngine(llm2, {}, store)
  assert.equal(engine2.status(session).enabled, false)
  assert.equal(engine2.kick(session), false)
  assert.equal(llm2.calls.length, 0)
  engine2.dispose()
})

test('state persists across engine restarts and survives snapshot validation', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const store = new MemoryStateStore()
  const llm = new FakeLlm(() => scriptedStream('PERSISTED SUMMARY'))
  const engine = makeEngine(llm, {}, store)
  await engine.setEnabled(session, true)
  await engine.settle(session.id)
  const request = mainRequest(session)
  assert.ok(engine.rewriteIfReady(request))
  engine.dispose()

  const llm2 = new FakeLlm(() => { throw new Error('must not call on restore') })
  const engine2 = makeEngine(llm2, {}, store)
  const status = engine2.status(session)
  assert.equal(status.enabled, true)
  assert.equal(status.snapshotReady, true)
  const restored = engine2.rewriteIfReady(request)
  assert.ok(restored)
  assert.ok(restored.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('PERSISTED SUMMARY'))))
  assert.equal(llm2.calls.length, 0)
  engine2.dispose()
})

test('surface changes invalidate the snapshot; background rebuilds from the new surface', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const llm = new FakeLlm((options, n) => scriptedStream(`REBUILD ${n}`))
  const engine = makeEngine(llm)
  await engine.setEnabled(session, true)
  await engine.settle(session.id)
  assert.ok(engine.rewriteIfReady(mainRequest(session)))

  // Simulate native DSH compaction replacing an early conversation message.
  const idx = session.messages.findIndex(m => m.source?.kind === 'user')
  session.messages[idx] = { ...session.messages[idx], content: [{ type: 'text', text: 'NATIVE COMPACTION REPLACEMENT' }] }
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null, 'stale prefix must not be rewritten')
  engine.kick(session, { force: true })
  await engine.settle(session.id)
  const status = engine.status(session)
  assert.equal(status.snapshotReady, true)
  assert.equal(llm.calls.length, 2)
  assert.match(llm.calls[1].messages[0].content[0].text, /NATIVE COMPACTION REPLACEMENT/)
  assert.doesNotMatch(llm.calls[1].messages[0].content[0].text, /REBUILD 1/, 'invalid old summary is not fed into a rebuilt baseline')
  const rewritten = engine.rewriteIfReady(mainRequest(session))
  assert.ok(rewritten)
  assert.ok(rewritten.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('REBUILD 2'))))
  engine.dispose()
})

test('reset discards summary and rebuilds without the old summary', async () => {
  const session = seedConversation(new FakeSession(), 5)
  const gate = deferred()
  const llm = new FakeLlm((options, n) => n === 1
    ? scriptedStream('OLD SUMMARY')
    : scriptedStream('FRESH SUMMARY', { gate, signal: options.signal }))
  const engine = makeEngine(llm)
  await engine.setEnabled(session, true)
  await engine.settle(session.id)
  assert.ok(engine.rewriteIfReady(mainRequest(session)))
  await engine.reset(session)
  assert.equal(engine.rewriteIfReady(mainRequest(session)), null, 'reset immediately stops using the old snapshot')
  await new Promise(resolve => setTimeout(resolve, 8))
  assert.equal(engine.status(session).running, true)
  assert.equal(llm.calls.length, 2)
  assert.doesNotMatch(llm.calls[1].messages[0].content[0].text, /OLD SUMMARY/)
  gate.resolve()
  await engine.settle(session.id)
  const rewritten = engine.rewriteIfReady(mainRequest(session))
  assert.ok(rewritten)
  assert.ok(rewritten.messages.some(m => m.role === 'user' && m.content.some(b => b.text?.includes('FRESH SUMMARY'))))
  engine.dispose()
})

test('batch respects maxInputChars while per-message clipping keeps a huge tool result bounded', async () => {
  const session = new FakeSession('session-batch')
  session.system()
  session.context('agent-instructions', 'KEEP RULES')
  session.human('first huge request')
  session.assistantTools([['read', {}, 'c1']])
  session.tool('Z'.repeat(30000), 'c1')
  session.assistant('first answer')
  for (let i = 2; i <= 6; i += 1) {
    session.human(`question ${i}`)
    session.assistant(`answer ${i}`)
  }
  const llm = new FakeLlm(() => scriptedStream('batch summary'))
  const engine = makeEngine(llm, { maxCharsPerMessage: 300, maxInputChars: 1000, minNewMessages: 1 })
  await engine.setEnabled(session, true)
  await engine.settle(session.id)
  assert.ok(llm.calls.length >= 1)
  const firstPrompt = llm.calls[0].messages[0].content[0].text
  assert.ok(firstPrompt.length < 1000 + 2000)
  assert.ok(firstPrompt.includes('chars omitted'))
  // Multiple batches may be needed; every call is bounded and the snapshot eventually covers everything eligible.
  for (const call of llm.calls) assert.ok(call.messages[0].content[0].text.length < 1000 + 2000)
  assert.equal(engine.status(session).snapshotReady, true)
  assert.ok(engine.status(session).coveredMessages > 0)
  engine.dispose()
})

test('consumeSummaryStream rejects truncated, empty, malformed and aborted output', async () => {
  const consume = text => consumeSummaryStream((async function* () {
    if (text !== null) yield { type: 'text-delta', index: 0, text }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })())
  assert.equal((await consume('hello')).text, 'hello')
  await assert.rejects(consume(''), /空内容/)
  await assert.rejects(consume(null), /空内容/)
  await assert.rejects(consumeSummaryStream((async function* () {
    yield { type: 'text-delta', index: 0, text: 'partial' }
    yield { type: 'finish', reason: { kind: 'max-tokens' } }
  })()), /token 上限/)
  await assert.rejects(consumeSummaryStream((async function* () { yield { type: 'text-delta', index: 0, text: 'x' } })()), /未返回终止状态/)
  const ac = new AbortController()
  ac.abort(new Error('cancelled'))
  await assert.rejects(consumeSummaryStream((async function* () {
    yield { type: 'finish', reason: { kind: 'stop' } }
  })(), ac.signal), /aborted/)
})
