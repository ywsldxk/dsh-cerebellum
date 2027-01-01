import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { normalizeConfig, DEFAULTS } from '../lib/config.js'
import {
  LEDGER_VERSION,
  applyLedgerPatch,
  buildIncrementalLedgerPrompt,
  detectToolFailureSignal,
  frameTaskMemory,
  migrateMemoryToLedger,
  renderLedgerFrame,
} from '../lib/task-memory.js'
import {
  conversationFingerprint,
  conversationOf,
  measureRawCoveredChars,
  rewriteMessages,
  shouldTriggerBackground,
  sortToolsDeterministically,
} from '../lib/messages.js'
import { IncrementalCompressionEngine } from '../lib/engine.js'
import { JsonStateStore } from '../lib/store.js'
import { buildUiSnapshot } from '../lib/ui-snapshot.js'
import { scriptedStream } from './helpers.js'

function textMsg(role, text, extra = {}) {
  return { role, content: [{ type: 'text', text }], ...extra }
}

function makeFakeSession(id, messages, route = { provider: 'demo-provider', model: 'DeepSeek-V4.1-Flash', reasoningEffort: 'max' }, cwd = '/app') {
  return {
    id,
    header: { cwd },
    deriveMessages: () => messages,
    requestHeader: () => ({ config: route }),
  }
}

function makeStream(text) {
  return scriptedStream(text)
}

test('0.8.1 config defaults match cache-fork + tail-handoff + milestone throttle + 3m recall cooldown', () => {
  assert.equal(DEFAULTS.injectMode, 'tail-handoff')
  assert.equal(DEFAULTS.injectIntoCompaction, true)
  assert.equal(DEFAULTS.handoffWarmupRatio, 0.72)
  assert.equal(DEFAULTS.handoffInjectRatio, 0.88)
  assert.equal(DEFAULTS.handoffRefreshMinRatioDelta, 0.12)
  assert.equal(DEFAULTS.skipSingleSessionProject, true)
  assert.equal(DEFAULTS.selectionMode, 'selective')
  assert.equal(DEFAULTS.protectInitialPrompt, true)
  assert.equal(DEFAULTS.ledgerLanguage, 'auto')
  assert.equal(DEFAULTS.backgroundMode, 'cache-fork')
  assert.equal(DEFAULTS.backgroundReasoningEffort, 'none')
  assert.equal(DEFAULTS.backgroundMaxTokens, 32768)
  assert.equal(DEFAULTS.timeoutMs, 180000)
  assert.equal(DEFAULTS.backgroundTwoPass, false)
  assert.equal(DEFAULTS.recentMessages, 8)
  assert.equal(DEFAULTS.minNewMessages, 16)
  assert.equal(DEFAULTS.minNewCharsWithMsgs, 16000)
  assert.equal(DEFAULTS.minNewChars, 60000)
  assert.equal(DEFAULTS.epochCommitChars, 48000)
  assert.equal(DEFAULTS.epochMinIntervalMessages, 16)
  assert.equal(DEFAULTS.roiMaxRatio, 0.50)
  assert.equal(DEFAULTS.memoryMaxNodes, 16)
  assert.equal(DEFAULTS.memoryNodeMaxChars, 280)
  assert.equal(DEFAULTS.memoryMainFocusMaxChars, 4800)
  assert.equal(DEFAULTS.toolFailureRecall, true)
  assert.equal(DEFAULTS.toolFailureCooldownMs, 180000)
  const clamped = normalizeConfig({ roiMaxRatio: 99, backgroundReasoningEffort: 'invalid', backgroundMode: 'bogus', injectMode: 'nope', selectionMode: 'nope', ledgerLanguage: 'jp', handoffRefreshMinRatioDelta: 9 })
  assert.equal(clamped.roiMaxRatio, 1.5)
  assert.equal(clamped.backgroundReasoningEffort, 'none')
  assert.equal(clamped.backgroundMode, 'cache-fork')
  assert.equal(clamped.injectMode, 'tail-handoff')
  assert.equal(clamped.selectionMode, 'selective')
  assert.equal(clamped.ledgerLanguage, 'auto')
  assert.equal(clamped.handoffRefreshMinRatioDelta, 0.5)
})

test('applyLedgerPatch supports upsert, fold, park, dropPeerIds, conditions and phaseClosed', () => {
  const first = applyLedgerPatch(null, JSON.stringify({
    goal: '交付 X',
    constraints: ['不改生产数据'],
    focus: { nodeId: 'A', phase: '实现 A', reason: '前置阶段' },
    phaseClosed: false,
    upsertNodes: [
      { id: 'G', title: '目标 X', tier: 'spine', kind: 'goal', status: 'active', summary: '完成 X', evidence: [0] },
      { id: 'R1', title: '选型调研', tier: 'spine', kind: 'research', status: 'active', summary: '对比 P 与 Q 优缺点……很长过程', evidence: [1] },
      { id: 'A', title: '前置 A', tier: 'spine', kind: 'prerequisite', status: 'active', dependsOn: ['G'], summary: 'A 接口为 /v1/a', evidence: [2, 3, 99] },
      { id: 'Z1', title: '旁支 Z', tier: 'spine', kind: 'branch', status: 'active', summary: '探索 Z', evidence: [4] },
      { id: 'P1', title: 'peer 老会话', tier: 'folded', kind: 'prerequisite', status: 'done', source: 'peer:old-1', summary: '旧接口说明' },
      { id: 'P2', title: '过时 peer', tier: 'folded', kind: 'prerequisite', status: 'done', source: 'peer:old-2', summary: '待删' },
    ],
    conditions: [{ id: 'c1', if: '选用 P', because: '满足约束', affects: ['A'], reopenWhen: 'P 在 C 失败' }],
  }), { maxCovered: 10 })
  assert.equal(first.ledger.version, LEDGER_VERSION)
  assert.equal(first.peerNodesAbsorbed, 2)
  assert.equal(first.phaseClosed, false)
  // Out-of-range evidence 99 must be dropped.
  assert.deepEqual(first.ledger.nodes.find(n => n.id === 'A').evidence, [2, 3])

  const second = applyLedgerPatch(first.ledger, JSON.stringify({
    focus: { nodeId: 'A', phase: '收口 A', reason: '调研结束' },
    phaseClosed: true,
    foldNodes: [{ id: 'R1', summary: '选定 P（满足约束）', foldedFrom: ['R1a', 'R1b'] }],
    parkNodes: [{ id: 'Z1', summary: '已暂停，主线完成后再看' }],
    dropPeerIds: ['P2', 'A'], // must ONLY drop peer nodes, never session node A!
  }), { maxCovered: 12 })
  assert.equal(second.phaseClosed, true)
  assert.equal(second.ledger.nodes.find(n => n.id === 'R1').tier, 'folded')
  assert.equal(second.ledger.nodes.find(n => n.id === 'Z1').tier, 'parked')
  assert.equal(second.ledger.nodes.find(n => n.id === 'P2'), undefined)
  assert.ok(second.ledger.nodes.find(n => n.id === 'A'))
  assert.ok(second.ledger.nodes.find(n => n.id === 'P1'))
})

test('renderLedgerFrame is deterministic and contains zero dynamic timestamps or covered counts', () => {
  const { ledger } = applyLedgerPatch(null, JSON.stringify({
    goal: '交付 X',
    focus: { nodeId: 'B', phase: '推进 B', reason: 'A 已完' },
    upsertNodes: [
      { id: 'Z', title: '旁支', tier: 'parked', kind: 'branch', status: 'paused', summary: '暂停' },
      { id: 'R', title: '调研', tier: 'folded', kind: 'research', status: 'done', summary: '选定 P' },
      { id: 'A', title: '前置 A', tier: 'spine', kind: 'prerequisite', status: 'done', summary: '接口 ok' },
      { id: 'B', title: '阶段 B', tier: 'spine', kind: 'subtask', status: 'active', dependsOn: ['A'], summary: '进行中' },
    ],
  }), { maxCovered: 6 })
  const out = renderLedgerFrame(ledger, 8000)
  assert.match(out, /^<task-memory-ledger>/)
  assert.doesNotMatch(out, /updated_at=|covered_messages=/)
  assert.ok(out.indexOf('## 主干与核心依赖') < out.indexOf('## 已折叠结论'))
  assert.ok(out.indexOf('## 已折叠结论') < out.indexOf('## 旁支'))
  // Calling twice produces byte-identical output.
  assert.equal(renderLedgerFrame(ledger, 8000), out)
})

test('detectToolFailureSignal catches exec failures and ignores grep/read_file hits', () => {
  const conv = [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'grep', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'src/a.js:12: Error: AssertionError: boom' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'read_file', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'exit code 1' }] },
  ]
  assert.equal(detectToolFailureSignal(conv, 0).failed, false)

  const convFail = [
    ...conv,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c3', name: 'bash', arguments: '{"cmd":"pytest"}' }] },
    { role: 'tool', toolCallId: 'c3', content: [{ type: 'text', text: '1 failed, 3 passed\nexit code 1' }] },
  ]
  const res = detectToolFailureSignal(convFail, 0)
  assert.equal(res.failed, true)
  assert.equal(res.toolName, 'bash')
})

test('rewriteMessages v2 renders single ledger, places reactivation at tail, avoids tail duplication & unpaired tool split', () => {
  const conv = [
    textMsg('user', 'goal X'),
    textMsg('assistant', 'PREREQ_A_OLD_DETAIL ' + 'x'.repeat(200)),
    textMsg('user', 'research Q vs P'),
    textMsg('assistant', 'chose P'),
    textMsg('user', 'tail start'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'tc9', name: 'bash', arguments: '{"cmd":"pytest"}' }] },
    { role: 'tool', toolCallId: 'tc9', content: [{ type: 'text', text: 'AssertionError: expected 1 got 2\nexit code 1' }] },
  ]
  const { ledger } = applyLedgerPatch(null, JSON.stringify({
    goal: 'deliver X',
    focus: { nodeId: 'C', phase: 'verify C', reason: 'running tests' },
    upsertNodes: [
      { id: 'A', title: 'A', tier: 'spine', kind: 'prerequisite', status: 'done', summary: 'A contract', evidence: [1, 4] }, // 4 is in tail!
      { id: 'R', title: 'R', tier: 'folded', kind: 'research', status: 'done', summary: 'chose P', evidence: [2, 3] },
      { id: 'C', title: 'C', tier: 'spine', kind: 'subtask', status: 'active', dependsOn: ['A', 'R'], summary: 'verifying' },
    ],
  }), { maxCovered: 6 })
  const snap = {
    ledger,
    summary: renderLedgerFrame(ledger),
    coveredCount: 4,
    fingerprint: conversationFingerprint(conv, 4),
    updatedAt: 1000,
  }
  const messages = [textMsg('system', 'SYS'), ...conv]
  const out = rewriteMessages(messages, snap, 16000, { toolFailureRecall: true, maxEvidenceMessageChars: 120 })
  assert.ok(out)
  const serialized = JSON.stringify(out)
  // Single ledger block, NO duplicate rolling-summary!
  assert.match(serialized, /<task-memory-ledger>/)
  assert.doesNotMatch(serialized, /<rolling-summary/)
  assert.doesNotMatch(serialized, /updated_at=/)
  // Reactivated memory placed strictly at the END (after tail tool result).
  const lastText = out[out.length - 1].content[0].text
  assert.match(lastText, /<reactivated-memory trigger="tool-failure"/)
  // Must include archived #1 (clipped annotation!) and exclude tail #4 + settled research R!
  assert.match(lastText, /Original message #1/)
  assert.match(lastText, /head\/tail clipped/)
  assert.doesNotMatch(lastText, /Original message #4/)
  assert.doesNotMatch(lastText, /id="R"/)
  assert.doesNotMatch(lastText, /执行工具|已截断|原始消息/)
  // Tool pairing intact: index of assistant tool-call precedes tool result before reactivation.
  const idxCall = out.findIndex(m => m.role === 'assistant' && m.content?.[0]?.type === 'tool-call')
  const idxRes = out.findIndex(m => m.role === 'tool')
  assert.equal(idxRes, idxCall + 1)
  assert.ok(idxRes < out.length - 1)
})

test('migrateMemoryToLedger upgrades v1 0.4.0 memory seamlessly', () => {
  const migrated = migrateMemoryToLedger({
    coveredCount: 5,
    plan: {
      goal: 'legacy goal',
      focus: { nodeId: 'C', reason: 'r' },
      mustKeep: ['keep1'],
      nodes: [
        { id: 'A', title: 'A', role: 'spine', kind: 'prerequisite', status: 'done', summary: 'sA', evidence: [1] },
        { id: 'R', title: 'R', role: 'support', kind: 'research', status: 'done', summary: 'sR', evidence: [2] },
        { id: 'Z', title: 'Z', role: 'branch', kind: 'research', status: 'paused', summary: 'sZ', evidence: [] },
        { id: 'C', title: 'C', role: 'spine', kind: 'subtask', status: 'active', dependsOn: ['A'], summary: 'sC', evidence: [] },
      ],
    },
  })
  assert.equal(migrated.version, LEDGER_VERSION)
  assert.equal(migrated.nodes.find(n => n.id === 'A').tier, 'spine')
  assert.equal(migrated.nodes.find(n => n.id === 'R').tier, 'folded')
  assert.equal(migrated.nodes.find(n => n.id === 'Z').tier, 'parked')
})

test('0.5.0 engine: single clean call, effort decoupled, hybrid trigger, Epoch + ROI guard, UI compatible', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-050-'))
  try {
    const seen = []
    const llm = {
      resolveModelInfo: async () => ({ defaultMaxTokens: 131072 }),
      stream: (opts) => {
        seen.push(opts)
        return makeStream(JSON.stringify({
          goal: 'deliver X',
          focus: { nodeId: 'A', phase: 'phase A', reason: 'building' },
          phaseClosed: false,
          upsertNodes: [
            { id: 'A', title: 'A', tier: 'spine', kind: 'prerequisite', status: 'active', summary: 'A ok ' + 'z'.repeat(120), evidence: [0] },
          ],
        }))
      },
    }
    const messages = [
      textMsg('system', 'SYS'),
      textMsg('user', 'U0 ' + 'a'.repeat(12000)),
      textMsg('assistant', 'A0 ' + 'b'.repeat(1000)),
      textMsg('user', 'U1'),
      textMsg('assistant', 'A1'),
    ]
    const session = makeFakeSession('s-050', messages)
    const store = new JsonStateStore({ dir })
    const engine = new IncrementalCompressionEngine({
      llm,
      store,
      config: {
        enabledByDefault: true,
        injectMode: 'selective-prefix',
        backgroundMode: 'clean-incremental',
        selectionMode: 'prefix',
        recentMessages: 2,
        minNewMessages: 99, // force char-based hybrid trigger!
        minNewChars: 5000,
        epochCommitChars: 5000,
        epochMinIntervalMessages: 1,
        roiMaxRatio: 0.85,
        backgroundReasoningEffort: 'off',
        projectIndexEnabled: false,
      },
    })
    assert.equal(shouldTriggerBackground(2, 13000, engine.config, false), true)
    assert.equal(shouldTriggerBackground(2, 100, engine.config, false), false)

    engine.kick(session)
    await engine.settle('s-050')

    // Exactly ONE clean background call, NO tools, NO reasoningEffort='max'!
    assert.equal(seen.length, 1)
    assert.equal(seen[0].tools, undefined)
    assert.equal(seen[0].reasoningEffort, undefined)

    const st = engine.status(session)
    assert.equal(st.epochCommits, 1)
    assert.equal(st.coveredMessages, 2)
    assert.equal(st.draftCoveredMessages, 2)

    // Deterministic tools sorting in rewriteIfReady
    const rw = engine.rewriteIfReady({
      sessionId: 's-050',
      messages,
      tools: [{ name: 'zeta' }, { name: 'alpha' }],
    })
    assert.ok(rw)
    assert.deepEqual(rw.tools.map(t => t.name), ['alpha', 'zeta'])

    // UI snapshot backward compatible + new 0.5.0 fields
    const ui = buildUiSnapshot(engine, session)
    assert.equal(ui.epochCommits, 1)
    assert.equal(ui.draftCoveredMessages, 2)
    assert.equal(ui.memory.nodes[0].tier, 'spine')
    assert.equal(ui.memory.nodes[0].role, 'spine')

    // ROI guard test on a tiny second engine
    const tinyMsgs = [textMsg('system', 'S'), textMsg('user', 'hi'), textMsg('assistant', 'ok'), textMsg('user', 't'), textMsg('assistant', 'y')]
    const tinySess = makeFakeSession('s-roi', tinyMsgs)
    const roiEng = new IncrementalCompressionEngine({
      llm: { stream: () => makeStream(JSON.stringify({ goal: 'g', focus: { nodeId: 'n1' }, upsertNodes: [{ id: 'n1', title: 'very long node title', tier: 'spine', summary: 'way longer than hi ok '.repeat(10), evidence: [0] }] })) },
      store: new JsonStateStore({ dir }),
      config: { enabledByDefault: true, injectMode: 'selective-prefix', backgroundMode: 'clean-incremental', selectionMode: 'prefix', recentMessages: 2, minNewMessages: 1, minNewCharsWithMsgs: 0, roiMaxRatio: 0.5, projectIndexEnabled: false },
    })
    roiEng.kick(tinySess)
    await roiEng.settle('s-roi')
    assert.equal(roiEng.status(tinySess).roiSkips, 1)
    assert.equal(roiEng.status(tinySess).epochCommits, 0)
    assert.equal(roiEng.rewriteIfReady({ sessionId: 's-roi', messages: tinyMsgs }), null)
    // Verify clean helper functions
    assert.ok(measureRawCoveredChars(conversationOf(messages), 2) > 12000)
    assert.deepEqual(sortToolsDeterministically([{ name: 'b' }, { name: 'a' }]).map(t => t.name), ['a', 'b'])
    assert.ok(buildIncrementalLedgerPrompt({ currentLedger: null, transcript: '[#0] hi', coveredCount: 1, peerCandidates: [{ sessionId: 'p1', title: 't', text: 'd' }] }).user.includes('<peer-candidates>'))
    // Verify frameTaskMemory excludes tail indices from reactivation
    const act = frameTaskMemory({ plan: { goal: 'g', focus: { nodeId: 'c' }, nodes: [{ id: 'a', title: 'a', tier: 'spine', status: 'done', summary: 'sa', evidence: [0, 3] }, { id: 'c', title: 'c', tier: 'spine', status: 'active', dependsOn: ['a'], summary: 'sc', evidence: [] }] } }, [textMsg('user', 'e0'), textMsg('assistant', 'e1'), textMsg('user', 'failed'), textMsg('assistant', 'tail')], { coveredCount: 2 })
    assert.deepEqual(act.activation.evidenceIndices, [0])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
