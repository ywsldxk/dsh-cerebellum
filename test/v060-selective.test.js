import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import {
  applyLedgerPatch,
  buildIncrementalLedgerPrompt,
  detectConversationLanguage,
  renderLedgerFrame,
} from '../lib/task-memory.js'
import {
  buildAtomicSpans,
  buildVerbatimPreview,
  conversationFingerprint,
  conversationOf,
  measureRawIndicesChars,
  rewriteMessages,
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

test('detectConversationLanguage distinguishes English vs Chinese accurately', () => {
  assert.equal(detectConversationLanguage([textMsg('user', 'Reconcile May FastShip freight invoices and write report to /app/output')]), 'en')
  assert.equal(detectConversationLanguage([textMsg('user', '帮我修复这个边对话边压缩插件并跑 ShellBench 对比实验')]), 'zh')
  assert.equal(detectConversationLanguage([textMsg('user', 'Hello')], 'zh'), 'zh')
  assert.equal(detectConversationLanguage([textMsg('user', '你好')], 'en'), 'en')
})

test('selective mode protects index #0, keeps active old messages verbatim, and folds only AI-selected indices', () => {
  const conv = [
    textMsg('user', 'ORIGINAL_TASK_PROMPT: analyze /app/data invoices carefully'),
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"ls -la /app/data"}' }] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'INVENTORY_NOISE ' + 'f.csv '.repeat(400) }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'c2', name: 'read_file', arguments: '{"path":"PH-330.pdf"}' }] },
    { role: 'tool', toolCallId: 'c2', content: [{ type: 'text', text: 'ACTIVE_RAW_INVOICE: PH-330 accepted charges $309.20, DC-522 unposted $70.00' }] },
    textMsg('assistant', 'Still cross-checking department totals'),
    textMsg('user', 'Continue verification'),
    textMsg('assistant', 'Checking final output'),
  ]
  const patched = applyLedgerPatch(null, JSON.stringify({
    goal: 'Reconcile invoices and report department totals',
    focus: { nodeId: 'F2', phase: 'reconcile', reason: 'Need PH-330 raw line items verbatim' },
    upsertNodes: [
      { id: 'INV', title: 'Data directory inventory', tier: 'folded', kind: 'artifact', status: 'done', summary: 'Located invoice and credit files.', evidence: [1, 2] },
      { id: 'F2', title: 'Compute totals', tier: 'spine', kind: 'subtask', status: 'active', summary: 'PH-330 still being reconciled.', evidence: [3, 4] },
    ],
    foldGroups: [{ nodeId: 'INV', indices: [0, 1, 2] }], // deliberately attempts to fold #0!
    keepVerbatimIndices: [3, 4],
  }), { maxCovered: 6, protectInitialPrompt: true })

  // #0 must NEVER be folded when protectInitialPrompt is true.
  assert.deepEqual(patched.foldedIndices, [1, 2])
  assert.equal(patched.foldedNodeByIndex['1'], 'INV')
  assert.equal(patched.foldedNodeByIndex['2'], 'INV')

  const snap = {
    selectionMode: 'selective',
    protectInitialPrompt: true,
    ledgerLanguage: 'en',
    foldedIndices: patched.foldedIndices,
    foldedNodeByIndex: patched.foldedNodeByIndex,
    ledger: patched.ledger,
    summary: renderLedgerFrame(patched.ledger, 8000, { language: 'en' }),
    coveredCount: 6,
    fingerprint: conversationFingerprint(conv, 6),
    updatedAt: 1000,
  }
  const messages = [textMsg('system', 'SYS'), ...conv]
  const beforeJson = JSON.stringify(messages)
  const out = rewriteMessages(messages, snap, 16000, { ledgerLanguage: 'auto' })
  assert.ok(out)
  assert.equal(JSON.stringify(messages), beforeJson, 'must never mutate frozen input')

  // Exact order check: system -> original #0 -> English <task-memory-ledger> -> active #3/#4 verbatim -> tail.
  assert.equal(out[0].role, 'system')
  assert.equal(out[1].content[0].text, conv[0].content[0].text)
  assert.match(out[2].content[0].text, /^<task-memory-ledger>/)
  assert.match(out[2].content[0].text, /Goal:/)
  assert.match(out[2].content[0].text, /## Spine & Core Dependencies/)
  assert.match(out[2].content[0].text, /## Folded Conclusions/)
  assert.doesNotMatch(out[2].content[0].text, /主干与核心依赖|硬约束|当前焦点|已折叠结论/, 'English task must not receive Chinese ledger text')

  const joined = JSON.stringify(out)
  assert.doesNotMatch(joined, /INVENTORY_NOISE/)
  assert.match(joined, /ACTIVE_RAW_INVOICE: PH-330 accepted charges \$309\.20/)
})

test('selective mode stubs only noisy tool result inside a parallel batch while preserving API pairing', () => {
  const conv = [
    textMsg('user', 'Check files'),
    {
      role: 'assistant',
      content: [
        { type: 'tool-call', id: 'tc-a', name: 'read_file', arguments: '{"path":"keep.csv"}' },
        { type: 'tool-call', id: 'tc-b', name: 'bash', arguments: '{"cmd":"ls -R"}' },
      ],
    },
    { role: 'tool', toolCallId: 'tc-a', content: [{ type: 'text', text: 'KEEP_ME_VERBATIM_ROWS' }] },
    { role: 'tool', toolCallId: 'tc-b', content: [{ type: 'text', text: 'NOISY_LS_OUTPUT ' + 'x'.repeat(5000) }] },
    textMsg('assistant', 'Done reading'),
  ]
  const spans = buildAtomicSpans(conv)
  assert.equal(spans.length, 3)
  assert.equal(spans[1].kind, 'tool-batch')
  assert.deepEqual(spans[1].toolIndices, [2, 3])

  const { ledger, foldedIndices, foldedNodeByIndex } = applyLedgerPatch(null, JSON.stringify({
    goal: 'Check files',
    focus: { nodeId: 'F', phase: 'work', reason: 'active' },
    upsertNodes: [{ id: 'LS', title: 'Directory dump', tier: 'folded', kind: 'artifact', status: 'done', summary: 'Files listed.', evidence: [3] }],
    foldGroups: [{ nodeId: 'LS', indices: [3] }],
  }), { maxCovered: 5 })
  const snap = {
    selectionMode: 'selective',
    protectInitialPrompt: true,
    ledgerLanguage: 'en',
    foldedIndices,
    foldedNodeByIndex,
    ledger,
    summary: renderLedgerFrame(ledger, 8000, { language: 'en' }),
    coveredCount: 5,
    fingerprint: conversationFingerprint(conv, 5),
    updatedAt: 1000,
  }
  const out = rewriteMessages(conv, snap, 16000)
  assert.ok(out)
  // assistant(tool-call) + both tool results still exist with matching toolCallIds!
  const toolMsgs = out.filter(m => m.role === 'tool')
  assert.equal(toolMsgs.length, 2)
  assert.equal(toolMsgs[0].toolCallId, 'tc-a')
  assert.equal(toolMsgs[0].content[0].text, 'KEEP_ME_VERBATIM_ROWS')
  assert.equal(toolMsgs[1].toolCallId, 'tc-b')
  assert.match(toolMsgs[1].content[0].text, /^\[Folded message #3 into \[LS\]/)
  assert.doesNotMatch(toolMsgs[1].content[0].text, /NOISY_LS_OUTPUT/)

  // Marking ONLY assistant(tool-call) without its tool results keeps the whole batch safe.
  const onlyAsstSnap = { ...snap, foldedIndices: [1], foldedNodeByIndex: { 1: 'LS' } }
  assert.equal(rewriteMessages(conv, onlyAsstSnap, 16000), null)
})

test('selective mode: default KEEP (no rewrite when foldIndices empty), retroactive phase-close fold, unfold, and folded-only recall', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-060-'))
  try {
    const seen = []
    let pass = 0
    const llm = {
      resolveModelInfo: async () => ({ defaultMaxTokens: 131072 }),
      stream: (opts) => {
        seen.push(opts)
        pass += 1
        if (pass === 1) {
          // Pass 1: Phase A still in progress -> AI keeps everything verbatim (foldIndices: [])!
          return scriptedStream(JSON.stringify({
            goal: 'Ship feature X',
            focus: { nodeId: 'A', phase: 'phase-A', reason: 'Still gathering Phase A facts' },
            phaseClosed: false,
            upsertNodes: [{ id: 'A', title: 'Phase A', tier: 'spine', kind: 'prerequisite', status: 'active', summary: 'Reading specs.', evidence: [1, 2] }],
            foldIndices: [],
          }))
        }
        if (pass === 2) {
          // Pass 2: Phase A done -> retroactively folds [1, 2] via <still-verbatim-indices>, keeps [3, 4] verbatim!
          return scriptedStream(JSON.stringify({
            goal: 'Ship feature X',
            focus: { nodeId: 'B', phase: 'phase-B', reason: 'Phase A done, moving to B' },
            phaseClosed: true,
            upsertNodes: [
              { id: 'A', title: 'Phase A', tier: 'folded', kind: 'prerequisite', status: 'done', summary: 'Contract: use endpoint /v2/run.', evidence: [1, 2] },
              { id: 'B', title: 'Phase B', tier: 'spine', kind: 'subtask', status: 'active', dependsOn: ['A'], summary: 'Implementing B.', evidence: [3, 4] },
            ],
            foldGroups: [{ nodeId: 'A', indices: [1, 2] }],
            keepVerbatimIndices: [3, 4],
          }))
        }
        // Pass 3: Phase C fails -> AI permanently unfolds [1, 2] back to verbatim!
        return scriptedStream(JSON.stringify({
          goal: 'Ship feature X',
          focus: { nodeId: 'B', phase: 'debug-C', reason: 'Reopening Phase A raw details' },
          phaseClosed: false,
          unfoldIndices: [1, 2],
        }))
      },
    }

    const messages = [
      textMsg('system', 'SYS'),
      textMsg('user', 'GOAL_0: Ship feature X safely'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'p1', name: 'bash', arguments: '{"cmd":"scan"}' }] },
      { role: 'tool', toolCallId: 'p1', content: [{ type: 'text', text: 'PHASE_A_BULK_DETAILS ' + 'z'.repeat(12000) }] },
      textMsg('user', 'Now move to Phase B'),
      textMsg('assistant', 'ACTIVE_PHASE_B_WORK'),
      textMsg('user', 'TAIL1'),
      textMsg('assistant', 'TAIL2'),
    ]
    const session = makeFakeSession('s-060', messages)
    const engine = new IncrementalCompressionEngine({
      llm,
      store: new JsonStateStore({ dir }),
      config: {
        enabledByDefault: true,
        injectMode: 'selective-prefix',
        backgroundMode: 'clean-incremental',
        selectionMode: 'selective',
        ledgerLanguage: 'auto',
        backgroundReasoningEffort: 'low',
        backgroundMaxTokens: 65536,
        recentMessages: 2,
        minNewMessages: 2,
        minNewCharsWithMsgs: 0,
        minNewChars: 5000,
        epochCommitChars: 8000,
        epochMinIntervalMessages: 1,
        roiMaxRatio: 0.85,
        projectIndexEnabled: false,
      },
    })

    // Pass 1: nothing folded -> rewriteIfReady returns null, zero ROI skips, zero epoch commits.
    engine.kick(session)
    await engine.settle('s-060')
    assert.equal(seen.length, 1)
    assert.equal(seen[0].reasoningEffort, 'low')
    assert.equal(seen[0].maxTokens, 65536)
    assert.match(seen[0].system, /foldIndices\/foldGroups/)
    assert.equal(engine.status(session).foldedMessages, 0)
    assert.equal(engine.status(session).roiSkips, 0)
    assert.equal(engine.status(session).epochCommits, 0)
    assert.equal(engine.rewriteIfReady({ sessionId: 's-060', messages }), null)

    // Pass 2: add more messages so Phase A finishes and gets retroactively folded!
    messages.push(textMsg('user', 'Phase B verified?'), textMsg('assistant', 'Checking Phase B'))
    engine.kick(session)
    await engine.settle('s-060')
    assert.equal(seen.length, 2)
    assert.match(seen[1].messages[0].content[0].text, /<still-verbatim-indices>/)
    assert.match(seen[1].messages[0].content[0].text, /PHASE_A_BULK_DETAILS/)

    const st2 = engine.status(session)
    assert.equal(st2.epochCommits, 1)
    assert.equal(st2.foldedMessages, 2)
    assert.equal(st2.ledgerLanguage, 'en')
    assert.equal(buildUiSnapshot(engine, session).foldedMessages, 2)
    assert.equal(buildUiSnapshot(engine, session).selectionMode, 'selective')

    // Normal rewrite hides [1,2], preserves #0 and [3,4]!
    const rw2 = engine.rewriteIfReady({ sessionId: 's-060', messages })
    assert.ok(rw2)
    const rw2Text = JSON.stringify(rw2.messages)
    assert.match(rw2Text, /GOAL_0: Ship feature X safely/)
    assert.doesNotMatch(rw2Text, /PHASE_A_BULK_DETAILS/)
    assert.match(rw2Text, /ACTIVE_PHASE_B_WORK/)
    assert.doesNotMatch(rw2Text, /<reactivated-memory/)

    // Trigger failure recall in the tail: MUST restore folded #2 (not verbatim #3/#4) in English!
    messages.push(
      { role: 'assistant', content: [{ type: 'tool-call', id: 'f1', name: 'bash', arguments: '{"cmd":"pytest"}' }] },
      { role: 'tool', toolCallId: 'f1', content: [{ type: 'text', text: '1 failed\nexit code 1' }] },
    )
    const rwFail = engine.rewriteIfReady({ sessionId: 's-060', messages })
    const lastBlock = rwFail.messages[rwFail.messages.length - 1].content[0].text
    assert.match(lastBlock, /<reactivated-memory trigger="tool-failure"/)
    assert.match(lastBlock, /Original message #2/)
    assert.match(lastBlock, /PHASE_A_BULK_DETAILS/)
    assert.doesNotMatch(lastBlock, /Original message #3/)
    assert.doesNotMatch(lastBlock, /原始消息/)

    // Pass 3: unfold [1, 2] back to verbatim -> bypasses ROI, restores original request (rewriteIfReady -> null).
    messages.push(textMsg('user', 'Need full A raw output'), textMsg('assistant', 'Restoring'))
    engine.kick(session)
    await engine.settle('s-060')
    assert.equal(engine.status(session).foldedMessages, 0)
    assert.equal(engine.status(session).epochCommits, 2)
    assert.equal(engine.rewriteIfReady({ sessionId: 's-060', messages }), null)

    // Verify helper outputs
    assert.ok(measureRawIndicesChars(conversationOf(messages), [2]) > 12000)
    assert.match(buildVerbatimPreview(conversationOf(messages), 5, [1, 2], { language: 'en' }), /#0 user/)
    assert.match(buildIncrementalLedgerPrompt({ currentLedger: null, transcript: '[#0] hi', coveredCount: 1, language: 'en', selectionMode: 'selective', foldedIndices: [2], verbatimPreview: '[#0 user 2c] hi' }).user, /<already-folded>2<\/already-folded>/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('JsonStateStore preserves draft and full 0.6.0 selective snapshot across restart/resume', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dsh-icc-060-store-'))
  try {
    const messages = [
      textMsg('system', 'SYS'),
      textMsg('user', 'GOAL_0: Keep original task verbatim after restart'),
      { role: 'assistant', content: [{ type: 'tool-call', id: 'p1', name: 'bash', arguments: '{"cmd":"ls"}' }] },
      { role: 'tool', toolCallId: 'p1', content: [{ type: 'text', text: 'OLD_DIR_LISTING ' + 'x'.repeat(10000) }] },
      textMsg('user', 'Active fact A'),
      textMsg('assistant', 'ACTIVE_WORK_KEEP_ME'),
      textMsg('user', 'Tail 1'),
      textMsg('assistant', 'Tail 2'),
    ]
    const session = makeFakeSession('s-restart', messages)
    const store1 = new JsonStateStore({ dir })
    let pass = 0
    const llm1 = {
      resolveModelInfo: async () => ({ defaultMaxTokens: 131072 }),
      stream: () => {
        pass += 1
        if (pass === 1) {
          return scriptedStream(JSON.stringify({
            goal: 'Keep original task verbatim after restart',
            focus: { nodeId: 'A', phase: 'scan', reason: 'Keep all verbatim for now' },
            phaseClosed: false,
            upsertNodes: [{ id: 'A', title: 'Scan', tier: 'spine', kind: 'artifact', status: 'active', summary: 'Scanning.', evidence: [1, 2] }],
            foldIndices: [],
          }))
        }
        return scriptedStream(JSON.stringify({
          goal: 'Keep original task verbatim after restart',
          focus: { nodeId: 'B', phase: 'work', reason: 'Dir listing done' },
          phaseClosed: true,
          upsertNodes: [
            { id: 'INV', title: 'Dir listing', tier: 'folded', kind: 'artifact', status: 'done', summary: 'Files found.', evidence: [1, 2] },
            { id: 'B', title: 'Work', tier: 'spine', kind: 'subtask', status: 'active', summary: 'Working.', evidence: [3, 4] },
          ],
          foldGroups: [{ nodeId: 'INV', indices: [1, 2] }],
          keepVerbatimIndices: [3, 4],
        }))
      },
    }
    const cfg = {
      enabledByDefault: true,
      injectMode: 'selective-prefix',
      backgroundMode: 'clean-incremental',
      selectionMode: 'selective',
      protectInitialPrompt: true,
      ledgerLanguage: 'auto',
      recentMessages: 2,
      minNewMessages: 2,
      minNewCharsWithMsgs: 0,
      minNewChars: 5000,
      epochCommitChars: 8000,
      epochMinIntervalMessages: 1,
      projectIndexEnabled: false,
    }

    // Step 1: Pass 1 keeps foldIndices=[] -> ONLY draft persisted (snapshot is null).
    const eng1 = new IncrementalCompressionEngine({ llm: llm1, store: store1, config: cfg })
    eng1.kick(session)
    await eng1.settle('s-restart')
    await store1.flush()
    assert.equal(eng1.status(session).epochCommits, 0)
    assert.equal(eng1.status(session).draftCoveredMessages, 5)
    eng1.dispose()

    // Restart engine #2: must restore draft cursor and NOT re-read [0..4]!
    const store2 = new JsonStateStore({ dir })
    const loaded1 = store2.load('s-restart')
    assert.equal(loaded1.snapshot, null)
    assert.equal(loaded1.draft.coveredCount, 5)
    assert.deepEqual(loaded1.draft.foldedIndices, [])
    assert.equal(loaded1.draft.selectionMode, 'selective')
    assert.equal(loaded1.draft.ledgerLanguage, 'en')

    const seen2 = []
    const eng2 = new IncrementalCompressionEngine({
      llm: {
        resolveModelInfo: async () => ({ defaultMaxTokens: 131072 }),
        stream: (opts) => { seen2.push(opts); return llm1.stream(opts) },
      },
      store: store2,
      config: cfg,
    })
    messages.push(textMsg('user', 'More work'), textMsg('assistant', 'Still active'))
    eng2.kick(session)
    await eng2.settle('s-restart')
    await store2.flush()
    assert.equal(seen2.length, 1)
    assert.match(seen2[0].messages[0].content[0].text, /<still-verbatim-indices>/)
    assert.equal(eng2.status(session).foldedMessages, 2)
    eng2.dispose()

    // Restart engine #3: first synchronous rewriteIfReady MUST restore full selective snapshot
    // (foldedIndices=[1,2], #0 anchored, English ledger, active #3/#4 verbatim) with zero LLM calls!
    const store3 = new JsonStateStore({ dir })
    const loaded2 = store3.load('s-restart')
    assert.equal(loaded2.snapshot.selectionMode, 'selective')
    assert.equal(loaded2.snapshot.protectInitialPrompt, true)
    assert.equal(loaded2.snapshot.ledgerLanguage, 'en')
    assert.deepEqual(loaded2.snapshot.foldedIndices, [1, 2])
    assert.deepEqual(loaded2.snapshot.foldedNodeByIndex, { 1: 'INV', 2: 'INV' })
    assert.equal(loaded2.snapshot.ledger.version, 2)
    assert.equal(loaded2.snapshot.stats.epochCommits, 1)

    const eng3 = new IncrementalCompressionEngine({
      llm: { stream: () => { throw new Error('must not call LLM on restore') } },
      store: store3,
      config: cfg,
    })
    const rw = eng3.rewriteIfReady({ sessionId: 's-restart', messages })
    assert.ok(rw)
    assert.equal(rw.messages[1].content[0].text, 'GOAL_0: Keep original task verbatim after restart')
    assert.match(rw.messages[2].content[0].text, /## Spine & Core Dependencies/)
    const joined = JSON.stringify(rw.messages)
    assert.doesNotMatch(joined, /OLD_DIR_LISTING/)
    assert.match(joined, /ACTIVE_WORK_KEEP_ME/)
    assert.equal(eng3.status(session).epochCommits, 1)
    assert.equal(eng3.status(session).foldedMessages, 2)
    eng3.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
