/**
 * tests/host 的对照实现：dsh-token-meter 已安装版 lib/types/usage-projection.js 里
 * tokenUsage projection 的逐行复刻（仅测试用，用来证明本插件的 token 统计与其完全一致）。
 *
 * 原实现依赖 zod 校验与 dsh-llm 的 lastAssistantStreamChunk；这里只保留纯 fold 语义。
 */

function zeroBuckets() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function bucketsFrom(usage) {
  return {
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens === undefined ? 0 : usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens === undefined ? 0 : usage.cacheWriteTokens,
  }
}

function bucketsEqual(left, right) {
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
}

function addReplacing(totals, previous, next) {
  return {
    uncachedInputTokens: totals.uncachedInputTokens - (previous === undefined ? 0 : previous.uncachedInputTokens) + next.uncachedInputTokens,
    outputTokens: totals.outputTokens - (previous === undefined ? 0 : previous.outputTokens) + next.outputTokens,
    cacheReadTokens: totals.cacheReadTokens - (previous === undefined ? 0 : previous.cacheReadTokens) + next.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens - (previous === undefined ? 0 : previous.cacheWriteTokens) + next.cacheWriteTokens,
  }
}

/** dsh-llm lastAssistantStreamChunk 的复刻：倒序找第一个 type === 'chunk' 且 chunk.type 命中者。 */
function lastAssistantStreamChunk(stream, type) {
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record.type === 'chunk' && record.chunk.type === type) return record.chunk
  }
  return undefined
}

/** dsh-token-meter usage-projection 的 usageOf 复刻。 */
function usageOf(event) {
  if (event.type === 'assistant/message' && event.data.usage !== undefined) return event.data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  const chunk = lastAssistantStreamChunk(event.data.stream, 'usage')
  return chunk === undefined ? undefined : chunk.usage
}

/** tokenUsage projection 的 init。 */
export function referenceTokenUsageInit() {
  return { totals: zeroBuckets(), last: null }
}

/** tokenUsage projection 的 apply 逐行复刻。 */
export function referenceTokenUsageApply(state, event) {
  if (event.type === 'llm/retry-started') {
    return state.last !== null && state.last.turn === event.data.turn && state.last.step === event.data.step
      ? { ...state, last: null }
      : state
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return state
  const sample = usageOf(event)
  if (sample === undefined) return state
  const { turn, step } = event.data
  const buckets = bucketsFrom(sample)
  const previous = state.last !== null && state.last.turn === turn && state.last.step === step
    ? state.last.buckets
    : undefined
  if (previous !== undefined && bucketsEqual(previous, buckets)) return state
  return {
    totals: addReplacing(state.totals, previous, buckets),
    last: { turn, step, buckets },
  }
}

/** 把 tokenUsage 状态折成四项 token 总数（顺序与我们的 total 一致：input/cacheRead/cacheWrite/output）。 */
export function referenceTokenTotals(state) {
  return {
    input: state.totals.uncachedInputTokens,
    cacheRead: state.totals.cacheReadTokens,
    cacheWrite: state.totals.cacheWriteTokens,
    output: state.totals.outputTokens,
  }
}
