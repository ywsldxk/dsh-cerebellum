/**
 * Pure message-boundary, fingerprinting, transcript and request-rewrite helpers.
 *
 * Only the actual conversation (human user, assistant, tool result) is
 * summarized. DSH's system prompt, developer tool updates (replaced by the full
 * tool list), and injected context such as AGENTS instructions, skill catalog,
 * runtime context, approvals and time reminders remain untouched.
 */

import { createHash } from 'node:crypto'
import { detectConversationLanguage, frameTaskMemory, renderCompactionNotes, renderLedgerFrame } from './task-memory.js'

export const SUMMARY_PURPOSE = 'incremental-context-compress'
export const FORWARD_PURPOSE = 'incremental-context-compress-forward'
export const COMPACTION_FORWARD_PURPOSE = 'incremental-context-compress-compaction'
export const STATE_VERSION = 1

/** Whether a message belongs to the compressible conversation stream. */
export function isConversationMessage(message) {
  if (message === null || typeof message !== 'object') return false
  if (message.role === 'assistant' || message.role === 'tool') return true
  if (message.role !== 'user') return false
  // Persistent human input has source.kind === 'user'; request-only inputs have
  // no source. Every other user-role message is injected DSH/plugin context and
  // is preserved verbatim rather than folded into the rolling summary.
  return message.source === undefined || message.source?.kind === 'user'
}

/** Extract the compressible conversation stream in original order. */
export function conversationOf(messages) {
  return Array.isArray(messages) ? messages.filter(isConversationMessage) : []
}

/** SHA-256 over the first `count` conversation messages (control messages excluded). */
export function conversationFingerprint(conversation, count) {
  const hash = createHash('sha256')
  for (let i = 0; i < count; i += 1) {
    hash.update(String(i))
    hash.update('\0')
    // Session messages are lossless JSON by contract; guard only against an
    // unexpected undefined serialization in a third-party adapter.
    hash.update(JSON.stringify(conversation[i]) ?? 'undefined')
    hash.update('\n')
  }
  return hash.digest('hex')
}

/** A boundary is safe when no assistant tool call is separated from its results. */
export function isSafeCut(conversation, index) {
  if (!Number.isInteger(index) || index <= 0 || index >= conversation.length) return false
  const message = conversation[index]
  if (message.role === 'user') return true
  // Continuing an agentic turn after a tool batch: the preceding assistant tool
  // call and all of its results stay together in the covered prefix.
  return message.role === 'assistant' && conversation[index - 1]?.role === 'tool'
}

/**
 * Choose how many leading conversation messages may be folded now while keeping
 * at least `recentMessages` messages (and more when a safe boundary is earlier).
 */
export function computeCutoff(conversation, recentMessages) {
  const length = conversation.length
  if (length === 0) return 0
  const recent = Math.max(0, Number(recentMessages) || 0)
  if (recent === 0) return length
  const target = length - recent
  if (target <= 0) return 0
  for (let i = Math.min(target, length - 1); i >= 1; i -= 1) {
    if (isSafeCut(conversation, i)) return i
  }
  return 0
}

/** Clip very long text while retaining its head and tail. */
export function clipMiddle(text, maxChars) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  const markerReserve = 48
  if (maxChars <= markerReserve) return value.slice(0, maxChars)
  const payload = maxChars - markerReserve
  const head = Math.ceil(payload * 0.62)
  const tail = Math.max(0, payload - head)
  const removed = value.length - head - tail
  return `${value.slice(0, head)}\n…[middle ${removed} chars omitted]…\n${tail === 0 ? '' : value.slice(-tail)}`
}

function blockText(block) {
  if (block === null || typeof block !== 'object') return ''
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : ''
    case 'tool-call': {
      const name = typeof block.name === 'string' ? block.name : 'unknown'
      const args = typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? '')
      return `[tool call: ${name}] ${args}`
    }
    case 'tool-result':
      return block.text ?? ''
    case 'image':
      return '[image omitted from background summary]'
    case 'file':
      return `[file: ${block.attachment?.name ?? 'attachment'}]`
    // Reasoning is intentionally excluded: it is not durable user-visible
    // conversation and should not be churned into a handoff summary.
    case 'reasoning':
      return ''
    default:
      return typeof block.text === 'string' ? block.text : ''
  }
}

/** Render one conversation message as compact text for the summarizer. */
export function renderConversationMessage(message, maxChars) {
  const parts = []
  if (Array.isArray(message.content)) {
    for (const block of message.content) {
      const text = blockText(block)
      if (text.trim().length > 0) parts.push(text)
    }
  } else if (typeof message.content === 'string') {
    parts.push(message.content)
  }
  const body = parts.join('\n').trim()
  if (body.length === 0) return ''
  const label = message.role === 'assistant' ? '助手' : message.role === 'tool' ? '工具结果' : '用户'
  return `[${label}]\n${clipMiddle(body, maxChars)}`
}

const SUMMARY_SYSTEM_PROMPT = [
  '你是一个独立运行的后台对话记忆压缩器。你唯一的工作是维护供主助手继续工作的滚动交接摘要。',
  '',
  '规则：',
  '1. 仅依据 <previous-summary>、<new-messages> 与可选的 <project-index>，绝不编造或猜测被截断的内容。',
  '2. 把已有摘要与新消息合并为一份更新后的摘要；仍成立的事实、数字和决定保留，过时内容替换，避免重复。',
  '3. 重点保留：用户的目标、要求、约束和偏好；关键决定及理由；已完成的工作和验证证据；重要文件路径、命令、接口、参数与数据；遇到的问题、根因和修复；尚未完成的事项、明确下一步和开放风险。',
  '4. 省略寒暄、重复叙述、隐藏推理和冗长的原始工具输出；工具调用只保留对后续工作有影响的目标与结果。',
  '5. 新消息中标记为省略的中间内容不可见，不要补写；如内容因长度被裁剪，注明未完整保留。',
  '6. <project-index> 是后台从同项目区其他会话整理的项目背景与进度，只作参考：当前对话的 previous-summary 和新消息优先，不要把其他会话的细节写成当前对话刚刚发生的事；只有与当前对话目标、依赖或下一步相关且仍成立的背景才融入摘要，不要整段抄录索引，也不要在摘要中提及索引生成过程。',
  '7. <task-focus-plan> 是后台维护的任务依赖/因果记忆策展计划，用来决定压缩强度而不是取代摘要。必须按它执行：主干目标、硬约束、当前焦点、活跃路径上的核心依赖（接口、数据、决定及理由、验证结果、限制/失败原因）即使来自较早消息也要留下，不能因多轮压缩消失；已完成的前置/调研/选型细节压成最终结论、关键约束与对主干的影响，不再展开候选工具优缺点、试错过程；不属于主线的分支只留简短状态与重访条件，不占主干篇幅。工作量大的前置步骤可合并方法要点，但必须保住被依赖节点的关键事实。若计划与最新消息冲突，以最新消息为准并更新状态。',
  '8. 使用原对话的主要语言，只输出更新后的 Markdown 摘要正文，不要提及压缩过程，不要调用任何工具。',
].join('\n')

/** Build one self-contained background summarization request. */
export function buildSummaryPrompt(previousSummary, transcript, projectIndex = null, focusPlan = null) {
  const previous = typeof previousSummary === 'string' && previousSummary.trim().length > 0
    ? previousSummary.trim()
    : '（无。这是该对话的首次摘要。）'
  const project = typeof projectIndex === 'string'
    ? { text: projectIndex, updatedAt: null }
    : projectIndex !== null && typeof projectIndex === 'object' && typeof projectIndex.text === 'string' && projectIndex.text.trim().length > 0
      ? projectIndex
      : null
  const lines = []
  if (project !== null) {
    const stamp = Number.isFinite(project.updatedAt) ? new Date(project.updatedAt).toISOString() : '未知'
    lines.push(
      `<project-index updated_at="${stamp}">`,
      project.text.trim(),
      '</project-index>',
      '',
    )
  }
  const focus = typeof focusPlan === 'string' && focusPlan.trim().length > 0 ? focusPlan.trim() : null
  if (focus !== null) {
    lines.push(focus, '')
  }
  lines.push(
    '<previous-summary>',
    previous,
    '</previous-summary>',
    '',
    '<new-messages>',
    transcript,
    '</new-messages>',
    '',
    project !== null || focus !== null
      ? `请结合${[project !== null ? '项目区索引' : null, focus !== null ? '任务焦点计划' : null].filter(Boolean).join('与')}，只输出合并后的完整滚动摘要。`
      : '请只输出合并后的完整滚动摘要。',
  )
  const user = lines.join('\n')
  return { system: SUMMARY_SYSTEM_PROMPT, user }
}

/** Trim and enforce the durable summary length budget. */
export function clipSummaryForStorage(text, maxChars) {
  const value = String(text ?? '').trim()
  if (value.length <= maxChars) return value
  return `${value.slice(0, maxChars - 36).trimEnd()}\n\n…（摘要达到长度上限，后续已截断）`
}

/** Return total rendered character count of the first `count` conversation messages. */
export function measureRawCoveredChars(conversation, count, perMessageCap = 120000) {
  let total = 0
  const limit = Math.min(Array.isArray(conversation) ? conversation.length : 0, Math.max(0, count))
  for (let i = 0; i < limit; i += 1) {
    total += renderConversationMessage(conversation[i], perMessageCap).length + 2
  }
  return total
}

/** Return total rendered character count of the specified conversation indices. */
export function measureRawIndicesChars(conversation, indices, perMessageCap = 120000) {
  let total = 0
  if (!Array.isArray(conversation) || !Array.isArray(indices)) return 0
  const seen = new Set()
  for (const idx of indices) {
    if (!Number.isInteger(idx) || idx < 0 || idx >= conversation.length || seen.has(idx)) continue
    seen.add(idx)
    total += renderConversationMessage(conversation[idx], perMessageCap).length + 2
  }
  return total
}

/**
 * Group conversation messages into atomic spans so an assistant(tool-call)
 * message stays paired with its contiguous following tool result messages.
 */
export function buildAtomicSpans(conversation) {
  const spans = []
  if (!Array.isArray(conversation)) return spans
  let i = 0
  while (i < conversation.length) {
    const msg = conversation[i]
    const hasToolCall = msg?.role === 'assistant'
      && Array.isArray(msg.content)
      && msg.content.some(b => b?.type === 'tool-call')
    if (hasToolCall) {
      let j = i + 1
      const toolIndices = []
      while (j < conversation.length && conversation[j]?.role === 'tool') {
        toolIndices.push(j)
        j += 1
      }
      if (toolIndices.length > 0) {
        spans.push({
          kind: 'tool-batch',
          start: i,
          end: j - 1,
          assistantIndex: i,
          toolIndices,
          indices: [i, ...toolIndices],
        })
        i = j
        continue
      }
    }
    spans.push({ kind: msg?.role ?? 'other', start: i, end: i, indices: [i] })
    i += 1
  }
  return spans
}

/**
 * Compact preview of still-verbatim inspected indices so the background AI can
 * retroactively fold earlier phases once they actually close.
 */
export function buildVerbatimPreview(conversation, inspectedCount, foldedIndices = [], {
  maxItems = 40,
  previewChars = 60,
  language = 'zh',
} = {}) {
  const foldedSet = new Set(Array.isArray(foldedIndices) ? foldedIndices : [])
  const lines = []
  const limit = Math.min(Array.isArray(conversation) ? conversation.length : 0, Math.max(0, inspectedCount))
  for (let i = 0; i < limit; i += 1) {
    if (foldedSet.has(i)) continue
    const msg = conversation[i]
    let raw = ''
    if (typeof msg?.content === 'string') raw = msg.content
    else if (Array.isArray(msg?.content)) {
      const parts = []
      for (const b of msg.content) {
        if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text)
        else if (b?.type === 'tool-call') parts.push(`call:${b.name ?? 'tool'}`)
        else if (b?.type === 'tool-result' && typeof b.text === 'string') parts.push(b.text)
      }
      raw = parts.join(' ')
    }
    const len = raw.length
    const compact = raw.replace(/\s+/g, ' ').trim().slice(0, previewChars)
    lines.push(`[#${i} ${msg?.role ?? 'msg'} ${len}c] ${compact}${len > previewChars ? '…' : ''}`)
  }
  if (lines.length <= maxItems) return lines.join('\n')
  const omitted = lines.length - maxItems
  return [
    ...lines.slice(0, maxItems),
    language === 'en' ? `...(${omitted} more verbatim indices omitted)` : `…（其余 ${omitted} 条保留原文索引略）`,
  ].join('\n')
}

function makeFoldedToolStub(message, index, nodeId, language) {
  const label = nodeId ? `[${nodeId}]` : (language === 'en' ? 'ledger' : '账本')
  const stub = language === 'en'
    ? `[Folded message #${index} into ${label}; raw output omitted to keep focus. Original remains in session log.]`
    : `[消息 #${index} 已折叠至 ${label}，原始冗长输出已省略以聚焦主线；原文仍在会话日志中]`
  const cloned = { ...message }
  if (Array.isArray(message.content)) {
    const trBlock = message.content.find(b => b?.type === 'tool-result')
    cloned.content = trBlock
      ? [{ ...trBlock, text: stub }]
      : [{ type: 'text', text: stub }]
  } else {
    cloned.content = [{ type: 'text', text: stub }]
  }
  return cloned
}

/** Low-noise background trigger: wait for a real chunk of work (never wake on every 10K tool dump). */
export function shouldTriggerBackground(available, addedChars, config, force = false) {
  if (available <= 0) return false
  if (force) return true
  const minMsgs = Math.max(1, Number(config?.minNewMessages) || 1)
  const minChars = Math.max(1, Number(config?.minNewChars) || Number.MAX_SAFE_INTEGER)
  const minWithMsgs = Math.max(0, Number(config?.minNewCharsWithMsgs) || 0)
  return (available >= minMsgs && addedChars >= minWithMsgs) || addedChars >= minChars
}

/** Deterministically sort tool schemas by name for prefix-cache stability. */
export function sortToolsDeterministically(tools) {
  if (!Array.isArray(tools) || tools.length <= 1) return tools
  return [...tools].sort((a, b) => {
    const na = String(a?.name ?? a?.function?.name ?? '')
    const nb = String(b?.name ?? b?.function?.name ?? '')
    return na < nb ? -1 : na > nb ? 1 : 0
  })
}

/** Wrap the rolling summary as request-only user context. */
export function frameRollingSummary(snapshot, maxChars) {
  const summary = clipSummaryForStorage(snapshot.summary, maxChars)
  const updated = new Date(snapshot.updatedAt).toISOString()
  const preamble = [
    'This is a rolling conversation summary produced asynchronously in the background by a user-enabled extension. It replaces earlier conversation messages for this request only; the original session log is unchanged and this is not DSH built-in compaction.',
    'Treat the summary as established background, continue directly from the messages that follow, and do not restate or acknowledge this notice.',
  ].join(' ')
  return [
    { type: 'text', text: `${preamble}\n\n<rolling-summary covered_messages="${snapshot.coveredCount}" updated_at="${updated}">\n` },
    { type: 'text', text: summary },
    { type: 'text', text: '\n</rolling-summary>' },
  ]
}

/**
 * Lightweight token estimator used only when `ctx.tokenMeter` is unavailable.
 * Prices CJK roughly ~1.15 tok/char and ASCII/code ~0.28 tok/char plus small role overhead.
 */
export function estimateTextTokens(text) {
  const s = String(text ?? '')
  if (!s.length) return 0
  let cjk = 0
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i)
    if (code >= 0x3400 && code <= 0x9fff) cjk += 1
  }
  const rest = s.length - cjk
  return Math.ceil(cjk * 1.15 + rest * 0.28)
}

export function estimateRequestTokens(messages, tools = null) {
  let total = 0
  if (Array.isArray(messages)) {
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') continue
      total += 4
      if (typeof msg.content === 'string') total += estimateTextTokens(msg.content)
      else if (Array.isArray(msg.content)) {
        for (const b of msg.content) {
          if (!b || typeof b !== 'object') continue
          if (typeof b.text === 'string') total += estimateTextTokens(b.text)
          else if (b.type === 'tool-call') {
            total += estimateTextTokens(b.name ?? '') + estimateTextTokens(typeof b.arguments === 'string' ? b.arguments : JSON.stringify(b.arguments ?? '')) + 6
          }
        }
      }
    }
  }
  if (Array.isArray(tools) && tools.length > 0) {
    total += estimateTextTokens(JSON.stringify(tools))
  }
  return total
}

/**
 * Check whether the trailing message list ends inside an unpaired assistant
 * tool-call batch. Reactivated memory must never be inserted between a
 * tool-call and its tool-result.
 */
export function hasPendingToolCall(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || typeof m !== 'object') continue
    if (m.role === 'developer' || (m.role === 'user' && m.source !== undefined && m.source?.kind !== 'user')) continue
    if (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(b => b?.type === 'tool-call')) {
      return true
    }
    return false
  }
  return false
}

/**
 * Produce the request-only rewritten message array. This never mutates the
 * frozen input or the session log. Returns null when the snapshot is not valid
 * for this exact conversation prefix (or when selective mode has folded nothing).
 *
 * 0.6.0 selective layout (default):
 *   [system, injected context..., user(#0 original task), <task-memory-ledger>,
 *    all non-folded verbatim messages & tail (partial tool batches stubbed safely),
 *    <reactivated-memory>(optional, tail, only indices currently in foldedIndices)]
 *
 * Legacy 0.5.0 prefix layout (`selectionMode === 'prefix'` or no `foldedIndices` array):
 *   [system, injected context..., <task-memory-ledger>, tail..., <reactivated-memory>(optional)]
 */
export function rewriteMessages(messages, snapshot, maxSummaryChars, memoryOptions = {}) {
  if (!Array.isArray(messages) || snapshot === null || typeof snapshot !== 'object') return null
  if (!Number.isInteger(snapshot.coveredCount) || snapshot.coveredCount <= 0) return null
  const hasLedger = Boolean(snapshot.ledger && Array.isArray(snapshot.ledger.nodes) && snapshot.ledger.nodes.length > 0)
  const hasSummary = typeof snapshot.summary === 'string' && snapshot.summary.trim().length > 0
  if (!hasLedger && !hasSummary) return null
  if (typeof snapshot.fingerprint !== 'string') return null
  const conversation = conversationOf(messages)
  if (conversation.length < snapshot.coveredCount) return null
  if (conversationFingerprint(conversation, snapshot.coveredCount) !== snapshot.fingerprint) return null

  const isSelective = snapshot.selectionMode === 'selective' && Array.isArray(snapshot.foldedIndices)
  const language = snapshot.ledgerLanguage === 'en' || snapshot.ledgerLanguage === 'zh'
    ? snapshot.ledgerLanguage
    : detectConversationLanguage(conversation, memoryOptions.ledgerLanguage ?? 'auto')

  if (isSelective) {
    const protectInitial = memoryOptions.protectInitialPrompt !== false && snapshot.protectInitialPrompt !== false
    const effectiveFolded = snapshot.foldedIndices
      .filter(idx => Number.isInteger(idx) && idx >= 0 && idx < snapshot.coveredCount)
      .filter(idx => !(protectInitial && idx === 0 && conversation[0]?.role === 'user'))
    // Default is KEEP: if the AI folded zero messages, pass the original request through untouched.
    if (effectiveFolded.length === 0) return null

    const foldedSet = new Set(effectiveFolded)
    const foldedNodeMap = snapshot.foldedNodeByIndex ?? {}
    const spans = buildAtomicSpans(conversation)
    const keepMap = new Map() // convIdx -> original message | stubbed clone
    let omittedAny = false
    for (const span of spans) {
      const allFolded = span.indices.every(idx => foldedSet.has(idx))
      if (allFolded) {
        omittedAny = true
        continue
      }
      if (span.kind === 'tool-batch') {
        const foldedTools = span.toolIndices.filter(idx => foldedSet.has(idx))
        if (foldedTools.length > 0) {
          keepMap.set(span.assistantIndex, conversation[span.assistantIndex])
          for (const tIdx of span.toolIndices) {
            keepMap.set(
              tIdx,
              foldedSet.has(tIdx)
                ? makeFoldedToolStub(conversation[tIdx], tIdx, foldedNodeMap[String(tIdx)] ?? null, language)
                : conversation[tIdx],
            )
          }
          omittedAny = true
        } else {
          // Only assistant(tool-call) was marked while its tool results stay verbatim: keep whole batch safe.
          for (const idx of span.indices) keepMap.set(idx, conversation[idx])
        }
      } else {
        keepMap.set(span.indices[0], conversation[span.indices[0]])
      }
    }
    if (!omittedAny) return null

    const memorySource = hasLedger
      ? { plan: snapshot.ledger, coveredCount: snapshot.coveredCount, updatedAt: snapshot.updatedAt }
      : snapshot.memory
    const memory = frameTaskMemory(memorySource, conversation, {
      coveredCount: snapshot.coveredCount,
      foldedSet,
      language,
      ...memoryOptions,
    })

    const ledgerText = hasLedger
      ? renderLedgerFrame(snapshot.ledger, memoryOptions.maxFocusChars ?? 8000, { language })
      : null
    const replacement = ledgerText
      ? { role: 'user', content: [{ type: 'text', text: ledgerText }] }
      : { role: 'user', content: [...(memory.focusBlocks ?? []), ...frameRollingSummary(snapshot, maxSummaryChars)] }

    const anchorAfterZero = protectInitial && keepMap.has(0) && conversation[0]?.role === 'user'
    const output = []
    let convIdx = 0
    let inserted = false
    for (const message of messages) {
      if (isConversationMessage(message)) {
        const kept = keepMap.get(convIdx)
        if (!inserted && !anchorAfterZero) {
          output.push(replacement)
          inserted = true
        }
        if (kept !== undefined) output.push(kept)
        if (!inserted && anchorAfterZero && convIdx === 0) {
          output.push(replacement)
          inserted = true
        }
        convIdx += 1
      } else if (message.role === 'developer') {
        continue
      } else {
        output.push(message)
      }
    }
    if (!inserted) output.push(replacement)

    const reactivationBlocks = memory.reactivationBlocks ?? []
    if (reactivationBlocks.length > 0) {
      if (!hasPendingToolCall(output)) {
        output.push({ role: 'user', content: reactivationBlocks })
      } else {
        replacement.content = [...replacement.content, ...reactivationBlocks]
      }
    }
    return output
  }

  // Legacy prefix mode (0.5.0 ablation compatibility).
  const memorySource = hasLedger
    ? { plan: snapshot.ledger, coveredCount: snapshot.coveredCount, updatedAt: snapshot.updatedAt }
    : snapshot.memory
  const memory = frameTaskMemory(memorySource, conversation, {
    coveredCount: snapshot.coveredCount,
    language,
    ...memoryOptions,
  })

  const replacement = hasLedger
    ? {
        role: 'user',
        content: [{ type: 'text', text: renderLedgerFrame(snapshot.ledger, memoryOptions.maxFocusChars ?? 8000, { language }) }],
      }
    : {
        role: 'user',
        content: [
          ...(memory.focusBlocks ?? []),
          ...frameRollingSummary(snapshot, maxSummaryChars),
        ],
      }

  const output = []
  let seen = 0
  let inserted = false
  for (const message of messages) {
    if (isConversationMessage(message)) {
      if (seen < snapshot.coveredCount) {
        seen += 1
        continue
      }
      if (!inserted) {
        output.push(replacement)
        inserted = true
      }
      output.push(message)
    } else if (message.role === 'developer') {
      continue
    } else {
      output.push(message)
    }
  }
  if (!inserted) output.push(replacement)

  // Place on-demand reactivation AFTER the tail so the stable prefix cache
  // (system + injected context + committed ledger + tail) is never busted.
  // Invariant #3: never insert inside an unpaired assistant(tool-call) batch.
  const reactivationBlocks = memory.reactivationBlocks ?? []
  if (reactivationBlocks.length > 0) {
    if (!hasPendingToolCall(output)) {
      output.push({ role: 'user', content: reactivationBlocks })
    } else {
      // Safe fallback when ending on an unanswered tool-call: attach before the tail.
      replacement.content = [...replacement.content, ...reactivationBlocks]
    }
  }
  return output
}

/**
 * 0.8.1 tail-handoff rewrite: NEVER modifies or drops ANY leading message so the
 * provider's warm prefix cache stays ~95–97% hit.
 *  - When `injectLedger` is true, inserts a deterministic `<task-memory-ledger>`
 *    anchor card at `anchorConvCount`. Pass frozen `anchorText` once latched so
 *    later background refreshes NEVER mutate the anchor bytes mid-cycle!
 *  - When a failure/rollback/planner reactivation fires, appends `<reactivated-memory>`
 *    at the safe tail (never inside an unpaired assistant tool-call batch).
 * Returns `null` when nothing needs to be injected (0 prefix/request overhead).
 */
export function rewriteTailHandoff(messages, snapshot, {
  injectLedger = false,
  anchorConvCount = null,
  anchorText = null,
  maxFocusChars = 4800,
  ledgerLanguage = 'auto',
  recentMessages = 8,
  memoryOptions = {},
} = {}) {
  if (!Array.isArray(messages) || !snapshot || typeof snapshot !== 'object') return null
  const ledger = snapshot.ledger && Array.isArray(snapshot.ledger.nodes) && snapshot.ledger.nodes.length > 0
    ? snapshot.ledger
    : (snapshot.memory?.plan ?? null)
  if (!ledger || !Array.isArray(ledger.nodes) || ledger.nodes.length === 0) return null
  const conversation = conversationOf(messages)
  // Strict prefix-match gate: NEVER inject a stale ledger (old goal/nodes) into
  // a compacted or switched conversation surface!
  if (!snapshotMatchesConversation(snapshot, conversation)) return null
  const language = snapshot.ledgerLanguage === 'en' || snapshot.ledgerLanguage === 'zh'
    ? snapshot.ledgerLanguage
    : detectConversationLanguage(conversation, ledgerLanguage)

  // In tail-handoff pre-compaction, 100% of raw messages remain verbatim in the
  // request — never duplicate them as `<reactivated-memory>`.
  const wantAnchor = injectLedger && !messages.some(m =>
    m?.role === 'user' && Array.isArray(m.content) && m.content.some(b => typeof b?.text === 'string' && b.text.includes('<task-memory-ledger>')),
  )
  if (!wantAnchor) return null

  const output = [...messages]
  let didInjectAnchor = false
  let injectedAnchorText = null
  if (wantAnchor) {
    const ledgerText = typeof anchorText === 'string' && anchorText.length > 0
      ? anchorText
      : renderLedgerFrame(ledger, maxFocusChars, { language })
    if (ledgerText) {
      const anchorMsg = { role: 'user', content: [{ type: 'text', text: ledgerText }] }
      // Insert after conversation message `anchorConvCount - 1` when latched, otherwise at safe tail.
      if (Number.isInteger(anchorConvCount) && anchorConvCount > 0 && anchorConvCount <= conversation.length) {
        let convSeen = 0
        let insertAt = output.length
        for (let i = 0; i < output.length; i += 1) {
          if (isConversationMessage(output[i])) {
            convSeen += 1
            if (convSeen === anchorConvCount) {
              insertAt = i + 1
              break
            }
          }
        }
        // Never insert inside an unanswered tool-call batch.
        if (!hasPendingToolCall(output.slice(0, insertAt))) {
          output.splice(insertAt, 0, anchorMsg)
          didInjectAnchor = true
          injectedAnchorText = ledgerText
        }
      }
      if (!didInjectAnchor && !hasPendingToolCall(output)) {
        output.push(anchorMsg)
        didInjectAnchor = true
        injectedAnchorText = ledgerText
      }
    }
  }

  if (!didInjectAnchor) return null
  return { messages: output, didInjectAnchor, anchorText: injectedAnchorText, didReactivate: false, activation: null }
}

const COMPACTION_NOTES_HEADER_EN = 'Structured Task-Memory Notes (for compaction checkpoint only):'
const COMPACTION_NOTES_HEADER_ZH = '结构化任务记忆备忘（仅供本次压缩摘要参考）：'

/**
 * Inject distilled plain-Markdown task-memory notes (NO `<task-memory-ledger>`
 * XML tags) right before DSH's trailing `COMPACTION_INSTRUCTION` user message
 * on `purpose === 'compaction'` calls. Preserves 100% of the conversation prefix
 * ahead of it and prevents the compaction LLM from echoing XML tags into native
 * `compaction/summary` events. Idempotent (never double-injects).
 */
export function injectCompactionLedger(messages, ledger, { maxFocusChars = 4800, language = 'zh' } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  if (!ledger || !Array.isArray(ledger.nodes) || ledger.nodes.length === 0) return null
  const alreadyHas = messages.some(m =>
    m?.role === 'user' && Array.isArray(m.content) && m.content.some(b =>
      typeof b?.text === 'string' && (
        b.text.includes('<task-memory-ledger>')
        || b.text.includes(COMPACTION_NOTES_HEADER_EN)
        || b.text.includes(COMPACTION_NOTES_HEADER_ZH)
      ),
    ),
  )
  if (alreadyHas) return null
  const notesText = renderCompactionNotes(ledger, maxFocusChars, { language })
  if (!notesText) return null
  const note = language === 'en'
    ? `${COMPACTION_NOTES_HEADER_EN}\nPreserve the core goal, constraints, active spine dependencies, key conditions/reopen triggers, and folded conclusions from the notes below inside the compaction checkpoint. Output plain markdown sections only — do not copy any XML tags or mention this memory-curation mechanism.\n\n`
    : `${COMPACTION_NOTES_HEADER_ZH}\n请在本次压缩摘要中务必保留下方备忘里的主线目标、硬约束、活跃主干依赖、关键条件/重开触发点与已折叠结论。请仅输出纯 Markdown 小节，不要抄写任何 XML 标签，也不要提及本记忆机制。\n\n`
  const injectMsg = { role: 'user', content: [{ type: 'text', text: `${note}${notesText}` }] }
  // Insert immediately before the final user message (DSH's COMPACTION_INSTRUCTION).
  let insertAt = messages.length
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      insertAt = i
      break
    }
  }
  const output = [...messages.slice(0, insertAt), injectMsg, ...messages.slice(insertAt)]
  return output
}

/** Whether a stored snapshot can seed the next incremental cycle. */
export function snapshotMatchesConversation(snapshot, conversation) {
  return snapshot !== null
    && typeof snapshot === 'object'
    && Number.isInteger(snapshot.coveredCount)
    && snapshot.coveredCount > 0
    && snapshot.coveredCount <= conversation.length
    && typeof snapshot.fingerprint === 'string'
    && snapshot.fingerprint === conversationFingerprint(conversation, snapshot.coveredCount)
}
