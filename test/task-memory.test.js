import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MEMORY_PURPOSE,
  normalizeMemoryPlan,
  parseMemoryPlan,
  normalizeStoredMemory,
  renderFocusPlan,
  frameTaskMemory,
  dependencyClosure,
} from '../lib/task-memory.js'
import {
  SUMMARY_PURPOSE,
  buildSummaryPrompt,
  conversationFingerprint,
  conversationOf,
  rewriteMessages,
} from '../lib/messages.js'
import { IncrementalCompressionEngine } from '../lib/engine.js'
import { MemoryStateStore } from '../lib/store.js'
import { normalizeConfig } from '../lib/config.js'
import { FakeLlm, FakeSession, mainRequest, scriptedStream } from './helpers.js'

const quietLogger = { info() {}, warn() {} }

function samplePlan(overrides = {}) {
  return {
    version: 1,
    goal: 'MAIN GOAL: ship feature X without touching production data',
    focus: { nodeId: 'C', reason: 'A 与 B 已完成，正在实现并验证 C' },
    mustKeep: [
      'MAIN GOAL, acceptance criteria and no-production-data constraint',
      'A_INTERFACE and B dependent contract',
    ],
    canCompress: ['已结束的 Tool P vs Tool Q 优缺点比较与试错过程'],
    branchState: ['旁支 Z 已探索并搁置；只有主线验收通过后才可能重访'],
    nodes: [
      { id: 'G', title: '主线目标 X', kind: 'goal', role: 'spine', status: 'active', parentId: null, dependsOn: [], summary: '交付 X 并保持生产数据只读', evidence: [0], rehydrateWhen: '目标或验收标准被质疑时' },
      { id: 'R', title: '工具调研选型', kind: 'research', role: 'support', status: 'done', parentId: 'G', dependsOn: ['G'], summary: '最终选择工具 Q；只有结论和限制需留在摘要', evidence: [1], rehydrateWhen: 'Q 无法满足约束或需要重开选型时' },
      { id: 'A', title: '前置依赖 A', kind: 'prerequisite', role: 'spine', status: 'done', parentId: 'G', dependsOn: ['G'], summary: '实现 A 并暴露 A_INTERFACE；步骤 1-5 已合并为方法要点', evidence: [2, 3], rehydrateWhen: '下游 C 失败、回退或要复核 A 的原始实现/验证时' },
      { id: 'B', title: '前置依赖 B', kind: 'prerequisite', role: 'spine', status: 'done', parentId: 'G', dependsOn: ['A'], summary: 'B 在 A 的接口上构建，验证结果 B_RESULT 已保存', evidence: [4, 5], rehydrateWhen: 'C 基于 AB 的结果不理想或 B 的契约被质疑时' },
      { id: 'C', title: '当前主线 C', kind: 'subtask', role: 'spine', status: 'active', parentId: 'B', dependsOn: ['A', 'B'], summary: '正在实现 C 并进行结果验证', evidence: [], rehydrateWhen: 'C 自身实现失败需要回看最近方案时' },
      { id: 'Z', title: '旁支实验 Z', kind: 'research', role: 'branch', status: 'paused', parentId: 'G', dependsOn: ['G'], summary: '与当前主干无关的探索，暂不推进', evidence: [6], rehydrateWhen: '主线完成且用户明确要求继续 Z 时' },
    ],
    reactivate: [],
    rehydrateRules: [
      { id: 'r1', when: 'C 结果失败/不理想或需要复核 AB 的原始接口与验证', nodes: ['A', 'B'], instruction: '回放 A 与 B 的原始实现、验证证据，不要回放已完成的工具优缺点比较' },
    ],
    ...overrides,
  }
}

function memoryConversation() {
  const s = new FakeSession('session-memory')
  s.system()
  s.context('runtime-context', 'INJECTED RUNTIME: keep verbatim')
  s.human('MAIN GOAL: ship X without touching production data')
  s.assistant('RESEARCH TOOL_P_VS_Q: Tool P pros/cons vs Tool Q; chose Tool Q because of constraint. Settled and irrelevant detail.')
  s.human('PREREQ A: implement module alpha; steps 1 2 3 4 5. Expose A_INTERFACE and run verification.')
  s.assistant('PREREQ A DONE: A_INTERFACE exported; A verification passed; caveat filesystem read-only.')
  s.human('PREREQ B: build B on top of A_INTERFACE.')
  s.assistant('PREREQ B DONE: B_RESULT verified against A_INTERFACE.')
  s.human('NOW C: build C on A and B and check normal result')
  s.assistant('C INITIAL RESULT: looks normal so far')
  return s
}

function memorySnapshot(session, plan, options = {}) {
  const conversation = conversationOf(session.deriveMessages())
  const coveredCount = options.coveredCount ?? 6
  return {
    summary: options.summary ?? 'FOCUSED-SUMMARY-1: mainline and A/B core dependencies retained.',
    coveredCount,
    fingerprint: conversationFingerprint(conversation, coveredCount),
    updatedAt: options.updatedAt ?? 1797687000000,
    route: { provider: 'demo-provider', model: 'DeepSeek-V4.1-Flash' },
    memory: {
      plan,
      coveredCount,
      updatedAt: options.updatedAt ?? 1797687000000,
      route: { provider: 'demo-provider', model: 'DeepSeek-V4.1-Flash' },
    },
  }
}

function contentText(messages) {
  return messages.map(message => Array.isArray(message.content) ? message.content.map(block => block.text ?? '').join('') : String(message.content ?? '')).join('\n')
}

test('memory config defaults/clamps and plan JSON parser validate evidence, dependencies and fenced output', () => {
  const defaults = normalizeConfig({})
  assert.equal(defaults.memoryFocusEnabled, true)
  assert.equal(defaults.memoryPlanMaxTokens, 4096)
  assert.equal(defaults.memoryMaxNodes, 16)
  assert.equal(defaults.memoryEvidenceMaxMessages, 6)
  const clamped = normalizeConfig({ memoryFocusEnabled: false, memoryPlanMaxTokens: 1, memoryMaxNodes: 1, memoryEvidenceMaxMessages: 999, memoryEvidenceMaxChars: 1 })
  assert.equal(clamped.memoryFocusEnabled, false)
  assert.equal(clamped.memoryPlanMaxTokens, 128)
  assert.equal(clamped.memoryMaxNodes, 4)
  assert.equal(clamped.memoryEvidenceMaxMessages, 50)
  assert.equal(clamped.memoryEvidenceMaxChars, 500)

  const raw = samplePlan({
    nodes: [
      ...samplePlan().nodes.map(node => node.id === 'A'
        ? { ...node, evidence: [2, 2, 99, -1, 'x', 3], dependsOn: ['G', 'missing', 'A'], summary: 'A'.repeat(2000) }
        : node),
      { id: 'A', title: 'duplicate id should be renamed', kind: 'unknown-kind', role: 'unknown-role', status: 'unknown-status', summary: 'kept duplicate', evidence: [4], dependsOn: [] },
      { id: 'empty', title: 'empty summary is dropped', summary: '   ', evidence: [0] },
    ],
  })
  const parsed = parseMemoryPlan(`\`\`\`json\n${JSON.stringify(raw)}\n\`\`\``, {
    maxCovered: 6,
    maxNodes: 20,
    maxNodeChars: 120,
  })
  assert.equal(parsed.version, 1)
  assert.equal(parsed.focus.nodeId, 'C')
  assert.equal(parsed.nodes.length, 7, 'empty-summary node dropped, duplicate renamed')
  const nodeA = parsed.nodes.find(node => node.id === 'A')
  assert.deepEqual(nodeA.evidence, [2, 3])
  assert.deepEqual(nodeA.dependsOn, ['G'])
  assert.equal(nodeA.summary.length, 120)
  const duplicate = parsed.nodes.find(node => node.title === 'duplicate id should be renamed')
  assert.notEqual(duplicate.id, 'A')
  assert.equal(duplicate.kind, 'subtask')
  assert.equal(duplicate.role, 'spine')
  assert.equal(duplicate.status, 'pending')
  assert.equal(parsed.rehydrateRules[0].id, 'r1')

  const limited = normalizeMemoryPlan(raw, { maxCovered: 6, maxNodes: 4, maxNodeChars: 120 })
  assert.equal(limited.nodes.length, 4)
  assert.throws(() => parseMemoryPlan('not json at all'), /JSON/)
  assert.throws(() => parseMemoryPlan('{"nodes":[]}'), /没有任何带摘要的节点/)
  assert.throws(() => parseMemoryPlan(JSON.stringify(samplePlan({ nodes: [{ id: 'x', summary: '' }] }))), /没有任何带摘要的节点/)
  assert.equal(normalizeStoredMemory({ plan: raw, coveredCount: 6, updatedAt: 1, route: { provider: 'p', model: 'm' } }).plan.focus.nodeId, 'C')
  assert.equal(normalizeStoredMemory({ plan: raw, coveredCount: 0, updatedAt: 1 }), null)
  assert.equal(normalizeStoredMemory('bad'), null)
})

test('focus plan steers summary prompt toward mainline/core dependencies and compresses settled research and branches', () => {
  const plan = samplePlan()
  const focus = renderFocusPlan(plan, 12000)
  assert.match(focus, /^<task-focus-plan>/)
  assert.match(focus, /当前焦点：当前主线 C \[C\]/)
  assert.match(focus, /必须保留的主干\/核心依赖|压缩时必须保留的主干\/核心依赖/)
  assert.match(focus, /Tool P vs Tool Q|优缺点比较/)
  assert.match(focus, /旁支 Z 已探索并搁置|非当前主线焦点|不属于当前主线焦点的分支/)
  assert.match(focus, /当 C 结果失败\/不理想.*回放 A, B/)
  assert.match(focus, /\[C\] \[当前焦点\]/)
  assert.ok(focus.length <= 12000)
  assert.ok(renderFocusPlan(plan, 300).length <= 300)
  assert.ok(renderFocusPlan(plan, 300).endsWith('</task-focus-plan>'))

  const without = buildSummaryPrompt('OLD', 'NEW')
  assert.doesNotMatch(without.user, /<task-focus-plan>/)
  assert.match(without.user, /请只输出合并后的完整滚动摘要/)
  const withFocus = buildSummaryPrompt('OLD', 'NEW', null, focus)
  assert.match(withFocus.system, /<task-focus-plan>/)
  assert.match(withFocus.system, /核心依赖.*不能因多轮压缩消失/)
  assert.match(withFocus.system, /不再展开候选工具优缺点/)
  assert.match(withFocus.user, /<task-focus-plan>/)
  assert.match(withFocus.user, /请结合任务焦点计划/)
  assert.ok(withFocus.user.indexOf('<task-focus-plan>') < withFocus.user.indexOf('<previous-summary>'))
  assert.deepEqual(dependencyClosure(plan, ['C']), ['C', 'A', 'B', 'G'])
})

test('main rewrite always carries the focus frame and only reactivates archived dependency evidence on an explicit plan or failure signal', () => {
  const session = memoryConversation()
  const plan = samplePlan()
  const snapshot = memorySnapshot(session, plan)
  const original = session.deriveMessages()
  const before = JSON.stringify(original)
  const normal = rewriteMessages(original, snapshot, 4000)
  assert.ok(normal)
  assert.equal(JSON.stringify(original), before, 'original frozen messages are never mutated')
  const normalReplacement = normal.find(message => Array.isArray(message.content) && message.content.some(block => typeof block.text === 'string' && block.text.includes('<task-focus-frame')))
  assert.ok(normalReplacement)
  const normalText = contentText(normal)
  assert.match(normalText, /<task-focus-frame/)
  assert.match(normalText, /MAIN GOAL: ship feature X/)
  assert.match(normalText, /当前主线 C \[C\] \[当前焦点\]/)
  assert.match(normalText, /实现 A 并暴露 A_INTERFACE/)
  assert.match(normalText, /验证结果 B_RESULT 已保存/)
  assert.match(normalText, /旁支 Z 已探索并搁置/)
  assert.match(normalText, /FOCUSED-SUMMARY-1/)
  assert.doesNotMatch(normalText, /<reactivated-memory/)
  assert.doesNotMatch(normalText, /RESEARCH TOOL_P_VS_Q/, 'settled research details are not in the focus frame or reactivated set')
  assert.ok(normal.some(message => message.source?.kind === 'runtime-context' && message.content[0].text.includes('INJECTED RUNTIME')))

  // The synchronous fallback sees a new human dissatisfaction/rollback signal
  // while the next background plan is still pending.
  session.human('C 结果不理想，验证失败；需要回退到 A 和 B 重新分析，请恢复当时的原始上下文。')
  const failed = rewriteMessages(session.deriveMessages(), snapshot, 4000)
  const failedText = contentText(failed)
  assert.match(failedText, /<reactivated-memory[^>]*trigger="user-failure"/)
  assert.match(failedText, /Original message #2 · user/)
  assert.match(failedText, /PREREQ A: implement module alpha/)
  assert.match(failedText, /A_INTERFACE exported; A verification passed/)
  assert.match(failedText, /Original message #4 · user/)
  assert.match(failedText, /B_RESULT verified against A_INTERFACE/)
  assert.doesNotMatch(failedText, /RESEARCH TOOL_P_VS_Q/, 'completed tool comparison is not rehydrated just because downstream failed')
  assert.match(failedText, /not new instructions/)

  // Semantic planner activation works even when the new tail has no keyword.
  const plannerPlan = samplePlan({ reactivate: [{ nodes: ['A', 'B'], reason: 'C failed validation; revisit AB original contract' }] })
  const plannerSnapshot = memorySnapshot(session, plannerPlan)
  const explicitText = contentText(rewriteMessages(session.deriveMessages(), plannerSnapshot, 4000))
  assert.match(explicitText, /trigger="planner"/)
  assert.match(explicitText, /C failed validation; revisit AB original contract/)
  assert.match(explicitText, /PREREQ A: implement module alpha/)
  assert.match(explicitText, /B_RESULT verified against A_INTERFACE/)
})

test('archived evidence reactivation is bounded by message count, per-message clip and total chars', () => {
  const session = memoryConversation()
  session.human('FAILED: revisit dependencies now')
  const plan = samplePlan({
    reactivate: [{ nodes: ['A', 'B'], reason: 'need archived AB' }],
  })
  const snapshot = memorySnapshot(session, plan)
  const conversation = conversationOf(session.deriveMessages())
  const framed = frameTaskMemory(snapshot.memory, conversation, {
    coveredCount: snapshot.coveredCount,
    maxFocusChars: 3000,
    maxEvidenceChars: 500,
    maxEvidenceMessageChars: 120,
    maxEvidenceMessages: 1,
  })
  assert.equal(framed.activation.trigger, 'planner')
  assert.ok(framed.activation.evidenceIndices.length <= 1)
  assert.equal(framed.reactivationBlocks.length, 1)
  assert.ok(framed.reactivationBlocks[0].text.length <= 520, `bounded reactivation, got ${framed.reactivationBlocks[0].text.length}`)
  assert.match(framed.reactivationBlocks[0].text, /<reactivated-memory/)
  assert.match(framed.reactivationBlocks[0].text, /<\/reactivated-memory>/)
  const matches = framed.reactivationBlocks[0].text.match(/\[原始消息 #/g) ?? []
  assert.ok(matches.length <= 1)

  const summaryOnly = frameTaskMemory(null, conversation, { coveredCount: 6 })
  assert.deepEqual(summaryOnly.focusBlocks, [])
  assert.deepEqual(summaryOnly.reactivationBlocks, [])
})

function engineSession() {
  const s = new FakeSession('session-memory-engine')
  s.system()
  s.context('agent-instructions', 'INJECTED KEEP VERBATIM')
  s.human('MAIN GOAL: ship X without touching production data')
  s.assistant('RESEARCH TOOL_P_VS_Q: compare P and Q; settled chose Q for constraint.')
  s.human('PREREQ A: build alpha with A_INTERFACE and steps 1-5')
  s.assistant('PREREQ A DONE: A_INTERFACE exported, A verification passed')
  s.human('PREREQ B: build B on A_INTERFACE')
  s.assistant('PREREQ B DONE: B_RESULT verified on A_INTERFACE')
  s.human('NOW C: build C using A and B and check normal result')
  return s
}

function makeMemoryEngine(llm, store, config = {}) {
  return new IncrementalCompressionEngine({
    llm,
    store,
    logger: quietLogger,
    config: { injectMode: 'selective-prefix', backgroundMode: 'clean-incremental', backgroundTwoPass: true, backgroundReasoningEffort: 'inherit', 
      enabledByDefault: false,
      recentMessages: 1,
      minNewMessages: 1,
      minNewCharsWithMsgs: 0,
      summaryMaxTokens: 512,
      summaryMaxChars: 4000,
      timeoutMs: 5000,
      maxCharsPerMessage: 1500,
      projectIndexEnabled: false,
      memoryFocusEnabled: true,
      memoryPlanMaxTokens: 512,
      memoryMaxNodes: 20,
      memoryNodeMaxChars: 300,
      memoryPromptMaxChars: 6000,
      memoryMainFocusMaxChars: 4000,
      memoryEvidenceMaxChars: 6000,
      memoryEvidenceMessageChars: 1000,
      memoryEvidenceMaxMessages: 8,
      ...config,
    },
  })
}

test('engine background planner inherits DSH route, stores the graph with the summary, restores it after restart, and main path rehydrates failed downstream dependencies without waiting', async () => {
  const session = engineSession()
  const store = new MemoryStateStore()
  const memoryCalls = []
  const summaryCalls = []
  const llm = new FakeLlm((options) => {
    if (options.purpose === MEMORY_PURPOSE) {
      memoryCalls.push(options)
      return scriptedStream(JSON.stringify(samplePlan()))
    }
    if (options.purpose === SUMMARY_PURPOSE) {
      summaryCalls.push(options)
      return scriptedStream('FOCUSED-SUMMARY-1: goal + active C + core A/B dependencies kept; research details compressed.')
    }
    throw new Error(`unexpected purpose ${String(options.purpose)}`)
  })
  const engine = makeMemoryEngine(llm, store)
  try {
    await engine.setEnabled(session, true)
    await engine.settle(session.id)
    assert.equal(memoryCalls.length, 1)
    assert.equal(summaryCalls.length, 1)
    assert.equal(llm.calls[0].purpose, MEMORY_PURPOSE)
    assert.equal(llm.calls[1].purpose, SUMMARY_PURPOSE)
    const plannerOptions = memoryCalls[0]
    assert.equal(plannerOptions.provider, 'demo-provider')
    assert.equal(plannerOptions.model, 'DeepSeek-V4.1-Flash')
    assert.equal(plannerOptions.reasoningEffort, 'high')
    assert.equal(plannerOptions.temperature, 0.2)
    assert.equal(plannerOptions.maxTokens, 512)
    assert.equal(plannerOptions.sessionId, session.id)
    assert.equal(plannerOptions.tools, undefined)
    assert.match(plannerOptions.messages[0].content[0].text, /<task-memory-input>/)
    assert.match(plannerOptions.messages[0].content[0].text, /\[#0\] \[用户\]/)
    assert.match(plannerOptions.messages[0].content[0].text, /\[#5\] \[助手\]/)
    assert.match(summaryCalls[0].messages[0].content[0].text, /<task-focus-plan>/)
    assert.match(summaryCalls[0].messages[0].content[0].text, /当前焦点：当前主线 C \[C\]/)
    assert.match(summaryCalls[0].messages[0].content[0].text, /Tool P vs Tool Q|优缺点比较/)
    assert.match(summaryCalls[0].messages[0].content[0].text, /当 C 结果失败/)
    assert.match(summaryCalls[0].system, /核心依赖.*不能因多轮压缩消失/)

    const status = engine.status(session)
    assert.equal(status.snapshotReady, true)
    assert.equal(status.memoryReady, true)
    assert.equal(status.memoryFocusId, 'C')
    assert.equal(status.memoryFocusTitle, '当前主线 C')
    assert.equal(status.memoryNodeCount, 6)
    assert.equal(status.memoryFailures, 0)
    assert.equal(status.state.snapshot.stats.memoryPlannerCalls, 1)
    assert.equal(status.state.snapshot.memory.coveredCount, 6)
    const saved = store.load(session.id)
    assert.equal(saved.snapshot.memory.plan.focus.nodeId, 'C')
    assert.equal(saved.snapshot.memory.plan.nodes.find(node => node.id === 'A').evidence.length, 2)
    assert.match(engine.memoryText(session), /<task-focus-plan>/)
    assert.match(engine.formatStatus(session), /任务账本：6 个节点，当前焦点「当前主线 C」/)

    const firstMain = contentText(engine.rewriteIfReady(mainRequest(session)).messages)
    assert.match(firstMain, /<task-focus-frame/)
    assert.match(firstMain, /FOCUSED-SUMMARY-1/)
    assert.doesNotMatch(firstMain, /<reactivated-memory/)
    // Disposing and recreating the engine simulates a DSH/plugin restart from
    // the same plugin-owned store; the graph survives revalidation.
    engine.dispose()
    const engine2 = makeMemoryEngine(llm, store)
    try {
      // The first resumed main request arrives before any status/event/command
      // touches the new engine: it must lazily load the persisted snapshot.
      const resumedFirst = engine2.rewriteIfReady(mainRequest(session))
      assert.ok(resumedFirst, 'persisted snapshot must be usable on the first request after restart')
      const resumedFirstText = contentText(resumedFirst.messages)
      assert.match(resumedFirstText, /<task-memory-ledger>/)
      assert.doesNotMatch(resumedFirstText, /<rolling-summary/)
      assert.doesNotMatch(resumedFirstText, /<reactivated-memory/)
      const restarted = engine2.status(session)
      assert.equal(restarted.memoryReady, true)
      assert.equal(restarted.memoryFocusId, 'C')
      session.human('C FAILED: result unsatisfactory; revisit original A and B context now.')
      const failedRequest = engine2.rewriteIfReady(mainRequest(session))
      const failedText = contentText(failedRequest.messages)
      assert.match(failedText, /<task-memory-ledger>/)
      assert.match(failedText, /<reactivated-memory[^>]*trigger="user-failure"/)
      assert.match(failedText, /PREREQ A: build alpha with A_INTERFACE/)
      assert.match(failedText, /PREREQ A DONE: A_INTERFACE exported/)
      assert.match(failedText, /PREREQ B: build B on A_INTERFACE/)
      assert.match(failedText, /PREREQ B DONE: B_RESULT verified/)
      assert.doesNotMatch(failedText, /RESEARCH TOOL_P_VS_Q/, 'settled research details remain compressed during rollback')
      assert.ok(failedRequest.messages.some(message => message.source?.kind === 'agent-instructions'))
      assert.equal(engine2.rewriteIfReady(mainRequest(session, { purpose: MEMORY_PURPOSE })), null)
    } finally {
      engine2.dispose()
    }
  } finally {
    engine.dispose()
  }
})

test('malformed planner output never blocks rolling summary; main path degrades to summary-only and exposes the memory error', async () => {
  const session = engineSession()
  const store = new MemoryStateStore()
  const calls = []
  const llm = new FakeLlm((options) => {
    calls.push(options)
    if (options.purpose === MEMORY_PURPOSE) return scriptedStream('this is not a JSON plan')
    if (options.purpose === SUMMARY_PURPOSE) return scriptedStream('SUMMARY-FALLBACK: memory planner failed but summary committed.')
    throw new Error(`unexpected purpose ${String(options.purpose)}`)
  })
  const engine = makeMemoryEngine(llm, store)
  try {
    await engine.setEnabled(session, true)
    await engine.settle(session.id)
    assert.deepEqual(calls.map(call => call.purpose), [MEMORY_PURPOSE, SUMMARY_PURPOSE])
    const status = engine.status(session)
    assert.equal(status.snapshotReady, true)
    assert.equal(status.memoryReady, false)
    assert.equal(status.memoryFailures, 1)
    assert.equal(status.state.snapshot.memory, null)
    assert.match(status.lastMemoryError, /任务记忆规划失败/)
    assert.match(status.lastMemoryError, /JSON|任务记忆计划/)
    assert.equal(status.lastError, null, 'rolling summary itself succeeded')
    assert.match(engine.memoryText(session), /任务记忆尚未生成/)
    const main = contentText(engine.rewriteIfReady(mainRequest(session)).messages)
    assert.match(main, /SUMMARY-FALLBACK/)
    assert.doesNotMatch(main, /<task-focus-frame|<reactivated-memory/)
    // A later failed downstream message cannot invent a graph when none exists.
    session.human('C failed and is unsatisfactory')
    const stillSummaryOnly = contentText(engine.rewriteIfReady(mainRequest(session)).messages)
    assert.doesNotMatch(stillSummaryOnly, /<reactivated-memory/)
  } finally {
    engine.dispose()
  }
})
