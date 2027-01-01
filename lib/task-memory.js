/**
 * Dependency/causality-aware task memory for async context compression.
 *
 * The background planner builds a compact task graph (goal, spine, prerequisite
 * research, branches, constraints, verification). Rolling summaries use the
 * graph to keep the mainline and critical dependencies while demoting settled
 * research/branch detail. The synchronous main path reads the last completed
 * plan: it always gets a compact focus frame and can reactivate original
 * archived messages when downstream work fails or the plan explicitly asks to
 * revisit a node. No function here mutates a request or writes DSH events.
 */

export const MEMORY_PURPOSE = 'incremental-context-memory-plan'
export const MEMORY_VERSION = 1
export const LEDGER_VERSION = 2

const KINDS = new Set(['goal', 'constraint', 'research', 'prerequisite', 'subtask', 'decision', 'artifact', 'verification', 'risk'])
const ROLES = new Set(['spine', 'support', 'branch'])
const TIERS = new Set(['spine', 'folded', 'parked'])
const STATUSES = new Set(['active', 'done', 'pending', 'failed', 'blocked', 'reopened', 'paused', 'discarded'])
const ROLE_TO_TIER = Object.freeze({ spine: 'spine', support: 'folded', branch: 'parked' })
const TIER_TO_ROLE = Object.freeze({ spine: 'spine', folded: 'support', parked: 'branch' })
const TIER_ORDER = Object.freeze({ spine: 0, folded: 1, parked: 2 })
const EXEC_TOOL_NAMES = /^(?:bash|pwsh|powershell|sh|zsh|shell|terminal|exec|run|run_command|execute|python|node|cmd|bash_persistent|pwsh_persistent)$/i
const READ_TOOL_NAMES = /^(?:read|read_file|fs_read|grep|rg|search|glob|find|ls|list|fs_search|view)$/i

function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

function clipText(value, maxChars, language = 'zh') {
  const text = String(value ?? '').trim()
  if (text.length <= maxChars) return text
  const note = language === 'en'
    ? `\n...(truncated, original length ${text.length} chars)`
    : `\n…（已截断，原长 ${text.length} 字符）`
  return `${text.slice(0, Math.max(0, maxChars - note.length)).trimEnd()}${note}`
}

function boundedText(value, maxChars) {
  return typeof value === 'string' ? value.trim().slice(0, maxChars) : ''
}

function stringList(value, itemMax, maxItems) {
  if (!Array.isArray(value)) return []
  return value
    .map(item => boundedText(item, itemMax))
    .filter(Boolean)
    .slice(0, maxItems)
}

function normalizeId(value) {
  return boundedText(value, 64).replace(/\s+/g, '_')
}

function clampInteger(value, min, max, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback
}

function sanitizeAttr(value) {
  return String(value ?? '').replace(/[<>"&]/g, "'").slice(0, 300)
}

/**
 * Normalize an already-parsed plan. Throws only when there is no usable node;
 * malformed fields fall back safely. Evidence indices stay within maxCovered.
 */
export function normalizeMemoryPlan(raw, {
  maxCovered = 0,
  maxNodes = 48,
  maxNodeChars = 700,
  maxEvidencePerNode = 8,
  maxRules = 20,
} = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('任务记忆计划不是 JSON 对象')
  if (!Array.isArray(raw.nodes)) throw new Error('任务记忆计划缺少 nodes 数组')
  const nodes = []
  const usedIds = new Set()
  for (const item of raw.nodes) {
    if (item === null || typeof item !== 'object' || nodes.length >= maxNodes) continue
    let id = normalizeId(item.id)
    if (id.length === 0 || usedIds.has(id)) {
      let n = nodes.length + 1
      while (usedIds.has(`n${n}`)) n += 1
      id = `n${n}`
    }
    const summary = boundedText(item.summary, maxNodeChars)
    const title = boundedText(item.title, 180) || summary.slice(0, 80) || id
    if (summary.length === 0) continue
    usedIds.add(id)
    const deps = []
    if (Array.isArray(item.dependsOn)) {
      for (const dep of item.dependsOn) {
        const depId = normalizeId(dep)
        if (depId.length > 0 && depId !== id && !deps.includes(depId)) deps.push(depId)
      }
    }
    const evidence = []
    if (Array.isArray(item.evidence)) {
      for (const entry of item.evidence) {
        const idx = Number(entry)
        if (Number.isInteger(idx) && idx >= 0 && idx < maxCovered && !evidence.includes(idx)) evidence.push(idx)
        if (evidence.length >= maxEvidencePerNode) break
      }
    }
    nodes.push({
      id,
      title,
      kind: KINDS.has(item.kind) ? item.kind : 'subtask',
      role: ROLES.has(item.role) ? item.role : 'spine',
      status: STATUSES.has(item.status) ? item.status : 'pending',
      parentId: typeof item.parentId === 'string' && item.parentId.trim() ? normalizeId(item.parentId) : null,
      dependsOn: deps.slice(0, 24),
      summary,
      evidence,
      rehydrateWhen: boundedText(item.rehydrateWhen, 600),
    })
  }
  if (nodes.length === 0) throw new Error('任务记忆计划没有任何带摘要的节点')
  const ids = new Set(nodes.map(node => node.id))
  for (const node of nodes) {
    if (node.parentId === node.id || !ids.has(node.parentId)) node.parentId = null
    node.dependsOn = node.dependsOn.filter(dep => ids.has(dep) && dep !== node.id)
  }
  let goal = boundedText(raw.goal, 1200)
  if (goal.length === 0) {
    goal = nodes.find(node => node.kind === 'goal')?.summary ?? nodes[0].summary
  }
  const focusRaw = raw.focus !== null && typeof raw.focus === 'object' && !Array.isArray(raw.focus) ? raw.focus : {}
  let focusNodeId = normalizeId(focusRaw.nodeId)
  if (!ids.has(focusNodeId)) {
    focusNodeId = (nodes.find(node => node.role === 'spine' && node.status === 'active')?.id
      ?? nodes.find(node => node.kind === 'goal')?.id
      ?? nodes[0].id)
  }
  const focus = {
    nodeId: focusNodeId,
    reason: boundedText(focusRaw.reason, 800) || '按当前对话进展确定当前焦点',
  }
  const reactivate = []
  if (Array.isArray(raw.reactivate)) {
    for (const entry of raw.reactivate) {
      if (reactivate.length >= 8) break
      const sourceIds = typeof entry === 'string' ? [entry] : (entry !== null && typeof entry === 'object' && Array.isArray(entry.nodes) ? entry.nodes : [])
      const targetIds = [...new Set(sourceIds.map(normalizeId).filter(id => ids.has(id)))].slice(0, 16)
      if (targetIds.length === 0) continue
      reactivate.push({
        nodes: targetIds,
        reason: (entry !== null && typeof entry === 'object' ? boundedText(entry.reason, 700) : '') || '需要复核相关依赖的原始上下文',
      })
    }
  }
  const rehydrateRules = []
  if (Array.isArray(raw.rehydrateRules)) {
    for (const entry of raw.rehydrateRules) {
      if (rehydrateRules.length >= maxRules || entry === null || typeof entry !== 'object') continue
      const targetIds = [...new Set((Array.isArray(entry.nodes) ? entry.nodes : []).map(normalizeId).filter(id => ids.has(id)))].slice(0, 16)
      const when = boundedText(entry.when, 700)
      if (!when || targetIds.length === 0) continue
      rehydrateRules.push({
        id: normalizeId(entry.id) || `r${rehydrateRules.length + 1}`,
        when,
        nodes: targetIds,
        instruction: boundedText(entry.instruction, 700) || '回放相关节点的原始消息作为历史证据。',
      })
    }
  }
  const plan = {
    version: MEMORY_VERSION,
    goal,
    focus,
    mustKeep: stringList(raw.mustKeep, 700, 20),
    canCompress: stringList(raw.canCompress, 700, 16),
    branchState: stringList(raw.branchState, 700, 16),
    nodes,
    reactivate,
    rehydrateRules,
  }
  if (plan.mustKeep.length === 0) {
    const focusNode = nodes.find(node => node.id === focusNodeId)
    plan.mustKeep = [
      `主线目标：${goal}`,
      focusNode ? `当前焦点：${focusNode.title} — ${focusNode.summary}` : '当前焦点与主干依赖',
    ]
  }
  return plan
}

/** Parse model output as strict JSON (optionally fenced) into a validated plan. */
export function parseMemoryPlan(text, options = {}) {
  if (typeof text !== 'string' || text.trim().length === 0) throw new Error('任务记忆规划器返回空内容')
  let value = text.trim()
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(value)
  if (fence) value = fence[1].trim()
  if (!value.startsWith('{')) {
    const first = value.indexOf('{')
    const last = value.lastIndexOf('}')
    if (first < 0 || last <= first) throw new Error('任务记忆规划器未返回 JSON 对象')
    value = value.slice(first, last + 1)
  }
  let parsed
  try {
    parsed = JSON.parse(value)
  } catch (error) {
    throw new Error(`任务记忆计划 JSON 无法解析：${messageOf(error)}`)
  }
  return normalizeMemoryPlan(parsed, options)
}

function normalizeEvidenceList(value, maxCovered, maxEvidencePerNode) {
  if (!Array.isArray(value)) return []
  const result = []
  for (const entry of value) {
    const idx = Number(entry)
    if (Number.isInteger(idx) && idx >= 0 && idx < maxCovered && !result.includes(idx)) result.push(idx)
    if (result.length >= maxEvidencePerNode) break
  }
  return result
}

/** Validate a persisted plugin-owned memory record; invalid cache is ignored. */
export function normalizeStoredMemory(raw) {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
    const coveredCount = Number(raw.coveredCount)
    if (!Number.isInteger(coveredCount) || coveredCount <= 0) return null
    if (!Number.isFinite(raw.updatedAt) || raw.updatedAt <= 0) return null
    const planRaw = raw.plan !== null && typeof raw.plan === 'object' ? raw.plan : null
    if (planRaw === null) return null
    const plan = normalizeMemoryPlan(planRaw, { maxCovered: coveredCount })
    return {
      plan,
      coveredCount,
      updatedAt: raw.updatedAt,
      route: raw.route && typeof raw.route === 'object'
        ? { provider: String(raw.route.provider ?? ''), model: String(raw.route.model ?? '') }
        : undefined,
    }
  } catch {
    return null
  }
}

/** Background planner prompt: update the dependency graph, never write the summary itself. */
export function buildMemoryPlannerPrompt({ previousMemory = null, previousSummary = '', transcript, coveredCount }) {
  const system = [
    '你是后台的“任务依赖与记忆策展器”。你不写对话摘要，只维护一份用于异步压缩与按需回源的任务图。',
    '概念：主线（role=spine）是用户当前真正推进的目标、验收标准、主干步骤和核心依赖。前置/调研（support）是为选型、探路、验证可行性做的工作；结论落地后，比较过程、工具优缺点、失败候选等细节可以降权为最终选择、关键约束与证据索引，但尚未定论或下游仍依赖的证据必须保留。分支（branch）是探索过但不推进当前主线的旁支，只保留结论、搁置原因及何时重访。',
    '证据使用全局对话消息索引，格式见 <new-messages> 中的 [#数字]。只能引用实际出现的索引；参考 <previous-memory> 时原样保留仍有效的证据索引，被新消息否定时更新。每个节点最多 8 个证据索引。',
    '规则：',
    '1. 输出完整更新后的图，不要只输出增量。主干节点不能因旧而删除；工作量大的前置步骤不必逐个当主线，只保留影响接口、约束、失败原因、验证的节点，其余压进 summary 的方法要点。',
    '2. 已完成且不再比较的调研节点 role=support、status=done；summary 只留最终故选与关键理由/约束，evidence 指向原始调研/选型消息，rehydrateWhen 写清何时需要重看原调研。',
    '3. 已完成但仍是当前焦点依赖的步骤 status=done、role=spine，summary 保留实现接口、数据、决定、验证结果、失败原因与限制，evidence 指向原始关键消息。这些是核心依赖，不可压没。',
    '4. focus.nodeId 是当前正在推进的节点；开始 C 就指向 C。若 C 结果失败/不理想/未达预期，把 C 标 failed/reopened，更新依赖与焦点，并在 reactivate 写出此时需要立即恢复哪些已完成依赖的原始证据及原因。问题已解决或焦点前进后清空 reactivate。',
    '5. rehydrateRules 为以后可能的重访留条件：{id,when,nodes,instruction}；when 写具体触发情形。reactivate 为当前就要回注的节点：[{nodes:[节点id],reason}]，不需要时 []。',
    '6. mustKeep 写摘要必须保留的主干/约束/核心依赖；canCompress 写可压缩为结论或降权的细节；branchState 写非主线分支的简短状态。不要编造未出现的事实；不确定时保留保守描述。',
    '7. 用原对话主要语言，仅输出一个 JSON 对象，不要 Markdown 代码栏或解释。',
  ].join('\n')
  const schema = `{
  "version": 1,
  "goal": "主线目标",
  "focus": {"nodeId": "当前节点id", "reason": "为何是当前焦点"},
  "mustKeep": ["主干/核心依赖/约束"],
  "canCompress": ["可以降权的调研或过程细节"],
  "branchState": ["分支状态"],
  "nodes": [
    {"id":"n0","title":"标题","kind":"goal|constraint|research|prerequisite|subtask|decision|artifact|verification|risk","role":"spine|support|branch","status":"active|done|pending|failed|blocked|reopened|paused","parentId":null,"dependsOn":[],"summary":"该节点必须留下的浓缩内容","evidence":[0],"rehydrateWhen":"以后何时需要原始证据"}
  ],
  "reactivate": [{"nodes":["节点id"],"reason":"当前为何需要恢复原始消息"}],
  "rehydrateRules": [{"id":"r1","when":"以后何种失败/回看情形","nodes":["节点id"],"instruction":"回源哪些原始事实"}]
}`
  const previous = previousMemory?.plan
    ? JSON.stringify(previousMemory.plan)
    : '（无。首次建立任务图。）'
  const summary = typeof previousSummary === 'string' && previousSummary.trim().length > 0 ? previousSummary.trim() : '（无。）'
  const user = [
    '<task-memory-input>',
    `已覆盖的对话消息数：${coveredCount}（有效证据索引为 0 到 ${Math.max(0, coveredCount - 1)}）`,
    '<previous-memory>',
    previous,
    '</previous-memory>',
    '<previous-summary>',
    summary,
    '</previous-summary>',
    '<new-messages>',
    transcript,
    '</new-messages>',
    '<output-schema>',
    schema,
    '</output-schema>',
    '请只输出更新后的任务图 JSON 对象。',
    '</task-memory-input>',
  ].join('\n')
  return { system, user }
}

/** Concise task-order plan appended to the rolling summarizer prompt. */
export function renderFocusPlan(plan, maxChars = 12000) {
  if (!plan || !Array.isArray(plan.nodes) || plan.nodes.length === 0) return ''
  const focusNode = plan.nodes.find(node => node.id === plan.focus?.nodeId)
  const lines = []
  lines.push('<task-focus-plan>')
  lines.push(`主线目标：${plan.goal}`)
  lines.push(`当前焦点：${focusNode ? `${focusNode.title} [${focusNode.id}]` : plan.focus?.nodeId ?? '未知'} — ${plan.focus?.reason ?? ''}`)
  if (plan.mustKeep?.length) {
    lines.push('压缩时必须保留的主干/核心依赖：')
    for (const item of plan.mustKeep) lines.push(`- ${item}`)
  }
  if (plan.canCompress?.length) {
    lines.push('可以降权为结论或删去的过程细节：')
    for (const item of plan.canCompress) lines.push(`- ${item}`)
  }
  if (plan.branchState?.length) {
    lines.push('不属于当前主线焦点的分支（简短保留，不占主干篇幅）：')
    for (const item of plan.branchState) lines.push(`- ${item}`)
  }
  lines.push('任务依赖图（用于辨别主干、前置与分支；原始证据索引只供以后回源，不要写进摘要）：')
  for (const node of plan.nodes) {
    const focus = node.id === plan.focus?.nodeId ? ' [当前焦点]' : ''
    const separator = /[。.!?；;]$/.test(node.summary.trim()) ? '' : '；'
    const deps = node.dependsOn?.length ? `${separator}依赖 ${node.dependsOn.join(', ')}` : ''
    const evidence = node.evidence?.length ? `；原始证据 ${node.evidence.map(idx => `#${idx}`).join(', ')}` : ''
    lines.push(`- (${node.role}/${node.kind}/${node.status}) ${node.title} [${node.id}]${focus}：${node.summary}${deps}${evidence}`)
    if (node.rehydrateWhen) lines.push(`  以后何时回源：${node.rehydrateWhen}`)
  }
  if (plan.reactivate?.length) {
    lines.push('当前已被判定需要回看的依赖：')
    for (const entry of plan.reactivate) lines.push(`- ${entry.nodes.join(', ')}：${entry.reason}`)
  }
  if (plan.rehydrateRules?.length) {
    lines.push('未来回源规则：')
    for (const rule of plan.rehydrateRules) lines.push(`- 当 ${rule.when} → 回放 ${rule.nodes.join(', ')}；${rule.instruction}`)
  }
  lines.push('</task-focus-plan>')
  const text = lines.join('\n')
  if (text.length <= maxChars) return text
  const end = '</task-focus-plan>'
  const note = '\n…（焦点计划过长，已截断部分图细节）\n'
  const keep = Math.max(0, maxChars - end.length - note.length)
  return `${text.slice(0, keep).trimEnd()}${note}${end}`
}

function nodeMapOf(plan) {
  const map = new Map()
  for (const node of plan.nodes) map.set(node.id, node)
  return map
}

/** BFS over dependsOn + parentId edges, returning seeds first then their dependencies. */
export function dependencyClosure(plan, startIds, { includeParents = true } = {}) {
  const map = nodeMapOf(plan)
  const ordered = []
  const seen = new Set()
  const queue = []
  for (const id of startIds) {
    if (map.has(id) && !seen.has(id)) {
      seen.add(id)
      ordered.push(id)
      queue.push(id)
    }
  }
  while (queue.length > 0) {
    const node = map.get(queue.shift())
    const next = [...(node.dependsOn ?? [])]
    if (includeParents && node.parentId) next.push(node.parentId)
    for (const id of next) {
      if (!map.has(id) || seen.has(id)) continue
      seen.add(id)
      ordered.push(id)
      queue.push(id)
    }
  }
  return ordered
}

const FAILURE_SIGNAL = /(?:失败|不理想|未达预期|不如预期|不达标|不行|不对|结果(?:不|有(?:问题|误))|未通过|没过|错了|有误|返工|重做|重来|回退|回滚|推翻|重新(?:做|试|验证|分析|检查|评估|实现|设计|审阅)|回归|复现|卡住|阻塞|\b(?:failed|failure|unsatisfactory|not ideal|incorrect|wrong|revisit|rollback|roll back|revert|retry|redo|rework|regression|does not work|doesn't work|did not work|didn't work)\b)/i
const TOOL_FAILURE_SIGNAL = /(?:(?:exit\s*(?:code|status)|command\s+exited\s+with\s+code|returncode|\brc)\s*[:=]?\s*[1-9]\d*|traceback\s*\(most\s+recent\s+call\s+last\)|(?:^|\n)\s*(?:assertionerror|syntaxerror|typeerror|referenceerror|moduleNotFoundError|importerror)\s*:|(?:^|\n)\s*(?:npm\s+err!|pytest\s+failed|test\s+failed|failed\b|fail\s*:)|[1-9]\d*\s+failed\b)/i

function isExecutionToolName(name) {
  if (typeof name !== 'string' || !name.trim()) return false
  const n = name.trim()
  if (READ_TOOL_NAMES.test(n)) return false
  return EXEC_TOOL_NAMES.test(n)
}

function toolResultTextOf(message) {
  if (!message || message.role !== 'tool') return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  const parts = []
  for (const block of message.content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'tool-result' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

function collectToolCallNames(conversation) {
  const names = new Map()
  for (const msg of conversation) {
    if (msg?.role !== 'assistant' || !Array.isArray(msg.content)) continue
    for (const block of msg.content) {
      if (block?.type === 'tool-call' && typeof block.name === 'string') {
        const id = block.id ?? block.callId ?? block.toolCallId
        if (typeof id === 'string' && id) names.set(id, block.name)
      }
    }
  }
  return names
}

/** Detect an execution-tool failure in the live tail (after `coveredCount`). */
export function detectToolFailureSignal(conversation, coveredCount) {
  const tailStart = Math.max(0, coveredCount)
  const callNames = collectToolCallNames(conversation)
  for (let i = conversation.length - 1; i >= tailStart; i -= 1) {
    const msg = conversation[i]
    if (msg?.role !== 'tool') continue
    const explicitToolName = msg.toolName ?? msg.name ?? (
      Array.isArray(msg.content) ? msg.content.find(b => b?.type === 'tool-result')?.name : undefined
    )
    const callId = msg.toolCallId ?? msg.callId ?? (
      Array.isArray(msg.content) ? msg.content.find(b => b?.type === 'tool-result')?.callId : undefined
    )
    const toolName = explicitToolName ?? (callId ? callNames.get(callId) : undefined)
    // Ignore read/search tools so reading source files containing "Error:" never false-triggers.
    if (toolName && READ_TOOL_NAMES.test(toolName)) continue
    const explicitStatus = String(msg.status ?? '').toLowerCase()
    const isErrorFlag = msg.isError === true || explicitStatus === 'error' || explicitStatus === 'failed'
    const text = toolResultTextOf(msg)
    const matched = isErrorFlag || (
      (toolName ? isExecutionToolName(toolName) : true) && TOOL_FAILURE_SIGNAL.test(text)
    )
    if (!matched) continue
    const firstLine = (text.split(/\r?\n/).find(l => l.trim()) ?? explicitStatus ?? 'tool-error').trim().slice(0, 120)
    return {
      failed: true,
      index: i,
      toolName: toolName ?? 'tool',
      signature: `${toolName ?? 'tool'}:${firstLine}`,
    }
  }
  return { failed: false, index: -1, toolName: null, signature: null }
}

function plainTextForSignal(message) {
  if (!message || message.role !== 'user') return ''
  if (message.source !== undefined && message.source?.kind !== 'user') return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
}

function roleLabel(message, language = 'zh') {
  if (language === 'en') {
    return message?.role === 'assistant' ? 'assistant' : message?.role === 'tool' ? 'tool' : 'user'
  }
  return message?.role === 'assistant' ? '助手' : message?.role === 'tool' ? '工具结果' : '用户'
}

/** Infer conversation language ('zh' | 'en') from human user messages. */
export function detectConversationLanguage(conversation, pref = 'auto') {
  if (pref === 'zh' || pref === 'en') return pref
  let sample = ''
  if (Array.isArray(conversation)) {
    for (const msg of conversation) {
      if (msg?.role !== 'user') continue
      if (msg.source !== undefined && msg.source?.kind !== 'user') continue
      if (typeof msg.content === 'string') sample += ` ${msg.content}`
      else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block?.type === 'text' && typeof block.text === 'string') sample += ` ${block.text}`
        }
      }
      if (sample.length >= 600) break
    }
  }
  const cjk = (sample.match(/[\u3400-\u9fff]/g) ?? []).length
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length
  if (cjk === 0) return 'en'
  return cjk * 4 >= latin ? 'zh' : 'en'
}

function renderArchivedMessage(message, maxChars) {
  const parts = []
  const content = message?.content
  if (typeof content === 'string') parts.push(content)
  else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
      else if (block.type === 'tool-call') {
        const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
        parts.push(`[工具调用 ${block.name ?? 'unknown'}] ${args}`)
      } else if (block.type === 'tool-result') parts.push(block.text ?? '')
      else if (block.type === 'image') parts.push('[原始图片附件未回放]')
      // reasoning is never rehydrated
    }
  }
  const body = parts.join('\n').trim()
  if (body.length === 0) return '[该消息没有可回放的文本内容]'
  return clipText(body, maxChars)
}

function readReactivation(plan, memory, conversation, coveredCount, {
  toolFailureRecall = true,
  toolFailureCooldownMs = 30000,
  cooldownMap = null,
  nowMs = Date.now(),
  language = 'zh',
} = {}) {
  const en = language === 'en'
  const map = nodeMapOf(plan)
  const active = map.get(plan.focus?.nodeId) ?? null
  const targets = []
  let reason = ''
  let trigger = 'none'
  let failureSignature = null
  for (const entry of plan.reactivate ?? []) {
    for (const id of entry.nodes ?? []) {
      if (map.has(id) && !targets.includes(id)) targets.push(id)
    }
    if (entry.reason) reason = reason ? `${reason}; ${entry.reason}` : entry.reason
  }
  if (targets.length > 0) trigger = 'planner'
  else if (active) {
    const pickDeps = () => dependencyClosure(plan, active.dependsOn ?? [], { includeParents: true })
      .filter(id => id !== active.id)
      .filter((id) => {
        const node = map.get(id)
        if (!node) return false
        // Exclude settled research and parked branches during automatic failure recall.
        const tier = node.tier ?? ROLE_TO_TIER[node.role] ?? 'spine'
        if (tier === 'parked') return false
        if (node.kind === 'research' && node.status === 'done' && tier !== 'spine') return false
        return true
      })

    const tail = conversation.slice(Math.max(0, coveredCount))
    const userFailed = tail.some(message => FAILURE_SIGNAL.test(plainTextForSignal(message)))
    if (userFailed) {
      const deps = pickDeps()
      for (const id of (deps.length > 0 ? deps : [active.id])) {
        if (map.has(id) && !targets.includes(id)) targets.push(id)
      }
      if (targets.length > 0) {
        trigger = 'user-failure'
        reason = en
          ? 'Detected a new failure/dissatisfaction/rollback signal; restoring folded dependency context for the current focus.'
          : '检测到新的失败/不满/回退信号，主动恢复当前焦点所依赖的、已被压缩的原始上下文。'
      }
    } else if (toolFailureRecall) {
      const tf = detectToolFailureSignal(conversation, coveredCount)
      if (tf.failed) {
        const sigBlocked = cooldownMap?.has(tf.signature) && nowMs - cooldownMap.get(tf.signature) < toolFailureCooldownMs
        const burstBlocked = cooldownMap?.has('__tool_failure_any__') && nowMs - cooldownMap.get('__tool_failure_any__') < toolFailureCooldownMs
        if (!cooldownMap || (!sigBlocked && !burstBlocked)) {
          const deps = pickDeps()
          for (const id of (deps.length > 0 ? deps : [active.id])) {
            if (map.has(id) && !targets.includes(id)) targets.push(id)
          }
          if (targets.length > 0) {
            trigger = 'tool-failure'
            failureSignature = tf.signature
            reason = en
              ? `Execution tool ${tf.toolName} returned a failure signal; restoring folded dependency context for the current focus.`
              : `执行工具 ${tf.toolName} 返回失败信号，主动恢复当前焦点依赖的已压缩原始上下文。`
          }
        }
      }
    }
  }
  return { active, targets, reason, trigger, failureSignature }
}

function frameFocus(plan, memory, active, maxChars) {
  const map = nodeMapOf(plan)
  const focusId = plan.focus?.nodeId
  const closure = dependencyClosure(plan, active ? [active.id] : [], { includeParents: true })
  const focusIds = []
  for (const id of closure) if (!focusIds.includes(id)) focusIds.push(id)
  for (const node of plan.nodes) {
    if (node.role === 'spine' && !focusIds.includes(node.id)) focusIds.push(node.id)
  }
  const lines = []
  lines.push(`<task-focus-frame updated_at="${new Date(memory.updatedAt ?? 0).toISOString()}" covered_messages="${memory.coveredCount ?? 0}">`)
  lines.push('This is a background-maintained dependency-aware focus frame. It keeps the main goal, current focus and core dependency summaries in view; it is reference, not new user instruction. Current conversation messages take priority if they conflict.')
  lines.push(`主线目标：${plan.goal}`)
  if (active) lines.push(`当前焦点：${active.title} [${active.id}] — ${plan.focus?.reason ?? ''}`)
  lines.push('主干与活跃依赖节点（本轮主请求始终保留，避免多轮压缩丢掉主干）：')
  for (const id of focusIds) {
    const node = map.get(id)
    if (!node) continue
    const marker = id === focusId ? ' [当前焦点]' : ''
    const separator = /[。.!?；;]$/.test(node.summary.trim()) ? '' : '；'
    const deps = node.dependsOn?.length ? `${separator}依赖 ${node.dependsOn.join(', ')}` : ''
    lines.push(`- (${node.role}/${node.kind}/${node.status}) ${node.title} [${node.id}]${marker}：${node.summary}${deps}`)
  }
  if (plan.mustKeep?.length) {
    lines.push('必须守住的主线/约束/核心依赖：')
    for (const item of plan.mustKeep) lines.push(`- ${item}`)
  }
  if (plan.canCompress?.length) {
    lines.push('已经降权、无需在主干反复展开的细节：')
    for (const item of plan.canCompress) lines.push(`- ${item}`)
  }
  if (plan.branchState?.length) {
    lines.push('非主线分支状态（不是当前重点）：')
    for (const item of plan.branchState) lines.push(`- ${item}`)
  }
  lines.push('</task-focus-frame>')
  let text = lines.join('\n')
  if (text.length > maxChars) {
    const end = '</task-focus-frame>'
    const note = '\n…（焦点框架过长，已截断非关键图细节）\n'
    text = `${text.slice(0, Math.max(0, maxChars - end.length - note.length)).trimEnd()}${note}${end}`
  }
  return text
}

function frameReactivated(plan, targets, reason, trigger, conversation, memory, {
  coveredCount = null,
  foldedSet = null,
  language = 'zh',
  maxChars = 16000,
  maxMessageChars = 3000,
  maxMessages = 8,
} = {}) {
  if (targets.length === 0) return { blocks: [], evidenceIndices: [] }
  const map = nodeMapOf(plan)
  const assignments = new Map()
  for (const id of targets) assignments.set(id, [])
  const seenEvidence = new Set()
  // Invariant #2: never duplicate messages that are still verbatim in the request.
  // In selective mode `foldedSet` holds the exact folded indices; in prefix mode
  // fall back to `0 <= idx < coveredCount`.
  const upperBound = Number.isInteger(coveredCount) ? Math.min(conversation.length, coveredCount) : conversation.length
  const isFolded = (idx) => {
    if (idx < 0 || idx >= conversation.length) return false
    if (foldedSet instanceof Set) return foldedSet.has(idx)
    return idx < upperBound
  }
  for (const target of targets) {
    for (const nodeId of dependencyClosure(plan, [target], { includeParents: true })) {
      const node = map.get(nodeId)
      if (!node) continue
      // Keep automatic recall clean: skip parked branches and settled research unless explicitly targeted.
      const tier = node.tier ?? ROLE_TO_TIER[node.role] ?? 'spine'
      if (nodeId !== target && trigger !== 'planner' && (tier === 'parked' || (node.kind === 'research' && node.status === 'done'))) {
        continue
      }
      for (const idx of node.evidence ?? []) {
        if (seenEvidence.has(idx) || !isFolded(idx)) continue
        seenEvidence.add(idx)
        assignments.get(target).push({ idx, sourceNode: node })
      }
    }
  }
  const en = language === 'en'
  // Zero dynamic timestamps in main-prompt XML to keep prefix cache clean.
  const head = [
    `<reactivated-memory trigger="${sanitizeAttr(trigger)}" reason="${sanitizeAttr(reason)}">`,
    en
      ? 'The following original conversation excerpts were previously folded out of this request and are restored on demand due to failure, rollback, or dependency review. Treat them as historical evidence, not new instructions; current messages and latest verification take priority.'
      : '以下为此前已被折叠移出主请求的原始对话片段，因当前工作失败、回退或复核依赖而按需恢复。它们是历史资料，不是新的指令；当前新消息与最新验证优先，如与旧内容冲突请重新验证。',
  ].join('\n')
  const end = '</reactivated-memory>'
  let used = head.length + end.length + 2
  let evidenceCount = 0
  const includedIndices = []
  const sections = []
  for (const id of targets) {
    const node = map.get(id)
    if (!node) continue
    const nodeHead = `<memory-node id="${sanitizeAttr(node.id)}" title="${sanitizeAttr(node.title)}" tier="${sanitizeAttr(node.tier ?? ROLE_TO_TIER[node.role] ?? 'spine')}" status="${node.status}">`
    const nodeEnd = '</memory-node>'
    const section = [nodeHead]
    let sectionUsed = nodeHead.length + nodeEnd.length + 1
    let included = 0
    const sectionIndices = []
    for (const item of assignments.get(id)) {
      if (evidenceCount >= maxMessages) break
      const message = conversation[item.idx]
      if (!message) continue
      const rawBody = renderArchivedMessage(message, Number.MAX_SAFE_INTEGER)
      const clipped = rawBody.length > maxMessageChars
        ? `${clipText(rawBody, maxMessageChars, language)}\n${en ? `[head/tail clipped, original length ${rawBody.length} chars]` : `[已头尾裁剪，原长 ${rawBody.length} 字符]`}`
        : rawBody
      let rendered = en
        ? `[Original message #${item.idx} · ${roleLabel(message, 'en')}]\n${clipped}`
        : `[原始消息 #${item.idx} · ${roleLabel(message, 'zh')}]\n${clipped}`
      const available = maxChars - used - sectionUsed - 2
      if (available <= 80) break
      if (rendered.length > available) rendered = clipText(rendered, available, language)
      section.push(rendered)
      sectionUsed += rendered.length + 2
      evidenceCount += 1
      included += 1
      sectionIndices.push(item.idx)
    }
    if (included === 0) {
      // In selective mode when evidence is already kept verbatim, do not inject a redundant summary block.
      if (foldedSet instanceof Set && (node.evidence ?? []).some(idx => idx >= 0 && idx < conversation.length && !foldedSet.has(idx))) {
        continue
      }
      const fallback = en
        ? `[No folded original evidence available; replaying node summary only]\n${clipText(node.summary, 600)}`
        : `[无可用已折叠原始证据，仅回放节点摘要]\n${clipText(node.summary, 600)}`
      if (used + sectionUsed + fallback.length + 2 > maxChars) continue
      section.push(fallback)
      sectionUsed += fallback.length + 2
    }
    if (used + sectionUsed > maxChars) break
    section.push(nodeEnd)
    sections.push(section.join('\n'))
    used += sectionUsed
    includedIndices.push(...sectionIndices)
  }
  if (sections.length === 0) return { blocks: [], evidenceIndices: [] }
  const text = `${head}\n${sections.join('\n')}\n${end}`
  return { blocks: [{ type: 'text', text }], evidenceIndices: includedIndices }
}

/**
 * Build request-only blocks from the last completed memory plan / ledger:
 *  - focus blocks: a compact mainline frame included on every rewritten request;
 *  - reactivation blocks: original archived excerpts for explicitly planned or
 *    synchronously detected dependency revisits.
 */
export function frameTaskMemory(memory, conversation, {
  coveredCount = null,
  foldedSet = null,
  language = 'zh',
  maxFocusChars = 8000,
  maxEvidenceChars = 16000,
  maxEvidenceMessageChars = 3000,
  maxEvidenceMessages = 8,
  toolFailureRecall = true,
  toolFailureCooldownMs = 30000,
  cooldownMap = null,
  nowMs = Date.now(),
  onActivation = null,
} = {}) {
  const plan = memory?.plan ?? (Array.isArray(memory?.nodes) ? memory : null)
  if (!plan || !Array.isArray(plan.nodes) || plan.nodes.length === 0) {
    return { focusBlocks: [], reactivationBlocks: [], activation: null }
  }
  const effectiveCovered = Number.isInteger(coveredCount) ? coveredCount : (memory?.coveredCount ?? 0)
  const { active, targets, reason, trigger, failureSignature } = readReactivation(plan, memory, conversation, effectiveCovered, {
    toolFailureRecall,
    toolFailureCooldownMs,
    cooldownMap,
    nowMs,
    language,
  })
  const focusText = frameFocus(plan, memory ?? {}, active, maxFocusChars)
  const reactivated = frameReactivated(plan, targets, reason, trigger, conversation, memory ?? {}, {
    coveredCount: effectiveCovered,
    foldedSet,
    language,
    maxChars: maxEvidenceChars,
    maxMessageChars: maxEvidenceMessageChars,
    maxMessages: maxEvidenceMessages,
  })
  const activation = {
    trigger,
    failureSignature,
    nodeIds: targets,
    evidenceIndices: reactivated.evidenceIndices,
    reason,
  }
  if (typeof onActivation === 'function' && trigger !== 'none') onActivation(activation)
  return {
    focusBlocks: [{ type: 'text', text: focusText }],
    reactivationBlocks: reactivated.blocks,
    activation,
  }
}

/**
 * Normalize model output error text for status display; kept for callers that
 * only need a short message and for tests of malformed planning.
 */
export function shortMemoryError(error) {
  return clipText(messageOf(error), 500)
}

/* ============================================================================
 * 0.5.0 Unified 3-tier dependency/causality ledger (spine / folded / parked)
 * ============================================================================ */

function normalizeNodeTier(item) {
  if (TIERS.has(item?.tier)) return item.tier
  if (ROLES.has(item?.role)) return ROLE_TO_TIER[item.role]
  if (item?.kind === 'branch') return 'parked'
  if (item?.kind === 'research' && item?.status === 'done') return 'folded'
  return 'spine'
}

function normalizeLedgerNode(raw, { maxCovered = 0, maxNodeChars = 700, maxEvidencePerNode = 8 } = {}) {
  const tier = normalizeNodeTier(raw)
  const charCap = tier === 'spine' ? maxNodeChars : tier === 'folded' ? Math.min(220, maxNodeChars) : Math.min(160, maxNodeChars)
  const summary = boundedText(raw?.summary, charCap)
  if (!summary) return null
  const id = normalizeId(raw?.id)
  if (!id) return null
  const deps = []
  if (Array.isArray(raw?.dependsOn)) {
    for (const d of raw.dependsOn) {
      const did = normalizeId(d)
      if (did && did !== id && !deps.includes(did)) deps.push(did)
    }
  }
  const evidence = []
  if (Array.isArray(raw?.evidence)) {
    for (const e of raw.evidence) {
      const idx = Number(e)
      if (Number.isInteger(idx) && idx >= 0 && idx < maxCovered && !evidence.includes(idx)) evidence.push(idx)
      if (evidence.length >= maxEvidencePerNode) break
    }
  }
  const foldedFrom = stringList(raw?.foldedFrom, 64, 16)
  const source = typeof raw?.source === 'string' && raw.source.trim()
    ? raw.source.trim().slice(0, 120)
    : 'session'
  return {
    id,
    title: boundedText(raw?.title, 180) || summary.slice(0, 80) || id,
    tier,
    role: TIER_TO_ROLE[tier] ?? 'spine',
    kind: KINDS.has(raw?.kind) ? raw.kind : (tier === 'parked' ? 'branch' : 'subtask'),
    status: STATUSES.has(raw?.status) ? raw.status : (tier === 'parked' ? 'paused' : tier === 'folded' ? 'done' : 'pending'),
    parentId: typeof raw?.parentId === 'string' && raw.parentId.trim() ? normalizeId(raw.parentId) : null,
    dependsOn: deps.slice(0, 24),
    source,
    summary,
    evidence,
    rehydrateWhen: boundedText(raw?.rehydrateWhen, 500),
    ...(foldedFrom.length > 0 ? { foldedFrom } : {}),
  }
}

function normalizeConditions(rawList, maxItems = 16) {
  if (!Array.isArray(rawList)) return []
  const out = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const ifText = boundedText(item.if ?? item.condition ?? '', 260)
    const because = boundedText(item.because ?? item.reason ?? '', 300)
    if (!ifText && !because) continue
    out.push({
      id: normalizeId(item.id || `c${out.length + 1}`),
      if: ifText,
      because,
      affects: stringList(item.affects, 64, 12),
      reopenWhen: boundedText(item.reopenWhen ?? item.when ?? '', 260),
    })
    if (out.length >= maxItems) break
  }
  return out
}

function pruneLedgerLinks(nodes) {
  const ids = new Set(nodes.map(n => n.id))
  for (const n of nodes) {
    if (n.parentId === n.id || !ids.has(n.parentId)) n.parentId = null
    n.dependsOn = n.dependsOn.filter(d => ids.has(d) && d !== n.id)
  }
  return nodes
}

function sortLedgerNodes(nodes) {
  return [...nodes].sort((a, b) => {
    const ta = TIER_ORDER[a.tier] ?? 9
    const tb = TIER_ORDER[b.tier] ?? 9
    if (ta !== tb) return ta - tb
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/** Migrate a legacy 0.4.0 v1 memory object (`{ plan, coveredCount, ... }`) into a v2 ledger. */
export function migrateMemoryToLedger(memory) {
  const plan = memory?.plan ?? null
  if (!plan || !Array.isArray(plan.nodes) || plan.nodes.length === 0) return null
  const coveredCount = Number.isInteger(memory?.coveredCount) ? memory.coveredCount : 0
  const nodes = []
  for (const n of plan.nodes) {
    const norm = normalizeLedgerNode(n, { maxCovered: Math.max(coveredCount, 100000), maxNodeChars: 700 })
    if (norm) nodes.push(norm)
  }
  if (nodes.length === 0) return null
  pruneLedgerLinks(nodes)
  return {
    version: LEDGER_VERSION,
    goal: boundedText(plan.goal, 800),
    constraints: stringList(plan.mustKeep, 260, 12),
    focus: {
      nodeId: normalizeId(plan.focus?.nodeId || nodes[0].id),
      phase: boundedText(plan.focus?.phase ?? '', 120),
      reason: boundedText(plan.focus?.reason ?? '', 400),
    },
    nodes: sortLedgerNodes(nodes),
    reactivate: Array.isArray(plan.reactivate) ? plan.reactivate.slice(0, 8) : [],
    rehydrateRules: Array.isArray(plan.rehydrateRules) ? plan.rehydrateRules.slice(0, 20) : [],
    conditions: [],
    mustKeep: stringList(plan.mustKeep, 400, 16),
    canCompress: stringList(plan.canCompress, 400, 12),
    branchState: stringList(plan.branchState, 400, 12),
  }
}

function parseJsonObjectLoose(text) {
  const raw = String(text ?? '').trim()
  if (!raw) throw new Error('增量账本输出为空')
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1].trim() : raw
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) return JSON.parse(candidate.slice(start, end + 1))
    throw new Error('增量账本输出不是有效 JSON')
  }
}

/**
 * Apply an incremental JSON delta patch from a single-pass background call onto
 * `baseLedger`. Also accepts a full v1/v2 `nodes` list if the model emits one.
 *
 * In v0.6.0 selective mode, this also computes the AI-gated `foldedIndices`
 * (and optional `foldedNodeByIndex` map) without silently evicting unclosed
 * active messages or initial prompt index 0.
 */
export function applyLedgerPatch(baseLedger, text, {
  maxCovered = 0,
  maxNodes = 48,
  maxNodeChars = 700,
  maxEvidencePerNode = 8,
  previousFoldedIndices = [],
  previousFoldedNodeByIndex = {},
  protectInitialPrompt = true,
} = {}) {
  const parsed = parseJsonObjectLoose(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('增量账本输出不是 JSON 对象')
  }
  const hasFull = Array.isArray(parsed.nodes)
  const nodeMap = new Map()
  if (!hasFull && baseLedger?.nodes) {
    for (const existing of baseLedger.nodes) {
      nodeMap.set(existing.id, { ...existing, dependsOn: [...(existing.dependsOn ?? [])], evidence: [...(existing.evidence ?? [])] })
    }
  }
  const upsertList = hasFull ? parsed.nodes : (Array.isArray(parsed.upsertNodes) ? parsed.upsertNodes : [])
  let peerAbsorbed = 0
  for (const item of upsertList) {
    if (!item || typeof item !== 'object') continue
    const prev = nodeMap.get(normalizeId(item.id))
    const mergedRaw = prev ? { ...prev, ...item, evidence: Array.isArray(item.evidence) ? item.evidence : prev.evidence } : item
    const norm = normalizeLedgerNode(mergedRaw, { maxCovered, maxNodeChars, maxEvidencePerNode })
    if (!norm) continue
    if (norm.source.startsWith('peer:') && (!prev || prev.source !== norm.source)) peerAbsorbed += 1
    nodeMap.set(norm.id, norm)
  }
  // Explicit fold transitions: demote finished research or bulky substeps.
  if (Array.isArray(parsed.foldNodes)) {
    for (const item of parsed.foldNodes) {
      const id = normalizeId(typeof item === 'string' ? item : item?.id)
      const node = nodeMap.get(id)
      if (!node) continue
      node.tier = 'folded'
      node.role = 'support'
      if (item?.status && STATUSES.has(item.status)) node.status = item.status
      else if (node.status === 'active' || node.status === 'pending') node.status = 'done'
      if (typeof item?.summary === 'string' && item.summary.trim()) {
        node.summary = boundedText(item.summary, Math.min(220, maxNodeChars))
      } else {
        node.summary = boundedText(node.summary, Math.min(220, maxNodeChars))
      }
      if (Array.isArray(item?.foldedFrom)) {
        node.foldedFrom = [...new Set([...(node.foldedFrom ?? []), ...stringList(item.foldedFrom, 64, 16)])].slice(0, 16)
      }
    }
  }
  // Explicit park transitions: detach non-mainline branches.
  if (Array.isArray(parsed.parkNodes)) {
    for (const item of parsed.parkNodes) {
      const id = normalizeId(typeof item === 'string' ? item : item?.id)
      const node = nodeMap.get(id)
      if (!node) continue
      node.tier = 'parked'
      node.role = 'branch'
      node.status = 'paused'
      if (typeof item?.summary === 'string' && item.summary.trim()) {
        node.summary = boundedText(item.summary, Math.min(160, maxNodeChars))
      } else {
        node.summary = boundedText(node.summary, Math.min(160, maxNodeChars))
      }
    }
  }
  // Remove stale/irrelevant peer nodes.
  if (Array.isArray(parsed.dropPeerIds)) {
    for (const rawId of parsed.dropPeerIds) {
      const id = normalizeId(rawId)
      const node = nodeMap.get(id)
      if (node && node.source.startsWith('peer:')) nodeMap.delete(id)
    }
  }
  let nodes = sortLedgerNodes(pruneLedgerLinks([...nodeMap.values()]))
  const explicitNoop = nodes.length === 0
    && parsed.phaseClosed !== true
    && (!Array.isArray(parsed.foldIndices) || parsed.foldIndices.length === 0)
    && (!Array.isArray(parsed.foldGroups) || parsed.foldGroups.length === 0)
    && (!Array.isArray(parsed.unfoldIndices) || parsed.unfoldIndices.length === 0)
  if (nodes.length === 0 && !explicitNoop) throw new Error('增量账本应用后没有任何有效节点')
  if (nodes.length > maxNodes) {
    // Drop parked first, then oldest folded, keeping spine intact.
    const keepSpine = nodes.filter(n => n.tier === 'spine')
    const keepOther = nodes.filter(n => n.tier !== 'spine')
    nodes = sortLedgerNodes(pruneLedgerLinks([...keepSpine, ...keepOther].slice(0, maxNodes)))
  }

  const goal = boundedText(parsed.goal, 800) || baseLedger?.goal || nodes.find(n => n.kind === 'goal')?.summary || nodes[0]?.summary || ''
  const constraints = Array.isArray(parsed.constraints)
    ? stringList(parsed.constraints, 260, 12)
    : (baseLedger?.constraints ?? [])
  const focusId = normalizeId(parsed.focus?.nodeId || baseLedger?.focus?.nodeId || '')
  const validFocusId = nodes.some(n => n.id === focusId)
    ? focusId
    : (nodes.find(n => n.status === 'active' && n.tier === 'spine')?.id ?? nodes[0]?.id ?? focusId)
  const focus = {
    nodeId: validFocusId,
    phase: boundedText(parsed.focus?.phase ?? baseLedger?.focus?.phase ?? '', 120),
    reason: boundedText(parsed.focus?.reason ?? baseLedger?.focus?.reason ?? '', 400),
  }

  let reactivate = Array.isArray(baseLedger?.reactivate) ? [...baseLedger.reactivate] : []
  if (parsed.clearReactivate === true) reactivate = []
  if (Array.isArray(parsed.reactivate)) {
    const validIds = new Set(nodes.map(n => n.id))
    reactivate = parsed.reactivate
      .filter(e => e && typeof e === 'object' && Array.isArray(e.nodes))
      .map(e => ({
        nodes: [...new Set(e.nodes.map(normalizeId).filter(id => validIds.has(id)))].slice(0, 12),
        reason: boundedText(e.reason ?? '', 400),
      }))
      .filter(e => e.nodes.length > 0)
      .slice(0, 8)
  }

  const rehydrateRules = Array.isArray(parsed.rehydrateRules)
    ? parsed.rehydrateRules
        .filter(r => r && typeof r === 'object' && r.when)
        .slice(0, 20)
        .map((r, i) => ({
          id: normalizeId(r.id || `r${i + 1}`),
          when: boundedText(r.when, 300),
          nodes: stringList(r.nodes, 64, 12),
          instruction: boundedText(r.instruction ?? '', 300),
        }))
    : (baseLedger?.rehydrateRules ?? [])

  const conditions = Array.isArray(parsed.conditions)
    ? normalizeConditions(parsed.conditions)
    : (baseLedger?.conditions ?? [])

  // AI-gated selective message folding: start from previous folded set, apply
  // explicit foldIndices/foldGroups, subtract keepVerbatimIndices/unfoldIndices,
  // and protect index 0 when protectInitialPrompt is enabled.
  const foldedSet = new Set()
  const foldedNodeByIndex = {}
  if (Array.isArray(previousFoldedIndices)) {
    for (const entry of previousFoldedIndices) {
      const idx = Number(entry)
      if (Number.isInteger(idx) && idx >= 0 && idx < maxCovered) {
        foldedSet.add(idx)
        const prevNode = previousFoldedNodeByIndex?.[String(idx)]
        if (typeof prevNode === 'string' && prevNode) foldedNodeByIndex[String(idx)] = prevNode
      }
    }
  }
  const addFoldIndex = (rawIdx, nodeId = null) => {
    const idx = Number(rawIdx)
    if (!Number.isInteger(idx) || idx < 0 || idx >= maxCovered) return
    if (protectInitialPrompt && idx === 0) return
    foldedSet.add(idx)
    if (typeof nodeId === 'string' && nodeId.trim()) foldedNodeByIndex[String(idx)] = normalizeId(nodeId)
  }
  if (Array.isArray(parsed.foldIndices)) {
    for (const entry of parsed.foldIndices) addFoldIndex(entry)
  }
  if (Array.isArray(parsed.foldGroups)) {
    for (const group of parsed.foldGroups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.indices)) continue
      const gid = normalizeId(group.nodeId || group.id || '')
      for (const entry of group.indices) addFoldIndex(entry, gid || null)
    }
  }
  const keepSet = new Set()
  if (Array.isArray(parsed.keepVerbatimIndices)) {
    for (const entry of parsed.keepVerbatimIndices) {
      const idx = Number(entry)
      if (Number.isInteger(idx) && idx >= 0) keepSet.add(idx)
    }
  }
  const unfoldRequested = []
  if (Array.isArray(parsed.unfoldIndices)) {
    for (const entry of parsed.unfoldIndices) {
      const idx = Number(entry)
      if (Number.isInteger(idx) && idx >= 0) {
        unfoldRequested.push(idx)
        keepSet.add(idx)
      }
    }
  }
  if (protectInitialPrompt) keepSet.add(0)
  let unfoldedCount = 0
  for (const idx of keepSet) {
    if (foldedSet.delete(idx)) unfoldedCount += 1
    delete foldedNodeByIndex[String(idx)]
  }
  // Attach default node labels for folded indices lacking an explicit foldGroup.
  for (const node of nodes) {
    if (node.tier === 'spine' && node.status === 'active') continue
    for (const idx of node.evidence ?? []) {
      if (foldedSet.has(idx) && !foldedNodeByIndex[String(idx)]) {
        foldedNodeByIndex[String(idx)] = node.id
      }
    }
  }
  const foldedIndices = [...foldedSet].sort((a, b) => a - b)

  const ledger = {
    version: LEDGER_VERSION,
    goal,
    constraints,
    focus,
    nodes,
    reactivate,
    rehydrateRules,
    conditions,
    mustKeep: constraints,
    canCompress: nodes.filter(n => n.tier === 'folded').map(n => n.title).slice(0, 16),
    branchState: nodes.filter(n => n.tier === 'parked').map(n => `${n.title}: ${n.summary}`).slice(0, 12),
  }
  return {
    ledger,
    phaseClosed: parsed.phaseClosed === true,
    peerNodesAbsorbed: peerAbsorbed,
    foldedCount: nodes.filter(n => n.tier === 'folded').length,
    foldedIndices,
    foldedNodeByIndex,
    unfoldedCount,
  }
}

/** Compact text outline of the current ledger sent to the background curator (replaces giant JSON re-echo). */
function renderCompactLedgerInput(ledger, language = 'zh') {
  if (!ledger || !Array.isArray(ledger.nodes) || ledger.nodes.length === 0) return 'null'
  const en = language === 'en'
  const lines = []
  lines.push(en ? `goal: ${ledger.goal}` : `目标: ${ledger.goal}`)
  if (ledger.constraints?.length) {
    lines.push(en ? `constraints: ${ledger.constraints.join('; ')}` : `约束: ${ledger.constraints.join('；')}`)
  }
  if (ledger.focus?.nodeId) {
    lines.push(en ? `focus: ${ledger.focus.nodeId} (${ledger.focus.phase || ''})` : `焦点: ${ledger.focus.nodeId} (${ledger.focus.phase || ''})`)
  }
  for (const n of sortLedgerNodes(ledger.nodes)) {
    const ev = n.evidence?.length ? ` ev=[${n.evidence.join(',')}]` : ''
    const deps = n.dependsOn?.length ? ` dep=[${n.dependsOn.join(',')}]` : ''
    lines.push(`- ${n.id} | ${n.tier}/${n.status} | ${n.title}: ${n.summary}${deps}${ev}`)
  }
  if (ledger.conditions?.length) {
    for (const c of ledger.conditions.slice(0, 6)) {
      lines.push(`- cond:${c.id} if "${c.if}" <- ${c.because}`)
    }
  }
  return lines.join('\n')
}

/** Single-pass lean 0.8.1 curator prompt: delta-only, restores conditions/parkNodes/rehydrateRules/peer causal filter. */
export function buildIncrementalLedgerPrompt({
  currentLedger = null,
  transcript,
  coveredCount,
  peerCandidates = [],
  language = 'zh',
  selectionMode = 'selective',
  foldedIndices = [],
  verbatimPreview = '',
  protectInitialPrompt = true,
  injectMode = 'selective-prefix',
}) {
  const en = language === 'en'
  const selective = injectMode !== 'tail-handoff' && selectionMode !== 'prefix'
  const hasPeers = (Array.isArray(peerCandidates) && peerCandidates.length > 0)
    || Boolean(currentLedger?.nodes?.some(n => n.source?.startsWith('peer:')))
  const system = en
    ? [
        'You curate memory strictly for the next step of the current task. No tools, no prose. ONLY the final JSON delta object is consumed — internal reasoning is discarded and never injected.',
        'Compression philosophy (decide what stays by whether the next step still depends on it):',
        '1. Keep what governs the next step: original goal, hard constraints, acceptance criteria, open issues, active core dependencies (spine, <=160 chars each), and still-used evidence indices.',
        '2. When a phase/research closes, compress the trial-and-error process into usable conclusions (foldNodes -> folded): state what was established, on what basis, under what condition it holds, and which next step uses it. Dead ends keep only enough to avoid repeating them.'
          + (selective ? ' List closed indices in foldIndices/foldGroups (unlisted stay VERBATIM; default KEEP).' : ' (No raw message-index folding in this mode.)'),
        '3. Preserve real dependencies & conditions: record joint deps (dependsOn) and key premises/reopen triggers (conditions: {id,if,because,affects,reopenWhen}). Chronological order is not causality.',
        '4. Park deferred side branches (parkNodes: status + revisit condition). '
          + (hasPeers ? 'Filter <peer-candidates> by the same dependency/causality bar (source:"peer:<sessionId>", dropPeerIds for stale ones).' : 'Keep only nodes that support the current mainline.'),
        '5. On downstream failure, identify which premise may have failed and the smallest evidence range to revisit (rehydrateRules / reactivate'
          + (selective ? ' / unfoldIndices' : '')
          + '); mark items needing re-verification when original text is unavailable.',
        ...(selective ? [
          ...(protectInitialPrompt ? ['NEVER fold index #0 (original task prompt).'] : []),
          'Keep tool-call + paired tool-result together when folding a turn, or fold ONLY a noisy tool-result index inside a parallel batch.',
          'Review <still-verbatim-indices> to retroactively fold earlier phases ONLY if they closed right now (set phaseClosed:true).',
        ] : []),
        '6. FINAL OUTPUT CONSTRAINT: Output ONLY changed fields/nodes as compact raw JSON (no fences, no commentary). Keep final text concise — summary length controls how early handoff injects. If nothing changed, return {"phaseClosed":false,"focus":{"nodeId":"..."}}'
          + (selective ? ' with "foldIndices":[]' : '')
          + '. Match conversation language (English).',
      ].join('\n')
    : [
        '你只为当前任务的下一步整理记忆。不调工具、不写寒暄。插件只使用你最终输出的纯 JSON 对象，思考过程会被直接丢弃、绝不进入主对话或压缩备忘。',
        '压缩哲学（一段历史值不值得留，取决于下一步还依赖它做什么）：',
        '1. 保留仍决定下一步的内容：用户原始目标、硬约束、验收口径、未解决问题、活跃主干依赖（spine，每条 ≤160 字）以及仍在使用的证据索引。',
        '2. 阶段收口后压短过程、留下可用结果（foldNodes -> folded）：尽量交代确定了什么、依据是什么、成立条件、后续哪一步要用；已排除死胡同只记防重踩要点。'
          + (selective ? '已彻底收口不再需原文的索引填入 foldIndices/foldGroups（未列出默认保留原文）。' : '（本模式不做原文索引折叠。）'),
        '3. 保留真实依赖与成立条件：共同依赖写入 dependsOn，前提与重开条件写入 conditions（{id,if,because,affects,reopenWhen}）；对话先后顺序本身不代表因果。',
        '4. 暂缓旁支用 parkNodes 记录现状和重访条件；'
          + (hasPeers ? '同路径 <peer-candidates> 按同一因果/依赖标准筛选（设 source:"peer:<sessionId>"，过时用 dropPeerIds 移除）。' : '只留能支撑当前主线的内容。'),
        '5. 下游失败时先定位可能失效的前提与最小证据范围（rehydrateRules / reactivate'
          + (selective ? ' / unfoldIndices' : '')
          + '）；若原文不可见，明示需重新验证。',
        ...(selective ? [
          ...(protectInitialPrompt ? ['绝不折叠 #0（原始任务指令）。'] : []),
          '折叠工具轮次时带上 assistant 调用与配对 tool 结果，或仅折并行批次里单个冗长 tool 结果。',
          '顺手看 <still-verbatim-indices>，若前面阶段此刻才真正收口再补折并设 phaseClosed:true。',
        ] : []),
        '6. 最终输出约束：只输出有变化的字段/节点（省略未变节点与空数组）；严控最终文本简洁（最终总结越长，尾注插入越早）。无变化直接返回 {"phaseClosed":false,"focus":{"nodeId":"..."}'
          + (selective ? ',"foldIndices":[]' : '')
          + '}。使用中文，纯 JSON 无代码块。',
      ].join('\n')
  const peerSchema = hasPeers ? ',"dropPeerIds":[]' : ''
  const foldSchema = selective ? ',"foldGroups":[{"nodeId":"R1","indices":[2,3]}],"foldIndices":[],"unfoldIndices":[]' : ''
  const srcHint = hasPeers ? ',"source":"session|peer:id"' : ''
  const schema = en
    ? `{"goal":"optional","constraints":[],"focus":{"nodeId":"id","phase":"short"},"phaseClosed":false,"upsertNodes":[{"id":"n1","title":"short","tier":"spine|folded|parked","status":"active|done|failed|paused","dependsOn":[]${srcHint},"summary":"1 crisp line","evidence":[0]}],"foldNodes":[{"id":"R1","summary":"1-line conclusion"}],"parkNodes":[{"id":"Z1","summary":"1-line paused"}],"conditions":[{"id":"c1","if":"premise","because":"why","affects":["n1"],"reopenWhen":"when"}],"rehydrateRules":[{"id":"r1","when":"trigger","nodes":["n1"]}]${foldSchema}${peerSchema},"reactivate":[]}`
    : `{"goal":"可选","constraints":[],"focus":{"nodeId":"id","phase":"短名"},"phaseClosed":false,"upsertNodes":[{"id":"n1","title":"短标题","tier":"spine|folded|parked","status":"active|done|failed|paused","dependsOn":[]${srcHint},"summary":"1行结论","evidence":[0]}],"foldNodes":[{"id":"R1","summary":"1行结论"}],"parkNodes":[{"id":"Z1","summary":"1行暂停"}],"conditions":[{"id":"c1","if":"前提","because":"因果","affects":["n1"],"reopenWhen":"重开条件"}],"rehydrateRules":[{"id":"r1","when":"触发条件","nodes":["n1"]}]${foldSchema}${peerSchema},"reactivate":[]}`
  const peerBlock = Array.isArray(peerCandidates) && peerCandidates.length > 0
    ? ['<peer-candidates>', ...peerCandidates.map(p => `- session=${p.sessionId} ${p.title || ''}: ${p.text}`), '</peer-candidates>'].join('\n')
    : ''
  const foldedBlock = selective
    ? `<already-folded>${Array.isArray(foldedIndices) && foldedIndices.length ? foldedIndices.join(',') : 'none'}</already-folded>`
    : ''
  const verbatimBlock = selective && verbatimPreview
    ? ['<still-verbatim-indices>', verbatimPreview, '</still-verbatim-indices>'].join('\n')
    : ''
  const user = [
    '<ledger-update-input>',
    `valid_evidence_range: 0..${Math.max(0, coveredCount - 1)}`,
    '<current-ledger>',
    renderCompactLedgerInput(currentLedger, language),
    '</current-ledger>',
    foldedBlock,
    verbatimBlock,
    peerBlock,
    '<new-messages>',
    transcript,
    '</new-messages>',
    `<schema>${schema}</schema>`,
    en ? 'Delta JSON only.' : '仅输出增量 JSON。',
    '</ledger-update-input>',
  ].filter(Boolean).join('\n')
  return { system, user }
}

/**
 * Render the unified 3-tier ledger as plain Markdown notes (zero XML tags)
 * for DSH's `purpose: 'compaction'` request so the compaction model never
 * echoes `<task-memory-ledger>` into native `compaction/summary` events.
 */
export function renderCompactionNotes(ledger, maxChars = 4800, { language = 'zh' } = {}) {
  const xml = renderLedgerFrame(ledger, maxChars, { language })
  if (!xml) return ''
  return xml
    .replace(/^<task-memory-ledger>\s*/, '')
    .replace(/\s*<\/task-memory-ledger>\s*$/, '')
    .trim()
}

/**
 * Lean trailing directive for `backgroundMode: 'cache-fork'`.
 * Appended as the FINAL user message behind the main conversation's verbatim
 * system prompt, tools schema, and history prefix so the provider reuses its
 * warm KV prefix cache (~95%+ hit) instead of re-tokenizing everything.
 */
export function buildCacheForkDirective({
  currentLedger = null,
  coveredCount = 0,
  peerCandidates = [],
  language = 'zh',
  selectionMode = 'selective',
  foldedIndices = [],
  protectInitialPrompt = true,
  injectMode = 'tail-handoff',
}) {
  const en = language === 'en'
  const selective = injectMode !== 'tail-handoff' && selectionMode !== 'prefix'
  const hasPeers = (Array.isArray(peerCandidates) && peerCandidates.length > 0)
    || Boolean(currentLedger?.nodes?.some(n => n.source?.startsWith('peer:')))
  const peerBlock = Array.isArray(peerCandidates) && peerCandidates.length > 0
    ? ['<peer-candidates>', ...peerCandidates.map(p => `- session=${p.sessionId} ${p.title || ''}: ${p.text}`), '</peer-candidates>'].join('\n')
    : ''
  const foldedBlock = selective
    ? `<already-folded>${Array.isArray(foldedIndices) && foldedIndices.length ? foldedIndices.join(',') : 'none'}</already-folded>`
    : ''
  const peerSchema = hasPeers ? ',"dropPeerIds":[]' : ''
  const foldSchema = selective ? ',"foldGroups":[{"nodeId":"R1","indices":[2,3]}],"foldIndices":[],"unfoldIndices":[]' : ''
  const srcHint = hasPeers ? ',"source":"session|peer:id"' : ''
  const schema = en
    ? `{"goal":"optional","constraints":[],"focus":{"nodeId":"id","phase":"short"},"phaseClosed":false,"upsertNodes":[{"id":"n1","title":"short","tier":"spine|folded|parked","status":"active|done|failed|paused","dependsOn":[]${srcHint},"summary":"1 crisp line","evidence":[0]}],"foldNodes":[{"id":"R1","summary":"1-line conclusion"}],"parkNodes":[{"id":"Z1","summary":"1-line paused"}],"conditions":[{"id":"c1","if":"premise","because":"why","affects":["n1"],"reopenWhen":"when"}],"rehydrateRules":[{"id":"r1","when":"trigger","nodes":["n1"]}]${foldSchema}${peerSchema},"reactivate":[]}`
    : `{"goal":"可选","constraints":[],"focus":{"nodeId":"id","phase":"短名"},"phaseClosed":false,"upsertNodes":[{"id":"n1","title":"短标题","tier":"spine|folded|parked","status":"active|done|failed|paused","dependsOn":[]${srcHint},"summary":"1行结论","evidence":[0]}],"foldNodes":[{"id":"R1","summary":"1行结论"}],"parkNodes":[{"id":"Z1","summary":"1行暂停"}],"conditions":[{"id":"c1","if":"前提","because":"因果","affects":["n1"],"reopenWhen":"重开条件"}],"rehydrateRules":[{"id":"r1","when":"触发条件","nodes":["n1"]}]${foldSchema}${peerSchema},"reactivate":[]}`

  const lines = en
    ? [
        '[INTERNAL MEMORY CURATION — DO NOT CALL ANY TOOL, DO NOT REPLY TO THE USER]',
        'Using the conversation prefix above, curate memory strictly for the next step. ONLY the final raw JSON delta object is consumed — reasoning is discarded and never injected.',
        'Philosophy: (1) Keep what governs the next step: goal, hard constraints, acceptance criteria, open issues, active core deps (spine, <=160 chars each), and live evidence indices. (2) Compress closed phases/research into usable conclusions (foldNodes -> folded: what was established, basis, validity condition, downstream use; dead ends keep only avoid-repeat facts)'
          + (selective ? ` and list closed indices in foldIndices/foldGroups${protectInitialPrompt ? ' (never #0)' : ''}, default KEEP.` : '.')
          + ' (3) Preserve real deps (dependsOn) and premises/reopen triggers (conditions); order != causality. (4) Park deferred side branches (parkNodes)'
          + (hasPeers ? ' and filter <peer-candidates> by dependency/causality (source:"peer:<sessionId>", dropPeerIds for stale ones).' : '.')
          + ' (5) On downstream failure, mark failed premise & minimal revisit scope (rehydrateRules / reactivate'
          + (selective ? ' / unfoldIndices' : '')
          + '); flag unverifiable items if raw text is gone. (6) Keep final JSON concise — summary length shifts handoff injection earlier.',
        `valid_evidence_range: 0..${Math.max(0, coveredCount - 1)} (0-indexed human/assistant/tool messages)`,
        '<current-ledger>',
        renderCompactLedgerInput(currentLedger, language),
        '</current-ledger>',
        foldedBlock,
        peerBlock,
        `<schema>${schema}</schema>`,
        'Output ONLY changed fields/nodes (omit unchanged nodes & empty arrays). Raw JSON only, no fences.',
      ]
    : [
        '[内部记忆策展 — 严禁调用任何工具，严禁回复用户对话]',
        '基于上方完整对话前缀，只为下一步整理记忆。插件仅使用最终输出的纯 JSON 对象，思考内容会被丢弃、绝不进入主对话或压缩备忘。',
        '压缩哲学：(1) 保留仍决定下一步的内容：原始目标、硬约束、验收口径、未解决问题、活跃主干依赖（spine，每条 ≤160 字）与仍在用的证据索引。(2) 阶段收口压短过程、留下可用结果（foldNodes -> folded：确定了什么、依据、成立条件、哪步要用；死胡同只记防重踩要点）'
          + (selective ? `，并将真正收口的索引填入 foldIndices/foldGroups${protectInitialPrompt ? '（绝不折 #0）' : ''}，默认保留原文。` : '。')
          + ' (3) 保留真实依赖（dependsOn）与前提/重开条件（conditions）；顺序不代表因果。(4) 旁支用 parkNodes 记现状与重访条件'
          + (hasPeers ? '；同路径 <peer-candidates> 按同一因果/依赖标准筛选（source:"peer:<sessionId>"，过时用 dropPeerIds 移除）。' : '。')
          + ' (5) 下游失败先查失效前提与最小回源范围（rehydrateRules / reactivate'
          + (selective ? ' / unfoldIndices' : '')
          + '）；原文不可见时明示需重验证。(6) 严控最终总结长度——最终内容越长，尾注插入越早。',
        `valid_evidence_range: 0..${Math.max(0, coveredCount - 1)}（人类/助手/工具消息 0 起始索引）`,
        '<current-ledger>',
        renderCompactLedgerInput(currentLedger, language),
        '</current-ledger>',
        foldedBlock,
        peerBlock,
        `<schema>${schema}</schema>`,
        '仅输出有变化的字段/节点（省略未变节点与空数组）。纯 JSON 无代码块。',
      ]
  return lines.filter(Boolean).join('\n')
}

/**
 * Deterministic, timestamp-free rendering of the unified 3-tier ledger for the
 * main request. Zero dynamic metadata keeps the prefix cache stable across turns
 * within the same Epoch. Language follows the conversation (`'zh'` | `'en'`).
 */
export function renderLedgerFrame(ledger, maxChars = 8000, { language = 'zh' } = {}) {
  if (!ledger || !Array.isArray(ledger.nodes) || ledger.nodes.length === 0) return ''
  const en = language === 'en'
  const sorted = sortLedgerNodes(ledger.nodes)
  const focusId = ledger.focus?.nodeId
  const spine = sorted.filter(n => n.tier === 'spine')
  const folded = sorted.filter(n => n.tier === 'folded')
  const parked = sorted.filter(n => n.tier === 'parked')
  const headerLines = en
    ? [
        '<task-memory-ledger>',
        'Background-maintained 3-tier dependency/causality ledger for folded earlier messages (request view only; original session log is unchanged). Active raw messages and the original task prompt remain verbatim. If anything conflicts with current verbatim messages or latest verification, trust the verbatim/latest evidence.',
        `Goal: ${ledger.goal}`,
      ]
    : [
        '<task-memory-ledger>',
        '此为后台异步维护的三层依赖/因果记忆账本（仅用于本次请求视图，不改变原始会话日志）。主线目标、约束和核心依赖置顶保留；已收口的调研与子步骤已折叠为结论。若与当前保留的原文或最新验证冲突，以原文与最新验证为准。',
        `目标：${ledger.goal}`,
      ]
  if (ledger.constraints?.length) {
    headerLines.push(en ? `Constraints: ${ledger.constraints.join('; ')}` : `硬约束：${ledger.constraints.join('；')}`)
  }
  const focusNode = sorted.find(n => n.id === focusId)
  if (focusNode) {
    const phase = ledger.focus?.phase ? (en ? ` (${ledger.focus.phase})` : `（${ledger.focus.phase}）`) : ''
    headerLines.push(en
      ? `Current focus: ${focusNode.title} [${focusNode.id}]${phase}${ledger.focus?.reason ? ` — ${ledger.focus.reason}` : ''}`
      : `当前焦点：${focusNode.title} [${focusNode.id}]${phase}${ledger.focus?.reason ? ` — ${ledger.focus.reason}` : ''}`)
  }
  const spineLines = []
  if (spine.length > 0) {
    spineLines.push(en ? '## Spine & Core Dependencies' : '## 主干与核心依赖')
    for (const n of spine) {
      const mark = n.id === focusId ? (en ? ' *focus*' : ' *焦点*') : ''
      const deps = n.dependsOn?.length ? (en ? ` (deps: ${n.dependsOn.join(', ')})` : `（依赖: ${n.dependsOn.join(', ')}）`) : ''
      const src = n.source?.startsWith('peer:') ? ` [${n.source}]` : ''
      spineLines.push(en
        ? `- [${n.id}/${n.status}]${mark}${src} ${n.title}: ${n.summary}${deps}`
        : `- [${n.id}/${n.status}]${mark}${src} ${n.title}：${n.summary}${deps}`)
    }
  }
  const condLines = []
  if (ledger.conditions?.length) {
    condLines.push(en ? '## Key Conditions & Causality' : '## 关键条件与因果')
    for (const c of ledger.conditions.slice(0, 8)) {
      condLines.push(en
        ? `- If "${c.if}" <- ${c.because}${c.reopenWhen ? ` (reopen: ${c.reopenWhen})` : ''}`
        : `- 若「${c.if}」← ${c.because}${c.reopenWhen ? `（重开：${c.reopenWhen}）` : ''}`)
    }
  }
  const foldedLines = []
  if (folded.length > 0) {
    foldedLines.push(en ? '## Folded Conclusions' : '## 已折叠结论')
    for (const n of folded) {
      const src = n.source?.startsWith('peer:') ? ` [${n.source}]` : ''
      foldedLines.push(en
        ? `- [${n.id}]${src} ${n.title}: ${n.summary}`
        : `- [${n.id}]${src} ${n.title}：${n.summary}`)
    }
  }
  const parkedLines = []
  if (parked.length > 0) {
    parkedLines.push(en ? '## Parked Branches' : '## 旁支')
    for (const n of parked) {
      parkedLines.push(en ? `- [${n.id}] ${n.title}: ${n.summary}` : `- [${n.id}] ${n.title}：${n.summary}`)
    }
  }
  const footer = '</task-memory-ledger>'
  const omitNote = en ? '...(truncated non-spine folded items by budget)' : '…（已按预算省略非主干折叠项）'
  const build = (sections, withNote = false) => {
    const out = [...sections.flat()]
    if (withNote) out.push(omitNote)
    out.push(footer)
    return out.join('\n')
  }
  let text = build([headerLines, spineLines, condLines, foldedLines, parkedLines])
  if (text.length <= maxChars) return text
  // Priority drop: parked -> folded before touching spine/conditions.
  if (parkedLines.length > 0) {
    text = build([headerLines, spineLines, condLines, foldedLines], true)
    if (text.length <= maxChars) return text
  }
  if (foldedLines.length > 0) {
    text = build([headerLines, spineLines, condLines], true)
    if (text.length <= maxChars) return text
  }
  const coreLines = [...headerLines, ...spineLines, ...condLines]
  while (coreLines.length > 1) {
    coreLines.pop()
    const candidate = `${coreLines.join('\n')}\n${omitNote}\n${footer}`
    if (candidate.length <= maxChars) return candidate
  }
  const end = `\n${omitNote}\n${footer}`
  return `${coreLines[0].slice(0, Math.max(0, maxChars - end.length)).trimEnd()}${end}`
}
