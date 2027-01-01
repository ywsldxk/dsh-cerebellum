/**
 * Shared consumer for DSH auxiliary `llm.stream()` calls.
 * Only complete, non-empty text output is accepted.
 */

export function auxiliaryAbortError(reason) {
  return new Error(`incremental compression auxiliary call aborted: ${reason}`)
}

export async function consumeModelTextStream(stream, signal) {
  const texts = new Map()
  let toolCallCount = 0
  let finish
  let usage
  for await (const chunk of stream) {
    if (signal?.aborted) throw auxiliaryAbortError('cancelled')
    if (chunk === null || typeof chunk !== 'object') continue
    switch (chunk.type) {
      case 'text-delta':
        texts.set(chunk.index, (texts.get(chunk.index) ?? '') + String(chunk.text ?? ''))
        break
      case 'block-end':
        if (chunk.block?.type === 'text' && !texts.has(chunk.index)) {
          texts.set(chunk.index, String(chunk.block.text ?? ''))
        } else if (chunk.block?.type === 'tool-call') {
          toolCallCount += 1
        }
        break
      case 'tool-call-start':
      case 'tool-call':
        toolCallCount += 1
        break
      case 'usage':
        usage = chunk.usage
        break
      case 'finish':
        finish = chunk.reason
        break
      default:
        break
    }
  }
  if (signal?.aborted) throw auxiliaryAbortError('cancelled')
  if (finish === undefined) throw new Error('辅助模型流未返回终止状态')
  if (finish.kind === 'error') {
    throw new Error(`辅助模型调用失败（${finish.failure?.code ?? 'UNKNOWN'}）：${finish.failure?.message ?? 'unknown error'}`)
  }
  if (finish.kind === 'aborted') {
    throw new Error(`辅助模型调用被中止：${finish.failure?.message ?? 'aborted'}`)
  }
  if (finish.kind === 'max-tokens') {
    throw new Error('辅助模型输出达到 token 上限而被截断，本次结果已丢弃（可调高相应 maxTokens）')
  }
  if (finish.kind !== 'stop') {
    throw new Error(`辅助模型未正常结束（finish=${String(finish.kind)}）`)
  }
  const text = [...texts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, value]) => value)
    .join('')
  if (text.trim().length === 0) {
    if (toolCallCount > 0) {
      const err = new Error(`辅助模型尝试调用工具（${toolCallCount} 次）而未输出文本 JSON`)
      err.toolCallCount = toolCallCount
      throw err
    }
    throw new Error('辅助模型返回了空内容')
  }
  return { text, usage, toolCallCount }
}
