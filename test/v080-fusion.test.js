import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { IncrementalCompressionEngine } from '../lib/engine.js'
import { JsonStateStore } from '../lib/store.js'
import { ProjectIndexer } from '../lib/project-index.js'
import {
  COMPACTION_FORWARD_PURPOSE,
  FORWARD_PURPOSE,
  SUMMARY_PURPOSE,
  injectCompactionLedger,
  rewriteTailHandoff,
} from '../lib/messages.js'
import { buildCacheForkDirective, buildIncrementalLedgerPrompt } from '../lib/task-memory.js'
import { buildUiSnapshot } from '../lib/ui-snapshot.js'
import { scriptedStream } from './helpers.js'

function textMsg(role, text, extra = {}) {
  return { role, content: [{ type: 'text', text }], ...extra }
}

function makeFakeSession(id, messages, route = { provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max' }, cwd = '/app') {
  return {
    id,
    header: { cwd, createdAt: '2026-12-29T00:00:00Z' },
    deriveMessages: () => messages,
    requestHeader: () => ({ config: route }),
  }
}

test('0.8.0 lean prompts restore conditions, parkNodes, rehydrateRules, and conditional peer causal filter', () => {
  const noPeer = buildIncrementalLedgerPrompt({
    currentLedger: null,
    transcript: '[#0] work',
    coveredCount: 1,
    language: 'en',
    injectMode: 'tail-handoff',
  })
  assert.match(noPeer.system, /conditions/)
  assert.match(noPeer.system, /parkNodes/)
  assert.match(noPeer.system, /rehydrateRules/)
  assert.doesNotMatch(noPeer.system, /dropPeerIds/)

  const withPeer = buildIncrementalLedgerPrompt({
    currentLedger: null,
    transcript: '[#0] work',
    coveredCount: 1,
    peerCandidates: [{ sessionId: 'old-1', title: 'Prior run', text: 'Used port 18970' }],
    language: 'en',
    injectMode: 'tail-handoff',
  })
  assert.match(withPeer.system, /source:"peer:<sessionId>"/)
  assert.match(withPeer.system, /dropPeerIds/)

  const forkDir = buildCacheForkDirective({
    currentLedger: null,
    coveredCount: 6,
    peerCandidates: [{ sessionId: 'old-1', title: 'Prior run', text: 'Used port 18970' }],
    language: 'zh',
    injectMode: 'tail-handoff',
  })
  assert.match(forkDir, /严禁调用任何工具/)
  assert.match(forkDir, /conditions/)
  assert.match(forkDir, /parkNodes/)
  assert.match(forkDir, /dropPeerIds/)
})

test('default cache-fork replays system, tools, history and actual main effort, falls back safely, and counts tool-call attempts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-080-cf-'))
  try {
    const tools = [{ name: 'zeta' }, { name: 'alpha' }]
    const messages = [
      textMsg('system', 'MAIN_SYS_PROMPT'),
      textMsg('user', 'Task: refactor parser'),
      textMsg('assistant', 'Step 1 done'),
      textMsg('user', 'Step 2'),
      textMsg('assistant', 'Working on step 2'),
      textMsg('user', 'Step 3'),
      textMsg('assistant', 'TAIL_MSG'),
    ]
    const session = makeFakeSession('s-cf', messages, {
      provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'high',
    })
    const seen = []
    let callNo = 0
    const llm = {
      resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
      stream: (opts) => {
        seen.push(opts)
        callNo += 1
        if (callNo === 1) {
          // Simulate model attempting a tool call with empty text -> must count & not crash engine!
          return (async function* () {
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        return scriptedStream(JSON.stringify({
          goal: 'Refactor parser',
          constraints: ['No breaking API'],
          focus: { nodeId: 'A', phase: 'impl' },
          upsertNodes: [{ id: 'A', title: 'Parser', tier: 'spine', status: 'active', summary: 'Updating lexer', evidence: [1, 2] }],
          conditions: [{ id: 'c1', if: 'keep-api', because: 'downstream callers', affects: ['A'], reopenWhen: 'spec changes' }],
          parkNodes: [],
          rehydrateRules: [{ id: 'r1', when: 'test fails', nodes: ['A'] }],
        }))
      },
    }
    const engine = new IncrementalCompressionEngine({
      llm,
      store: new JsonStateStore({ dir }),
      logger: { info() {}, warn() {} },
      config: {
        enabledByDefault: true,
        injectMode: 'tail-handoff',
        backgroundReasoningEffort: 'none',
        recentMessages: 2,
        minNewMessages: 1,
        minNewCharsWithMsgs: 0,
        projectIndexEnabled: false,
      },
    })

    // Cold call before any main request -> falls back cleanly to clean-incremental.
    engine.kick(session, { force: true })
    await engine.settle('s-cf')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].tools, undefined)
    assert.equal(seen[0].reasoningEffort, 'off', 'standalone fallback uses configured none')
    assert.equal(engine.status(session).cacheForkFallbacks, 1)

    // Capture live main request prefix.
    const rw0 = engine.rewriteIfReady({
      sessionId: 's-cf',
      provider: 'gw',
      model: 'DeepSeek-V4.1-Flash',
      reasoningEffort: 'max',
      tools,
      toolHistory: { tools, updates: [] },
      messages,
    })
    assert.equal(rw0, null, 'tail-handoff below pressure must NOT rewrite main request!')

    // Push 2 more messages (total 8 conv, recent=2 -> cutoff=6 === fork.coveredCount):
    // 100% of covered range is already in the cached fork prefix -> NO redundant <new-messages>!
    messages.push(textMsg('user', 'Extra check'), textMsg('assistant', 'Extra reply'))
    engine.kick(session, { force: true })
    await engine.settle('s-cf')
    assert.equal(seen.length, 2)
    const forkReq = seen[1]
    assert.equal(forkReq.purpose, SUMMARY_PURPOSE)
    assert.equal(forkReq.reasoningEffort, 'max', 'use captured main effort over background config and session header')
    // Exact tools order preserved for KV cache alignment!
    assert.deepEqual(forkReq.tools.map(t => t.name), ['zeta', 'alpha'])
    assert.ok(forkReq.toolHistory)
    // First 7 messages match main prefix byte-for-byte; trailing message is the lean directive!
    assert.equal(forkReq.messages.length, 8)
    assert.equal(forkReq.messages[0].content[0].text, 'MAIN_SYS_PROMPT')
    assert.equal(forkReq.messages[6].content[0].text, 'TAIL_MSG')
    assert.match(forkReq.messages[7].content[0].text, /INTERNAL MEMORY CURATION|内部记忆策展/)
    assert.doesNotMatch(forkReq.messages[7].content[0].text, /<new-messages>/)
    assert.equal(engine.status(session).cacheForkCalls, 1)

    // A main request without an explicit effort must also be replayed as sent.
    engine.rewriteIfReady({
      sessionId: 's-cf',
      provider: 'gw',
      model: 'DeepSeek-V4.1-Flash',
      tools,
      messages: messages.slice(0, 7),
    })

    // Now push 2 MORE messages so end (8) > fork.coveredCount (6): only the delta appears in <new-messages>!
    messages.push(textMsg('user', 'Delta turn'), textMsg('assistant', 'Delta reply'))
    engine.kick(session, { force: true })
    await engine.settle('s-cf')
    assert.equal(seen.length, 3)
    assert.equal(Object.hasOwn(seen[2], 'reasoningEffort'), false)
    assert.equal(seen[2].messages.length, 8)
    assert.match(seen[2].messages[7].content[0].text, /<new-messages>/)
    assert.match(seen[2].messages[7].content[0].text, /Extra check/)
    assert.doesNotMatch(seen[2].messages[7].content[0].text, /Task: refactor parser/)

    // Verify memoryText() v2 ReferenceError bug is FIXED!
    const memOut = engine.memoryText(session)
    assert.match(memOut, /任务账本 v2/)
    assert.match(memOut, /Refactor parser/)

    // Verify UI snapshot exposes 0.8.0 fields & conditions.
    const snap = buildUiSnapshot(engine, session)
    assert.equal(snap.pluginVersion, '0.8.1')
    assert.equal(snap.backgroundMode, 'cache-fork')
    assert.equal(snap.injectMode, 'tail-handoff')
    assert.equal(snap.cacheForkCalls, 2)
    assert.equal(snap.cacheForkFallbacks, 1)
    assert.equal(snap.memory.conditions.length, 1)
    assert.equal(snap.memory.nodes[0].tier, 'spine')
    assert.equal(snap.memory.nodes[0].source, 'session')

    // Confirm tool-call-attempt counting on a dedicated engine.
    const cfEng2 = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536 }),
        stream: () => (async function* () {
          yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'tc1', name: 'bash', arguments: '{}' } }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })(),
      },
      store: new JsonStateStore({ dir }),
      logger: { info() {}, warn() {} },
      config: { enabledByDefault: true, injectMode: 'tail-handoff', backgroundMode: 'cache-fork', recentMessages: 1, minNewMessages: 1, minNewCharsWithMsgs: 0, projectIndexEnabled: false },
    })
    const s2 = makeFakeSession('s-cf-tc', messages)
    cfEng2.rewriteIfReady({ sessionId: 's-cf-tc', provider: 'gw', model: 'DeepSeek-V4.1-Flash', tools, messages })
    cfEng2.kick(s2, { force: true })
    await cfEng2.settle('s-cf-tc')
    assert.equal(cfEng2.status(s2).cacheForkToolCallAttempts, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.8.0 tail-handoff gates by relative pressure ratio, latches anchor for cache stability, injects before DSH compaction instruction, and resets on compaction/end', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-080-th-'))
  try {
    let pressureTokens = 10000 // well below warmup (100000*0.9=90000 -> warmup=64800, inject=79200)
    const tokenMeter = {
      contextPressure: () => ({ pressureTokens, contextWindow: 100000 }),
    }
    const compaction = { config: { thresholdRatio: 0.9, headroomTokens: 10000 } } // trigger=90000
    const messages = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Goal: ship clean release'),
      textMsg('assistant', 'Step 1 ok'),
      textMsg('user', 'Step 2'),
      textMsg('assistant', 'Step 2 ok'),
      textMsg('user', 'Step 3'),
      textMsg('assistant', 'Step 3 ok'),
    ]
    const session = makeFakeSession('s-th', messages)
    let bgCalls = 0
    const engine = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: () => {
          bgCalls += 1
          return scriptedStream(JSON.stringify({
            goal: 'Ship clean release',
            constraints: ['Preserve prefix cache'],
            focus: { nodeId: 'R', phase: 'release' },
            upsertNodes: [{ id: 'R', title: 'Release', tier: 'spine', status: 'active', summary: 'All checks green', evidence: [0, 1] }],
          }))
        },
      },
      store: new JsonStateStore({ dir }),
      tokenMeter,
      compaction,
      config: {
        enabledByDefault: true,
        injectMode: 'tail-handoff',
        injectIntoCompaction: true,
        backgroundMode: 'cache-fork',
        handoffWarmupRatio: 0.72, // 64,800
        handoffInjectRatio: 0.88, // 79,200
        recentMessages: 2,
        minNewMessages: 2,
        minNewCharsWithMsgs: 0,
        projectIndexEnabled: false,
      },
    })

    // Below warmup: 0 background calls, 0 rewrites!
    engine.kick(session)
    await engine.settle('s-th')
    assert.equal(bgCalls, 0)
    assert.equal(engine.rewriteIfReady({ sessionId: 's-th', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages }), null)

    // Cross warmup (70K >= 64.8K, < 79.2K): background runs, main still untouched!
    pressureTokens = 70000
    engine.kick(session)
    await engine.settle('s-th')
    assert.equal(bgCalls, 1)
    assert.equal(engine.rewriteIfReady({ sessionId: 's-th', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages }), null)

    // Cross inject (82K >= 79.2K): anchor card injected at tail, prefix intact!
    pressureTokens = 82000
    const rw1 = engine.rewriteIfReady({ sessionId: 's-th', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages })
    assert.ok(rw1)
    assert.equal(rw1.purpose, FORWARD_PURPOSE)
    // Leading 7 messages byte-identical!
    for (let i = 0; i < messages.length; i += 1) assert.deepEqual(rw1.messages[i], messages[i])
    assert.match(rw1.messages[7].content[0].text, /<task-memory-ledger>/)
    assert.equal(engine.status(session).tailInjections, 1)

    // Next turn adds 2 more messages: anchor stays LATCHED at index 7 (prefix stable)!
    messages.push(textMsg('user', 'Next'), textMsg('assistant', 'Done next'))
    const rw2 = engine.rewriteIfReady({ sessionId: 's-th', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages })
    assert.ok(rw2)
    assert.match(rw2.messages[7].content[0].text, /<task-memory-ledger>/)
    assert.equal(rw2.messages[8].content[0].text, 'Next')

    // DSH official `purpose: 'compaction'` call gets plain-Markdown notes (NO <task-memory-ledger> XML tags)!
    const cmpMsgs = [...messages, textMsg('user', 'You are performing a CONTEXT CHECKPOINT COMPACTION.')]
    const rwCmp = engine.rewriteIfReady({ sessionId: 's-th', provider: 'gw', model: 'DeepSeek-V4.1-Flash', purpose: 'compaction', messages: cmpMsgs })
    assert.ok(rwCmp)
    assert.equal(rwCmp.purpose, COMPACTION_FORWARD_PURPOSE)
    const injectedCmpText = rwCmp.messages[rwCmp.messages.length - 2].content[0].text
    assert.match(injectedCmpText, /Structured Task-Memory Notes|结构化任务记忆备忘/)
    assert.doesNotMatch(injectedCmpText, /<task-memory-ledger>|<\/task-memory-ledger>/)
    assert.match(injectedCmpText, /Ship clean release/)
    assert.match(rwCmp.messages[rwCmp.messages.length - 1].content[0].text, /CONTEXT CHECKPOINT COMPACTION/)
    // Idempotent: re-calling on already-injected messages returns null.
    assert.equal(injectCompactionLedger(rwCmp.messages, engine.memoryStatus(session).plan), null)
    assert.equal(engine.status(session).compactionInjections, 1)

    // Official compaction completes -> latch resets, stays quiet at low pressure!
    engine.onCompactionEnd(session)
    assert.equal(engine.status(session).compactionCount, 1)
    pressureTokens = 15000
    assert.equal(engine.rewriteIfReady({ sessionId: 's-th', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages }), null)

    // Standalone helper check: rewriteTailHandoff respects pending tool-call safety.
    const pendingToolMsgs = [...messages, { role: 'assistant', content: [{ type: 'tool-call', id: 'tc', name: 'bash', arguments: '{}' }] }]
    assert.equal(rewriteTailHandoff(pendingToolMsgs, { ledger: engine.memoryStatus(session).plan }, { injectLedger: true }), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.8.0 ProjectIndexer auto-skips single-session workspace (0 LLM calls) and forwards backgroundReasoningEffort', async () => {
  const seen = []
  const indexer = new ProjectIndexer({
    llm: {
      resolveModelInfo: async () => ({ defaultMaxTokens: 65536 }),
      stream: (opts) => { seen.push(opts); return scriptedStream('Dossier ok') },
    },
    query: {
      listSessions: async () => [{ header: { id: 'only-me', cwd: '/fresh-task', createdAt: '2026-12-29T00:00:00Z' } }],
    },
    persistence: {},
    sessions: { get: () => makeFakeSession('only-me', [textMsg('user', 'hi')], undefined, '/fresh-task') },
    store: { loadProject: () => null, saveProject: async () => {} },
    config: { projectIndexEnabled: true, skipSingleSessionProject: true, backgroundReasoningEffort: 'none' },
    isActive: () => true,
  })
  const sess = makeFakeSession('only-me', [textMsg('user', 'hi')], { provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max' }, '/fresh-task')
  const res = await indexer.ensureFresh(indexer.scopeForSession(sess), { force: false, manual: false })
  assert.equal(res.skipped, true)
  assert.equal(res.skippedReason, 'no-other-sessions')
  assert.equal(seen.length, 0)

  // With 2 sessions, dossier call forwards mapped effort ('none' -> 'off'), NOT 'max'!
  const seen2 = []
  const indexer2 = new ProjectIndexer({
    llm: {
      resolveModelInfo: async () => ({ defaultMaxTokens: 65536 }),
      stream: (opts) => { seen2.push(opts); return scriptedStream('Dossier summary text') },
    },
    query: {
      listSessions: async () => [
        { header: { id: 's1', cwd: '/proj', createdAt: '2026-12-29T00:00:00Z' } },
        { header: { id: 's2', cwd: '/proj', createdAt: '2026-12-29T00:01:00Z' } },
      ],
      readSurface: async () => ({ events: [{ type: 'user/message', data: { message: textMsg('user', 'hello project') } }] }),
    },
    persistence: {},
    sessions: { get: () => undefined },
    store: { loadProject: () => null, saveProject: async () => {} },
    config: { projectIndexEnabled: true, skipSingleSessionProject: true, backgroundReasoningEffort: 'none', projectSessionMaxTokens: 256, projectIndexMaxTokens: 512, projectIndexConcurrency: 1, projectIndexTimeoutMs: 5000, projectSessionInputChars: 4000, projectIndexInputChars: 8000, projectSessionMaxChars: 400, projectIndexMaxChars: 1000, maxCharsPerMessage: 500, projectIndexMaxSessions: 20 },
    isActive: () => true,
  })
  indexer2.touch(makeFakeSession('s1', [textMsg('user', 'hi')], { provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max' }, '/proj'))
  const res2 = await indexer2.ensureFresh(indexer2.scopeForSession(makeFakeSession('s1', [], undefined, '/proj')), { force: false, manual: false })
  assert.equal(res2.ok, true)
  assert.ok(seen2.length >= 2)
  assert.ok(seen2.every(req => req.reasoningEffort === 'off'))
})

test('0.8.0 audit regressions: 1-pass cache-fork >80K, post-compaction stale raw guard, empty-draft compaction fallback, anchor-aligned cache-fork', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-080-reg-'))
  try {
    // 1. >80K warm prefix covered in ONE single cache-fork pass!
    const bigMsgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Task A ' + 'x'.repeat(50000)),
      textMsg('assistant', 'Resp A ' + 'y'.repeat(50000)),
      textMsg('user', 'Task B ' + 'z'.repeat(50000)),
      textMsg('assistant', 'Tail 1'),
      textMsg('user', 'Tail 2'),
    ]
    const seen = []
    const eng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: (opts) => {
          seen.push(opts)
          return scriptedStream(JSON.stringify({
            goal: 'Big task',
            focus: { nodeId: 'B', phase: 'work' },
            upsertNodes: [{ id: 'B', title: 'Big', tier: 'spine', status: 'active', summary: 'One pass', evidence: [0, 1] }],
          }))
        },
      },
      store: new JsonStateStore({ dir }),
      tokenMeter: { contextPressure: () => ({ pressureTokens: 85000, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: { enabledByDefault: true, injectMode: 'tail-handoff', backgroundMode: 'cache-fork', recentMessages: 2, minNewMessages: 1, minNewCharsWithMsgs: 0, maxInputChars: 80000, projectIndexEnabled: false },
    })
    const sess = makeFakeSession('s-big', bigMsgs)
    eng.rewriteIfReady({ sessionId: 's-big', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: bigMsgs })
    eng.kick(sess, { force: true })
    await eng.settle('s-big')
    assert.equal(seen.length, 1, 'must cover >80K prefix in 1 cache-fork call, not slice into chunks')
    assert.equal(eng.status(sess).coveredMessages, 2, 'computeCutoff keeps safe user boundary at index 2 (not assistant index 3)')

    // 2. Empty draft ledger must NOT shadow valid snapshot ledger on purpose: 'compaction'!
    const st = eng.status(sess).state
    st.draft = { ...st.draft, ledger: { version: 2, goal: '', nodes: [] } }
    const cmpRw = eng.rewriteIfReady({ sessionId: 's-big', provider: 'gw', model: 'DeepSeek-V4.1-Flash', purpose: 'compaction', messages: [...bigMsgs, textMsg('user', 'CONTEXT CHECKPOINT COMPACTION')] })
    assert.ok(cmpRw)
    assert.match(cmpRw.messages[cmpRw.messages.length - 2].content[0].text, /Big task/)

    // 3. After anchor latches at >=0.88, cache-fork replays prefixMessages WITH <task-memory-ledger>!
    const rwAnchor = eng.rewriteIfReady({ sessionId: 's-big', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: bigMsgs })
    assert.ok(rwAnchor)
    bigMsgs.push(textMsg('assistant', 'More work'), textMsg('user', 'Check again'))
    eng.kick(sess, { force: true })
    await eng.settle('s-big')
    assert.equal(seen.length, 2)
    assert.ok(seen[1].messages.some(m => m.content?.[0]?.text?.includes('<task-memory-ledger>')), 'cache-fork must align with anchored prefix sent to provider')

    // 4. After compaction replaces the surface, stale snapshot evidence indices MUST NOT replay wrong messages!
    const compactedMsgs = [
      textMsg('user', 'COMPACTED_SUMMARY'),
      textMsg('assistant', 'WRONG_NEW_MSG_AT_INDEX_1'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'f', name: 'bash', arguments: '{"cmd":"test"}' }] },
      { role: 'tool', toolCallId: 'f', content: [{ type: 'text', text: '1 failed\nexit code 1' }] },
    ]
    const staleRw = rewriteTailHandoff(compactedMsgs, st.snapshot, { injectLedger: false, recentMessages: 1 })
    if (staleRw) {
      assert.doesNotMatch(JSON.stringify(staleRw.messages[staleRw.messages.length - 1]), /WRONG_NEW_MSG_AT_INDEX_1/)
    }

    // 5. onCompactionEnd clears stale lastPressure.
    eng.onCompactionEnd(sess)
    assert.equal(st.lastPressure, null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.8.1 fixes: milestone throttle, frozen anchor text, draft foldedMessages=0, burst tool-failure cooldown', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-081-'))
  try {
    let pressureTokens = 65000 // trigger=90000 -> warmup=64800 (0.72), inject=79200 (0.88)
    let nowMs = 1_000_000
    let bgCalls = 0
    const messages = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Goal: ship 0.8.1'),
      textMsg('assistant', 'Init ok'),
      textMsg('user', 'Work 1'),
      textMsg('assistant', 'Work 1 ok'),
      textMsg('user', 'Work 2'),
      textMsg('assistant', 'Work 2 ok'),
    ]
    const session = makeFakeSession('s-081', messages)
    const engine = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: () => {
          bgCalls += 1
          const goal = bgCalls === 1 ? 'INITIAL_FROZEN_GOAL' : `UPDATED_GOAL_${bgCalls}`
          return scriptedStream(JSON.stringify({
            goal,
            focus: { nodeId: 'M', phase: `p${bgCalls}` },
            upsertNodes: [{ id: 'M', title: 'Main', tier: 'spine', status: 'active', summary: goal, evidence: [0, 1] }],
          }))
        },
      },
      store: new JsonStateStore({ dir }),
      now: () => nowMs,
      tokenMeter: { contextPressure: () => ({ pressureTokens, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: {
        enabledByDefault: true,
        injectMode: 'tail-handoff',
        backgroundMode: 'clean-incremental',
        handoffWarmupRatio: 0.72,
        handoffInjectRatio: 0.88,
        handoffRefreshMinRatioDelta: 0.12,
        recentMessages: 2,
        minNewMessages: 1,
        minNewCharsWithMsgs: 0,
        toolFailureCooldownMs: 180000,
        projectIndexEnabled: false,
      },
    })

    // 1. Cross warmup (0.722): fires once; draft.stats.foldedMessages MUST be 0 in tail-handoff!
    engine.kick(session)
    await engine.settle('s-081')
    assert.equal(bgCalls, 1)
    assert.equal(engine.status(session).state.draft.stats.foldedMessages, 0)

    // 2. Small bump to 0.78 (+0.058 < 0.12): throttled!
    messages.push(textMsg('user', 'Small step'), textMsg('assistant', 'Small ok'))
    pressureTokens = 70200
    engine.kick(session)
    await engine.settle('s-081')
    assert.equal(bgCalls, 1, 'should throttle refresh inside warmup->inject gap')

    // 3. Cross inject threshold (0.889): refreshes once even if delta may vary, and freezes anchor text!
    messages.push(textMsg('user', 'Near cmp'), textMsg('assistant', 'Near cmp ok'))
    pressureTokens = 80000
    engine.kick(session)
    await engine.settle('s-081')
    assert.equal(bgCalls, 2)
    const rw1 = engine.rewriteIfReady({ sessionId: 's-081', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages })
    assert.ok(rw1)
    const anchor1 = rw1.messages[messages.length].content[0].text
    assert.match(anchor1, /UPDATED_GOAL_2/)

    // 4. Later background refresh (force) updates ledger to UPDATED_GOAL_3:
    //    latched anchor bytes on normal turn MUST stay frozen at UPDATED_GOAL_2,
    //    while purpose: 'compaction' gets FRESH UPDATED_GOAL_3!
    messages.push(textMsg('user', 'More work'), textMsg('assistant', 'More ok'))
    engine.kick(session, { force: true })
    await engine.settle('s-081')
    assert.equal(bgCalls, 3)
    const rw2 = engine.rewriteIfReady({ sessionId: 's-081', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages })
    assert.ok(rw2)
    assert.equal(rw2.messages[messages.length - 2].content[0].text, anchor1, 'anchor text must stay frozen until compaction/end')
    const rwCmp = engine.rewriteIfReady({ sessionId: 's-081', provider: 'gw', model: 'DeepSeek-V4.1-Flash', purpose: 'compaction', messages: [...messages, textMsg('user', 'CONTEXT CHECKPOINT COMPACTION')] })
    assert.ok(rwCmp)
    assert.match(rwCmp.messages[rwCmp.messages.length - 2].content[0].text, /UPDATED_GOAL_3/)
    assert.doesNotMatch(rwCmp.messages[rwCmp.messages.length - 2].content[0].text, /<task-memory-ledger>/)

    // 5. In tail-handoff pre-compaction, ALL messages are verbatim -> NO duplicate <reactivated-memory>!
    const failA = [
      ...messages,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'f1', name: 'bash', arguments: '{"cmd":"runA"}' }] },
      { role: 'tool', toolCallId: 'f1', content: [{ type: 'text', text: 'Error A: file missing\nexit code 1' }] },
    ]
    const rwFailTh = engine.rewriteIfReady({ sessionId: 's-081', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: failA })
    assert.equal(engine.status(session).toolFailureRecalls, 0, 'tail-handoff pre-compaction must not duplicate verbatim messages')
    if (rwFailTh) assert.doesNotMatch(JSON.stringify(rwFailTh.messages), /<reactivated-memory/)

    // 5b. clean-incremental must NOT allocate/SHA-256 lastMainRequest on main turns!
    assert.equal(engine.status(session).state.lastMainRequest, null)

    // 5c. onCompactionEnd clears stale draft, anchor text & throttle state, and prevents stale compaction injection.
    engine.onCompactionEnd(session)
    const st = engine.status(session).state
    assert.equal(st.draft, null)
    assert.equal(st.tailAnchorText, null)
    assert.equal(st.tailAnchorConvCount, null)
    assert.equal(st.lastWarmupRatio, null)
    assert.equal(st.didInjectRefresh, false)
    const postCmpMsgs = [textMsg('user', 'NEW_COMPACTED_SURFACE'), textMsg('assistant', 'Continuing'), textMsg('user', 'CONTEXT CHECKPOINT COMPACTION')]
    assert.equal(engine.rewriteIfReady({ sessionId: 's-081', provider: 'gw', model: 'DeepSeek-V4.1-Flash', purpose: 'compaction', messages: postCmpMsgs }), null)

    // 6. Burst tool-failure cooldown (180s) in selective-prefix where raw messages ARE actually folded out.
    const selEng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536 }),
        stream: () => scriptedStream(JSON.stringify({
          goal: 'Fix build',
          focus: { nodeId: 'M', phase: 'debug' },
          upsertNodes: [{ id: 'M', title: 'Main', tier: 'spine', status: 'active', summary: 'Debugging', evidence: [0, 1] }],
          foldIndices: [1],
        })),
      },
      store: new JsonStateStore({ dir }),
      now: () => nowMs,
      config: {
        enabledByDefault: true,
        injectMode: 'selective-prefix',
        backgroundMode: 'clean-incremental',
        selectionMode: 'selective',
        recentMessages: 1,
        minNewMessages: 1,
        minNewCharsWithMsgs: 0,
        roiMaxRatio: 1.5,
        toolFailureCooldownMs: 180000,
        projectIndexEnabled: false,
      },
    })
    const selMsgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Goal: fix build'),
      textMsg('assistant', 'x'.repeat(1200)),
      textMsg('user', 'Proceed'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'f1', name: 'bash', arguments: '{"cmd":"runA"}' }] },
      { role: 'tool', toolCallId: 'f1', content: [{ type: 'text', text: 'Error A: file missing\nexit code 1' }] },
    ]
    const selSess = makeFakeSession('s-sel-cd', selMsgs)
    selEng.kick(selSess, { force: true })
    await selEng.settle('s-sel-cd')
    selEng.rewriteIfReady({ sessionId: 's-sel-cd', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: selMsgs })
    assert.equal(selEng.status(selSess).toolFailureRecalls, 1)

    nowMs += 30000
    const selFailB = [
      ...selMsgs,
      { role: 'assistant', content: [{ type: 'tool-call', id: 'f2', name: 'bash', arguments: '{"cmd":"runB"}' }] },
      { role: 'tool', toolCallId: 'f2', content: [{ type: 'text', text: 'Error B: permission denied\nexit code 2' }] },
    ]
    selEng.rewriteIfReady({ sessionId: 's-sel-cd', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: selFailB })
    assert.equal(selEng.status(selSess).toolFailureRecalls, 1, 'distinct tool error inside 180s burst cooldown must not thrash tail')

    nowMs += 160000 // total +190s >= 180s
    selEng.rewriteIfReady({ sessionId: 's-sel-cd', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: selFailB })
    assert.equal(selEng.status(selSess).toolFailureRecalls, 2)

    // 7. tail-handoff + clean-incremental uses >=160K warmup chunk (covers 110K chars in 1 pass, not sliced at 80K).
    const bigCleanMsgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Start ' + 'a'.repeat(55000)),
      textMsg('assistant', 'Mid ' + 'b'.repeat(55000)),
      textMsg('user', 'Tail 1'),
      textMsg('assistant', 'Tail 2'),
    ]
    let bigCleanCalls = 0
    const bigCleanEng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: () => {
          bigCleanCalls += 1
          return scriptedStream(JSON.stringify({
            goal: 'Big clean',
            focus: { nodeId: 'B', phase: 'work' },
            upsertNodes: [{ id: 'B', title: 'Big', tier: 'spine', status: 'active', summary: 'Covered', evidence: [0] }],
          }))
        },
      },
      store: new JsonStateStore({ dir }),
      tokenMeter: { contextPressure: () => ({ pressureTokens: 75000, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: { enabledByDefault: true, injectMode: 'tail-handoff', backgroundMode: 'clean-incremental', recentMessages: 2, minNewMessages: 1, minNewCharsWithMsgs: 0, maxInputChars: 80000, projectIndexEnabled: false },
    })
    const bigCleanSess = makeFakeSession('s-big-clean', bigCleanMsgs)
    bigCleanEng.kick(bigCleanSess)
    await bigCleanEng.settle('s-big-clean')
    assert.equal(bigCleanCalls, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.8.1 independent audit regressions: stale tail-handoff blocked, queued kick survives error, compaction/end aborts in-flight bg', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-081-aud-'))
  try {
    // 1. Stale ledger (old snapshot/draft) MUST NOT inject into a compacted or switched surface!
    let pressureTokens = 85000 // >= injectTokens (79200)
    const oldMsgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'OLD_TASK_GOAL'),
      textMsg('assistant', 'Old step 1'),
      textMsg('user', 'Old step 2'),
      textMsg('assistant', 'Old step 2 ok'),
      textMsg('user', 'Old tail'),
      textMsg('assistant', 'Old tail ok'),
    ]
    const oldSess = makeFakeSession('s-stale', oldMsgs)
    const staleEng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: () => scriptedStream(JSON.stringify({
          goal: 'OLD_TASK_GOAL',
          focus: { nodeId: 'O', phase: 'old' },
          upsertNodes: [{ id: 'O', title: 'Old', tier: 'spine', status: 'active', summary: 'OLD_TASK_GOAL', evidence: [0, 1] }],
        })),
      },
      store: new JsonStateStore({ dir }),
      tokenMeter: { contextPressure: () => ({ pressureTokens, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: { enabledByDefault: true, injectMode: 'tail-handoff', backgroundMode: 'clean-incremental', recentMessages: 2, minNewMessages: 1, minNewCharsWithMsgs: 0, projectIndexEnabled: false },
    })
    staleEng.kick(oldSess, { force: true })
    await staleEng.settle('s-stale')
    const oldSnap = staleEng.status(oldSess).state.snapshot
    assert.ok(oldSnap)
    // Branch switch / compacted checkpoint WITHOUT firing onCompactionEnd: both draft & snapshot still exist!
    const newSurface = [
      textMsg('system', 'SYS'),
      textMsg('user', 'NEW_CHECKPOINT_TASK'),
      textMsg('assistant', 'Continuing new task'),
    ]
    assert.equal(rewriteTailHandoff(newSurface, oldSnap, { injectLedger: true }), null)
    assert.equal(staleEng.rewriteIfReady({ sessionId: 's-stale', provider: 'gw', model: 'DeepSeek-V4.1-Flash', messages: newSurface }), null)

    // 2. Queued kick during an in-flight failure MUST survive (not be swallowed by dirty=false),
    //    while a failure with NO new kick MUST stop (no infinite retry loop)!
    const qMsgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Task Q'),
      textMsg('assistant', 'A1'),
      textMsg('user', 'Q2'),
      textMsg('assistant', 'A2'),
      textMsg('user', 'Q3'),
      textMsg('assistant', 'A3'),
    ]
    const qSess = makeFakeSession('s-queue', qMsgs)
    let qCall = 0
    let releaseFirst
    const firstStarted = new Promise((r) => { releaseFirst = r })
    let rejectFirst
    const qEng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: () => {
          qCall += 1
          if (qCall === 1) {
            return (async function* () {
              releaseFirst()
              await new Promise((_, rej) => { rejectFirst = rej })
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          }
          if (qCall === 2) {
            return scriptedStream(JSON.stringify({
              goal: 'Recovered Q',
              focus: { nodeId: 'Q', phase: 'done' },
              upsertNodes: [{ id: 'Q', title: 'Q', tier: 'spine', status: 'active', summary: 'Recovered', evidence: [0] }],
            }))
          }
          return (async function* () { throw new Error('boom-no-kick') })()
        },
      },
      store: new JsonStateStore({ dir }),
      tokenMeter: { contextPressure: () => ({ pressureTokens: 85000, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: { enabledByDefault: true, injectMode: 'tail-handoff', backgroundMode: 'clean-incremental', recentMessages: 2, minNewMessages: 1, minNewCharsWithMsgs: 0, handoffRefreshMinRatioDelta: 0.01, projectIndexEnabled: false },
    })
    qEng.kick(qSess, { force: true })
    await firstStarted
    // Queue a new update while call #1 is in-flight, then fail call #1.
    qMsgs.push(textMsg('user', 'Q4'), textMsg('assistant', 'A4'))
    qEng.kick(qSess, { force: true })
    rejectFirst(new Error('transient-net-err'))
    await qEng.settle('s-queue')
    assert.equal(qCall, 2, 'queued kick must run automatically after call #1 errored')
    assert.equal(qEng.status(qSess).state.snapshot.ledger.goal, 'Recovered Q')

    // Call #3 fails with NO new kick -> must NOT loop!
    qMsgs.push(textMsg('user', 'Q5'), textMsg('assistant', 'A5'))
    qEng.kick(qSess, { force: true })
    await qEng.settle('s-queue')
    assert.equal(qCall, 3, 'failure with no queued kick must stop after 1 attempt')
    assert.equal(qEng.status(qSess).state.dirty, false)

    // 3. onCompactionEnd MUST abort an in-flight background request immediately!
    let abortedSeen = false
    let notifyStarted
    const abortCallStarted = new Promise((r) => { notifyStarted = r })
    let aCall = 0
    const aMsgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Abort task'),
      textMsg('assistant', 'Step'),
      textMsg('user', 'Step 2'),
      textMsg('assistant', 'Step 2 ok'),
    ]
    const aSess = makeFakeSession('s-abort-cmp', aMsgs)
    const aEng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: (opts) => {
          aCall += 1
          if (aCall === 1) {
            return (async function* () {
              notifyStarted()
              await new Promise((_, rej) => {
                opts.signal.addEventListener('abort', () => {
                  abortedSeen = true
                  rej(new Error('aborted'))
                }, { once: true })
              })
              yield { type: 'finish', reason: { kind: 'stop' } }
            })()
          }
          return scriptedStream(JSON.stringify({
            goal: 'Post-cmp goal',
            focus: { nodeId: 'P', phase: 'post' },
            upsertNodes: [{ id: 'P', title: 'P', tier: 'spine', status: 'active', summary: 'Fresh post-cmp', evidence: [0] }],
          }))
        },
      },
      store: new JsonStateStore({ dir }),
      tokenMeter: { contextPressure: () => ({ pressureTokens: 85000, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: { enabledByDefault: true, injectMode: 'tail-handoff', backgroundMode: 'clean-incremental', recentMessages: 1, minNewMessages: 1, minNewCharsWithMsgs: 0, projectIndexEnabled: false },
    })
    aEng.kick(aSess, { force: true })
    await abortCallStarted
    aEng.onCompactionEnd(aSess)
    await aEng.settle('s-abort-cmp')
    assert.equal(abortedSeen, true, 'onCompactionEnd must abort in-flight background LLM call')
    assert.ok(aCall >= 2, 'fresh post-compaction run must proceed after abort')
    assert.equal(aEng.status(aSess).failures, 0, 'compaction abort must not count as a failure')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.8.1 philosophy prompt + schema alignment + 32768 output cap + reasoning discarded + dynamic inject timing', async () => {
  // 1. Both clean-incremental fallback and cache-fork carry the 6-point philosophy + goal/constraints schema.
  const ci = buildIncrementalLedgerPrompt({
    currentLedger: null,
    transcript: '[#0] work',
    coveredCount: 1,
    language: 'zh',
    injectMode: 'tail-handoff',
  })
  assert.match(ci.system, /压缩哲学/)
  assert.match(ci.system, /思考过程会被直接丢弃/)
  assert.match(ci.system, /最终总结越长，尾注插入越早/)
  assert.match(ci.user, /"goal":"可选"/)
  assert.match(ci.user, /"constraints":\[\]/)

  const cf = buildCacheForkDirective({
    currentLedger: null,
    coveredCount: 4,
    language: 'en',
    injectMode: 'tail-handoff',
  })
  assert.match(cf, /Philosophy:/)
  assert.match(cf, /reasoning is discarded/)
  assert.match(cf, /summary length shifts handoff injection earlier/)
  assert.match(cf, /"goal":"optional"/)
  assert.match(cf, /"constraints":\[\]/)

  // 2. cache-fork gets maxTokens=32768, discards reasoning chunks completely,
  //    and shifts injectTokens strictly earlier when the FINAL visible ledger is longer!
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-081-dyn-'))
  try {
    let pressureTokens = 70000 // trigger=90000, warmup=64800, baseInject=79200
    const seenReqs = []
    let summaryPayload = ''
    const msgs = [
      textMsg('system', 'SYS'),
      textMsg('user', 'Task dyn'),
      textMsg('assistant', 'Step 1'),
      textMsg('user', 'Step 2'),
      textMsg('assistant', 'Step 2 ok'),
      textMsg('user', 'Step 3'),
      textMsg('assistant', 'Step 3 ok'),
    ]
    const sess = makeFakeSession('s-dyn', msgs)
    const eng = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 65536, context: { contextWindow: 100000 } }),
        stream: (opts) => {
          seenReqs.push(opts)
          return (async function* () {
            yield { type: 'reasoning-delta', index: 0, text: 'SECRET_REASONING_NEVER_INJECT ' + 'r'.repeat(8000) }
            yield { type: 'text-delta', index: 1, text: JSON.stringify({
              goal: 'Dyn goal',
              constraints: ['Keep tight'],
              focus: { nodeId: 'D', phase: 'work' },
              upsertNodes: [{ id: 'D', title: 'Dense', tier: 'spine', status: 'active', summary: summaryPayload, evidence: [0, 1] }],
            }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
      store: new JsonStateStore({ dir }),
      tokenMeter: { contextPressure: () => ({ pressureTokens, contextWindow: 100000 }) },
      compaction: { config: { thresholdRatio: 0.9, headroomTokens: 10000 } },
      config: {
        enabledByDefault: true,
        injectMode: 'tail-handoff',
        backgroundMode: 'cache-fork',
        memoryMainFocusMaxChars: 6000,
        handoffWarmupRatio: 0.72,
        handoffInjectRatio: 0.88,
        recentMessages: 2,
        minNewMessages: 1,
        minNewCharsWithMsgs: 0,
        projectIndexEnabled: false,
      },
    })

    // First run with SHORT summary
    summaryPayload = 'short fact'
    eng.rewriteIfReady({ sessionId: 's-dyn', provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max', messages: msgs })
    eng.kick(sess, { force: true })
    await eng.settle('s-dyn')
    assert.equal(seenReqs[0].reasoningEffort, 'max')
    assert.equal(seenReqs[0].maxTokens, 32768)
    const st = eng.status(sess).state
    assert.doesNotMatch(st.snapshot.summary, /SECRET_REASONING_NEVER_INJECT/)
    eng.rewriteIfReady({ sessionId: 's-dyn', provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max', messages: msgs })
    const shortInject = st.lastPressure.injectTokens
    assert.ok(shortInject < st.lastPressure.baseInjectTokens, `short ledger should still reserve margin: ${shortInject} vs ${st.lastPressure.baseInjectTokens}`)

    // Second run with MUCH LONGER final visible summary -> injectTokens shifts strictly earlier!
    const longText = 'detailed-constraint '.repeat(140) // ~2800 chars (clamped inside node cap / summary cap)
    msgs.push(textMsg('user', 'More'), textMsg('assistant', 'More ok'))
    summaryPayload = longText
    eng.rewriteIfReady({ sessionId: 's-dyn', provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max', messages: msgs })
    eng.kick(sess, { force: true })
    await eng.settle('s-dyn')
    const rwLong = eng.rewriteIfReady({ sessionId: 's-dyn', provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max', messages: msgs })
    const longInject = st.lastPressure.injectTokens
    assert.ok(longInject < shortInject, `longer final ledger must shift injectTokens earlier: ${longInject} < ${shortInject}`)
    assert.ok(longInject >= st.lastPressure.warmupTokens, 'dynamic injectTokens must stay >= warmupTokens')
    assert.equal(rwLong, null, 'still below shifted inject threshold at 70K')
    // Make sure dynamic threshold actually triggers earlier than static baseInjectTokens!
    const justAboveLong = longInject
    assert.ok(justAboveLong < st.lastPressure.baseInjectTokens)
    pressureTokens = justAboveLong
    const rwHit = eng.rewriteIfReady({ sessionId: 's-dyn', provider: 'gw', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max', messages: msgs })
    assert.ok(rwHit, 'must inject at shifted dynamic threshold before baseInjectTokens')
    assert.doesNotMatch(JSON.stringify(rwHit.messages), /SECRET_REASONING_NEVER_INJECT/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('0.8.1 renderLedgerFrame drops parked then folded before touching spine/conditions', async () => {
  const { renderLedgerFrame } = await import('../lib/task-memory.js')
  const ledger = {
    version: 2,
    goal: 'Finish TB4.1 evaluation',
    constraints: ['Keep prefix warm'],
    focus: { nodeId: 'n1', phase: 'verify', reason: '' },
    nodes: [
      { id: 'n1', title: 'Core', tier: 'spine', status: 'active', summary: 'essential spine fact', dependsOn: [] },
      { id: 'R1', title: 'Closed', tier: 'folded', status: 'done', summary: 'folded '.repeat(45).trim(), dependsOn: [] },
      { id: 'Z1', title: 'Side', tier: 'parked', status: 'paused', summary: 'parked '.repeat(45).trim(), dependsOn: [] },
    ],
    conditions: [{ id: 'c1', if: 'kv warm', because: 'same effort', affects: ['n1'], reopenWhen: 'effort changes' }],
    rehydrateRules: [],
  }
  const full = renderLedgerFrame(ledger, 4800, { language: 'en' })
  assert.ok(full.includes('Z1') && full.includes('R1') && full.includes('essential spine fact') && full.includes('kv warm'))
  assert.ok(!full.includes('truncated non-spine'))

  // Budget fits spine + conditions + folded, but NOT parked -> only parked dropped cleanly.
  const noParked = renderLedgerFrame(ledger, full.length - 100, { language: 'en' })
  assert.ok(noParked.length <= full.length - 100)
  assert.ok(!noParked.includes('Z1'))
  assert.ok(noParked.includes('R1') && noParked.includes('essential spine fact') && noParked.includes('kv warm'))
  assert.ok(noParked.endsWith('</task-memory-ledger>'))

  // Tighter budget drops folded too while keeping spine + conditions completely intact.
  const noFolded = renderLedgerFrame(ledger, noParked.length - 100, { language: 'en' })
  assert.ok(noFolded.length <= noParked.length - 100)
  assert.ok(!noFolded.includes('Z1') && !noFolded.includes('R1'))
  assert.ok(noFolded.includes('essential spine fact') && noFolded.includes('kv warm'))
  assert.ok(noFolded.endsWith('</task-memory-ledger>'))
})
