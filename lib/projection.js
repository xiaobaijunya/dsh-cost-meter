/**
 * dsh-cost-meter — `usageCost` session projection（Host 侧纯 fold）。
 *
 * 该投影把会话日志里的 provider 用量事件折成「累计 token + 人民币费用」，
 * 供 Web 客户端通过 useProjection('usageCost') 读取。语义与已安装的
 * dsh-token-meter tokenUsage projection 的替换规则逐条对齐（见下），从而金额与
 * token 统计始终同步。
 *
 * 关键点（DESIGN.md §3.3）：
 * 1. 只处理 'llm/retry-started'、'assistant/message'、'assistant/attempt'，其余事件原样返回同一引用。
 * 2. usage 采样：event.data.usage 优先；否则取 stream 里最后一个 type==='chunk' 且
 *    chunk.type==='usage' 的 chunk.usage（usage chunk 在 v4 日志里从不被打包，因此倒序扫数组即可）。
 * 3. 计数必须是非负安全整数，否则忽略该事件（防御）。
 * 4. 同一 (turn, step) 的后到样本替换先到样本（avoid attempt/message 重复计数）；
 *    样本完全相同（含 model/peak）时直接返回同一 state 引用。
 * 5. 'llm/retry-started' 会关闭替换槽 —— 重试后的 attempt 单独计费（与 tokenUsage 一致）。
 * 6. 数值保持全精度，显示端再格式化。
 *
 * 状态/视图都是纯 JSON，可被会话投影缓存结构化克隆。
 */
import { PRICING, costOf, isPeak, pricingView } from './pricing.js'

/** 投影 key（客户端 useProjection('usageCost')）。 */
export const PROJECTION_KEY = 'usageCost'

/** 状态版本；语义变化时递增，缓存行按版本丢弃。 */
export const STATE_VERSION = 1

/** wire 协议版本。 */
export const VIEW_VERSION = 1

/** 只有 { parse(v) } 的鸭子 schema：registry 只调用 .parse，不依赖 zod。 */
const duckSchema = Object.freeze({
  parse(value) {
    return value
  },
})

/** 一个全零的计费桶。 */
function zeroBucket() {
  return { cost: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
}

/** 是否为合法的非负安全整数（token 计数 / turn / step）。 */
function isIndex(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/**
 * 从流记录数组里取最后一个 usage chunk 的 usage（倒序扫，命中即止）。
 * @param {Array<unknown>} stream - assistant 事件的紧凑流记录。
 * @returns {object | undefined} usage 记录，没有则 undefined。
 */
function lastStreamUsage(stream) {
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record !== null && typeof record === 'object'
      && record.type === 'chunk'
      && record.chunk !== null && typeof record.chunk === 'object'
      && record.chunk.type === 'usage'
      && record.chunk.usage !== null && typeof record.chunk.usage === 'object') {
      return record.chunk.usage
    }
  }
  return undefined
}

/**
 * 采样本次事件的 usage（DESIGN §3.3 第 2 条）。
 * 返回 null 表示本次事件不改变 state。
 * @param {{ type?: string, data?: object }} event - 会话事件。
 * @returns {{ input: number, cacheRead: number, cacheWrite: number, output: number } | null}
 */
export function sampleUsage(event) {
  const data = event !== null && typeof event === 'object' ? event.data : undefined
  if (data === null || typeof data !== 'object') return null
  let usage = data.usage
  if (usage === undefined || usage === null) {
    usage = Array.isArray(data.stream) ? lastStreamUsage(data.stream) : undefined
  }
  if (usage === null || typeof usage !== 'object') return null
  const input = usage.inputTokens
  const output = usage.outputTokens
  if (!isIndex(input) || !isIndex(output)) return null
  const cacheRead = usage.cacheReadTokens === undefined || usage.cacheReadTokens === null ? 0 : usage.cacheReadTokens
  const cacheWrite = usage.cacheWriteTokens === undefined || usage.cacheWriteTokens === null ? 0 : usage.cacheWriteTokens
  if (!isIndex(cacheRead) || !isIndex(cacheWrite)) return null
  return { input, cacheRead, cacheWrite, output }
}

/** 事件时间（epoch ms）；缺失/非法时退回当前时间，保证 state.updatedAt 始终是数字。 */
function timeOf(event) {
  const time = event !== null && typeof event === 'object' ? event.time : undefined
  return typeof time === 'number' && Number.isFinite(time) ? time : Date.now()
}

/**
 * 本次样本归属的模型名。
 * - assistant/message：event.data.message.source.model；缺失时退回 lastModel/fallback（保证 state 可逆）。
 * - assistant/attempt：state.lastModel ?? fallback。
 * @param {object} event - 会话事件。
 * @param {string | null} lastModel - 当前 state 里的 lastModel。
 * @returns {string}
 */
function modelOf(event, lastModel) {
  const data = event.data
  if (event.type === 'assistant/message') {
    const source = data.message !== null && typeof data.message === 'object' ? data.message.source : undefined
    const model = source !== null && typeof source === 'object' ? source.model : undefined
    if (typeof model === 'string' && model.length > 0) return model
  }
  return typeof lastModel === 'string' && lastModel.length > 0 ? lastModel : PRICING.fallback
}

/** 是否为全零计费桶（替换后某个模型归零时从 models 里移除，避免 wire 出现 0 成本幽灵行）。 */
function isZeroBucket(bucket) {
  return bucket.cost === 0
    && bucket.input === 0
    && bucket.cacheRead === 0
    && bucket.cacheWrite === 0
    && bucket.output === 0
}

/** 对一个计费桶加上（sign=+1）或减去（sign=-1）另一个桶。 */
function applyDelta(target, bucket, sign) {
  const base = target !== null && typeof target === 'object' ? target : zeroBucket()
  return {
    cost: base.cost + sign * bucket.cost,
    input: base.input + sign * bucket.input,
    cacheRead: base.cacheRead + sign * bucket.cacheRead,
    cacheWrite: base.cacheWrite + sign * bucket.cacheWrite,
    output: base.output + sign * bucket.output,
  }
}

/** 初始状态（全零）。 */
export function createInitialState() {
  return {
    total: zeroBucket(),
    models: {},
    turns: {},
    last: null,
    lastModel: null,
    updatedAt: 0,
  }
}

/**
 * 纯 fold：把一个已提交的 session 事件应用到状态上。
 * 任何异常都吞掉并返回原 state（会话驱动是宿主关键路径，投影绝不能抛错）。
 * @param {object} state - 当前状态（纯 JSON）。
 * @param {object} event - 新提交的会话事件。
 * @returns {object} 新状态；无变化时返回同一引用。
 */
export function applyUsageCost(state, event) {
  try {
    if (state === null || typeof state !== 'object') return createInitialState()
    if (event === null || typeof event !== 'object') return state
    const type = event.type
    const data = event.data
    if (type === 'llm/retry-started') {
      const last = state.last
      if (last === null || last === undefined) return state
      if (data === null || typeof data !== 'object') return state
      if (last.turn !== data.turn || last.step !== data.step) return state
      return { ...state, last: null, updatedAt: timeOf(event) }
    }
    if (type !== 'assistant/message' && type !== 'assistant/attempt') return state
    if (data === null || typeof data !== 'object') return state
    const turn = data.turn
    const step = data.step
    if (!isIndex(turn) || !isIndex(step)) return state
    const sample = sampleUsage(event)
    if (sample === null) return state
    const time = timeOf(event)
    const peak = isPeak(time)
    const model = modelOf(event, state.lastModel)
    const cost = costOf(sample, model, time)
    const last = state.last === undefined ? null : state.last
    // tokenUsage 的替换槽：只有 (turn, step) 都相同的上一条样本才可被替换。
    const previous = last !== null && last.turn === turn && last.step === step ? last : null
    if (previous !== null
      && previous.input === sample.input
      && previous.cacheRead === sample.cacheRead
      && previous.cacheWrite === sample.cacheWrite
      && previous.output === sample.output
      && previous.model === model
      && previous.peak === peak) {
      return state
    }

    const bucket = { cost, input: sample.input, cacheRead: sample.cacheRead, cacheWrite: sample.cacheWrite, output: sample.output }
    const previousBucket = previous === null
      ? null
      : {
          cost: previous.cost,
          input: previous.input,
          cacheRead: previous.cacheRead,
          cacheWrite: previous.cacheWrite,
          output: previous.output,
        }

    // 顺序与 DESIGN/ tokenUsage 一致：先减旧样本、再加新样本（浮点上也更稳）。
    const totalAfterRemove = previousBucket === null ? state.total : applyDelta(state.total, previousBucket, -1)
    const totalNext = applyDelta(totalAfterRemove, bucket, 1)

    // 按模型累计（同样先扣后加；替换后归零的模型条目直接移除）。
    const models = { ...state.models }
    if (previous !== null && previousBucket !== null) {
      const remaining = applyDelta(models[previous.model], previousBucket, -1)
      if (isZeroBucket(remaining)) delete models[previous.model]
      else models[previous.model] = remaining
    }
    models[model] = applyDelta(models[model], bucket, 1)

    // 按轮累计；同一 turn 出现过不同 peak 值时 mixed = true。
    const turns = { ...state.turns }
    const previousTurn = Object.hasOwn(turns, turn) ? turns[turn] : null
    let mixed = previousTurn !== null && previousTurn.mixed === true
    if (previousTurn !== null && previousTurn.peak !== peak) mixed = true
    const turnBase = previousTurn === null
      ? zeroBucket()
      : {
          cost: previousTurn.cost,
          input: previousTurn.input,
          cacheRead: previousTurn.cacheRead,
          cacheWrite: previousTurn.cacheWrite,
          output: previousTurn.output,
        }
    const turnAfterRemove = previousBucket === null ? turnBase : applyDelta(turnBase, previousBucket, -1)
    const turnNext = applyDelta(turnAfterRemove, bucket, 1)
    turns[turn] = {
      turn,
      cost: turnNext.cost,
      input: turnNext.input,
      cacheRead: turnNext.cacheRead,
      cacheWrite: turnNext.cacheWrite,
      output: turnNext.output,
      time,
      peak,
      mixed,
    }

    return {
      ...state,
      total: totalNext,
      models,
      turns,
      last: {
        turn,
        step,
        model,
        cost: bucket.cost,
        input: bucket.input,
        cacheRead: bucket.cacheRead,
        cacheWrite: bucket.cacheWrite,
        output: bucket.output,
        peak,
      },
      lastModel: type === 'assistant/message' ? model : state.lastModel,
      updatedAt: time,
    }
  } catch (err) {
    return state
  }
}

/**
 * 生成客户端可见的 wire view（每次 state 变化都会重新生成，纯 JSON）。
 * @param {object} state - 投影状态。
 * @returns {object} DESIGN §3.3 的 wire 形状。
 */
export function usageCostView(state) {
  const total = state.total
  const models = Object.keys(state.models).map((model) => {
    const bucket = state.models[model]
    return {
      model,
      cost: bucket.cost,
      input: bucket.input,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      output: bucket.output,
    }
  })
  // 按 cost 降序（同金额按模型名升序，保证稳定）。
  models.sort((left, right) => right.cost - left.cost || (left.model < right.model ? -1 : left.model > right.model ? 1 : 0))

  const turns = Object.keys(state.turns)
    .map((key) => Number(key))
    .filter((turn) => Number.isSafeInteger(turn))
    .sort((left, right) => left - right)
    .map((turn) => {
      const entry = state.turns[turn]
      return {
        turn: entry.turn,
        cost: entry.cost,
        time: entry.time,
        peak: entry.peak,
        mixed: entry.mixed,
        input: entry.input,
        cacheRead: entry.cacheRead,
        cacheWrite: entry.cacheWrite,
        output: entry.output,
      }
    })

  return {
    v: VIEW_VERSION,
    currency: PRICING.currency,
    unitTokens: PRICING.unitTokens,
    total: {
      cost: total.cost,
      input: total.input,
      cacheRead: total.cacheRead,
      cacheWrite: total.cacheWrite,
      output: total.output,
      tokens: total.input + total.cacheRead + total.cacheWrite + total.output,
    },
    models,
    turns,
    pricing: pricingView(),
    updatedAt: state.updatedAt,
  }
}

/**
 * `usageCost` session projection 定义（ctx.sessionProjections.register 的入参）。
 * stateSchema / wire.viewSchema 只实现 { parse(v) } 的鸭子契约。
 */
export const usageCostProjectionDefinition = {
  key: PROJECTION_KEY,
  stateVersion: STATE_VERSION,
  stateSchema: duckSchema,
  init: () => createInitialState(),
  apply: applyUsageCost,
  wire: {
    viewSchema: duckSchema,
    view: usageCostView,
  },
}
