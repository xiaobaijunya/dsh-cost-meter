/**
 * Host 自测：usageCost session projection（DESIGN §3.3 / §3.5 第 3、4 条）。
 *
 * 覆盖：替换语义（attempt↔message / retry）、无关事件同引用、stream usage 采样、
 * 非法 usage 忽略、模型/轮聚合、mixed、wire 形状，以及与已安装 dsh-token-meter
 * tokenUsage projection 的 token 计数差分对照。
 */
import assert from 'node:assert/strict'
import {
  PROJECTION_KEY,
  STATE_VERSION,
  VIEW_VERSION,
  applyUsageCost,
  createInitialState,
  sampleUsage,
  usageCostProjectionDefinition as def,
  usageCostView,
} from '../../lib/projection.js'
import { FALLBACK_MODEL, PRICING, costOf, isPeak, pricingView } from '../../lib/pricing.js'
import { beijingTime } from './_harness.mjs'
import {
  referenceTokenTotals,
  referenceTokenUsageApply,
  referenceTokenUsageInit,
} from './_reference.mjs'

export const meta = { name: 'projection', section: 'DESIGN §3.3/§3.5(3)(4)' }

const VALLEY_TIME = beijingTime(2026, 11, 4, 22, 41) // 周三晚上，谷价
const PEAK_TIME = beijingTime(2026, 11, 4, 10, 0) // 周三上午，高峰
const VALLEY_TIME_2 = beijingTime(2026, 11, 4, 22, 50)
const PEAK_TIME_2 = beijingTime(2026, 11, 4, 10, 30)
const SAMPLE = { input: 980, cacheRead: 12544, cacheWrite: 0, output: 635 }
const SAMPLE_B = { input: 1000, cacheRead: 2000, cacheWrite: 300, output: 400 }

/** 构造 usage 记录（DSH provider usage 形状）。 */
function usageOf(input, cacheRead = 0, cacheWrite = 0, output = 0) {
  return { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }
}

/** 构造 assistant/message 事件。 */
function messageEvent(options = {}) {
  const turn = options.turn === undefined ? 1 : options.turn
  const step = options.step === undefined ? 1 : options.step
  const time = options.time === undefined ? VALLEY_TIME : options.time
  const data = { turn, step }
  if (options.usage !== undefined) data.usage = options.usage
  if (options.stream !== undefined) data.stream = options.stream
  const model = options.model === undefined ? 'deepseek-flash' : options.model
  if (model !== null) data.message = { role: 'assistant', content: [], source: { provider: 'deepseek-account', model } }
  return { type: 'assistant/message', time, data }
}

/** 构造 assistant/attempt 事件。 */
function attemptEvent(options = {}) {
  const turn = options.turn === undefined ? 1 : options.turn
  const step = options.step === undefined ? 1 : options.step
  const time = options.time === undefined ? VALLEY_TIME : options.time
  const data = { turn, step }
  if (options.usage !== undefined) data.usage = options.usage
  if (options.stream !== undefined) data.stream = options.stream
  return { type: 'assistant/attempt', time, data }
}

/** 构造 llm/retry-started 事件。 */
function retryEvent(turn, step, time = VALLEY_TIME) {
  return { type: 'llm/retry-started', time, data: { turn, step } }
}

/** 构造流记录里的 usage chunk。 */
function usageChunk(usage, time = VALLEY_TIME) {
  return { type: 'chunk', time, chunk: { type: 'usage', usage } }
}

/** 构造一条 text-delta chunk（干扰项）。 */
function textChunk(text, time = VALLEY_TIME) {
  return { type: 'chunk', time, chunk: { type: 'text-delta', text } }
}

/** 折叠一串事件。 */
function fold(events) {
  let state = def.init()
  for (const event of events) state = def.apply(state, event)
  return state
}

/** 只取一个模型的 wire 条目。 */
function modelEntry(view, model) {
  return view.models.find((entry) => entry.model === model)
}

/** 取轮条目。 */
function turnEntry(view, turn) {
  return view.turns.find((entry) => entry.turn === turn)
}

/** 确定性伪随机数（LCG），用于差分测试。 */
function makeRandom(seed) {
  let value = seed >>> 0
  return () => {
    value = (Math.imul(value, 1664525) + 1013904223) >>> 0
    return value / 4294967296
  }
}

export async function run() {
  // ---------- 定义形状 / 鸭子 schema ----------
  assert.equal(def.key, PROJECTION_KEY)
  assert.equal(def.key, 'usageCost')
  assert.equal(def.stateVersion, STATE_VERSION)
  assert.equal(STATE_VERSION, 1)
  assert.equal(VIEW_VERSION, 1)
  const initial = def.init()
  assert.deepEqual(initial, {
    total: { cost: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    models: {},
    turns: {},
    last: null,
    lastModel: null,
    updatedAt: 0,
  })
  // registry 以 (header, inheritedEventCount) 调用 init，也要能接受。
  assert.deepEqual(def.init({ id: 'session-x' }, 0), initial)
  // 鸭子 schema：registry 只调用 .parse。
  assert.equal(typeof def.stateSchema.parse, 'function')
  assert.equal(def.stateSchema.parse(initial), initial)
  assert.equal(typeof def.wire.viewSchema.parse, 'function')
  const initialView = def.wire.view(initial)
  assert.equal(def.wire.viewSchema.parse(initialView), initialView, 'viewSchema.parse 是鸭子契约（原样返回）')

  // ---------- §3.5 第 4 条：无关事件返回同一 state 引用 ----------
  let state = def.init()
  const sameRefEvents = [
    { type: 'step/start', time: VALLEY_TIME, data: { turn: 1, step: 1 } },
    { type: 'step/end', time: VALLEY_TIME, data: { turn: 1, step: 1 } },
    { type: 'tool/call', time: VALLEY_TIME, data: { turn: 1, step: 1, callId: 'call-1' } },
    { type: 'session/title', time: VALLEY_TIME, data: { title: 'x' } },
    { type: 'turn/end', time: VALLEY_TIME, data: { turn: 1 } },
    retryEvent(1, 1), // last === null → 不动
    messageEvent({ usage: undefined }), // 无 usage 且无 stream → 不动
    attemptEvent({ usage: undefined }),
    { type: 'assistant/message', time: VALLEY_TIME, data: null },
    null,
    undefined,
    'not-an-event',
    42,
  ]
  for (const event of sameRefEvents) {
    assert.ok(Object.is(def.apply(state, event), state), '无关/畸形事件应返回同一引用: ' + String(event && event.type))
  }

  // ---------- §3.5 第 3 条 (a)：attempt + message 同 usage → 只计一次 ----------
  {
    const usage = usageOf(SAMPLE.input, SAMPLE.cacheRead, SAMPLE.cacheWrite, SAMPLE.output)
    const afterAttempt = fold([attemptEvent({ usage })])
    const attemptCost = costOf(SAMPLE, FALLBACK_MODEL, VALLEY_TIME)
    assert.equal(afterAttempt.total.input, 980)
    assert.equal(afterAttempt.total.cacheRead, 12544)
    assert.equal(afterAttempt.total.cacheWrite, 0)
    assert.equal(afterAttempt.total.output, 635)
    assert.equal(afterAttempt.total.cost, attemptCost, 'attempt 应按 fallback 模型计价')
    assert.equal(afterAttempt.last.model, FALLBACK_MODEL)
    assert.equal(afterAttempt.lastModel, null, 'attempt 不改 lastModel')

    const afterMessage = def.apply(afterAttempt, messageEvent({ usage }))
    assert.ok(Object.is(afterMessage, afterAttempt), '同 usage + 同 model + 同 peak 的 message 应返回同一引用（不重复计费）')
    assert.equal(afterMessage.total.cost, attemptCost)
    assert.equal(afterMessage.turns[1].cost, attemptCost)
    // tokenUsage 语义下「完全相同 → 返回同一引用」，因此这一分支不会写 lastModel；
    // 由于此时模型就是 fallback（Flash），后续 attempt 的计价不受影响。
    assert.equal(afterMessage.lastModel, null)
    // 真正改变状态的 message 才更新 lastModel / last.model。
    const afterProc = def.apply(afterAttempt, messageEvent({ usage: usageOf(10, 20, 0, 30), model: 'deepseek-v4-pro' }))
    assert.equal(afterProc.lastModel, 'deepseek-v4-pro')
    assert.equal(afterProc.last.model, 'deepseek-v4-pro')
  }

  // ---------- §3.5 第 3 条 (b)：usage 不同 → 后到替换先到 ----------
  {
    const first = fold([attemptEvent({ usage: usageOf(SAMPLE.input, SAMPLE.cacheRead, SAMPLE.cacheWrite, SAMPLE.output) })])
    const next = def.apply(first, messageEvent({ usage: usageOf(SAMPLE_B.input, SAMPLE_B.cacheRead, SAMPLE_B.cacheWrite, SAMPLE_B.output) }))
    assert.equal(next.total.input, SAMPLE_B.input)
    assert.equal(next.total.cacheRead, SAMPLE_B.cacheRead)
    assert.equal(next.total.cacheWrite, SAMPLE_B.cacheWrite)
    assert.equal(next.total.output, SAMPLE_B.output)
    assert.equal(next.total.cost, costOf(SAMPLE_B, 'deepseek-flash', VALLEY_TIME))
    assert.equal(next.last.cost, costOf(SAMPLE_B, 'deepseek-flash', VALLEY_TIME))
    assert.equal(next.turns[1].cost, costOf(SAMPLE_B, 'deepseek-flash', VALLEY_TIME))
    assert.equal(next.models['deepseek-flash'].cost, costOf(SAMPLE_B, 'deepseek-flash', VALLEY_TIME))
  }

  // ---------- §3.5 第 3 条 (c)：retry 后同 step 的第二次 attempt → 两次都计费 ----------
  {
    const usage = usageOf(SAMPLE.input, SAMPLE.cacheRead, SAMPLE.cacheWrite, SAMPLE.output)
    const unit = costOf(SAMPLE, FALLBACK_MODEL, VALLEY_TIME)
    let retried = def.init()
    retried = def.apply(retried, attemptEvent({ turn: 2, step: 1, usage }))
    retried = def.apply(retried, retryEvent(2, 1))
    assert.equal(retried.last, null, 'retry 应关闭替换槽')
    assert.equal(retried.total.cost, unit, 'retry 本身不改变金额')
    retried = def.apply(retried, attemptEvent({ turn: 2, step: 1, usage }))
    assert.equal(retried.total.cost, unit + unit, '重试后的第二次 attempt 应单独计费')
    assert.equal(retried.total.input, 1960)
    // 随后 message 替换第二次 attempt（同 usage/model/peak）→ 仍只算两次 attempt。
    retried = def.apply(retried, messageEvent({ turn: 2, step: 1, usage }))
    assert.equal(retried.total.cost, unit + unit)
    assert.equal(retried.turns[2].cost, unit + unit)

    // 不匹配 turn/step 的 retry 不改变状态引用。
    const before = retried
    const mismatch = def.apply(before, retryEvent(99, 99))
    assert.ok(Object.is(mismatch, before))
  }

  // ---------- 模型跟踪：lastModel 让后续 attempt 用同一模型价 ----------
  {
    let modelState = def.init()
    modelState = def.apply(modelState, messageEvent({ turn: 1, step: 1, time: PEAK_TIME, model: 'deepseek-v4-pro', usage: usageOf(10, 20, 30, 40) }))
    assert.equal(modelState.lastModel, 'deepseek-v4-pro')
    const proCost = costOf({ input: 10, cacheRead: 20, cacheWrite: 30, output: 40 }, 'deepseek-v4-pro', PEAK_TIME)
    assert.equal(modelState.total.cost, proCost)
    modelState = def.apply(modelState, attemptEvent({ turn: 1, step: 2, time: PEAK_TIME, usage: usageOf(10, 20, 30, 40) }))
    assert.equal(modelState.last.model, 'deepseek-v4-pro', 'attempt 应沿用 lastModel')
    assert.equal(modelState.total.cost, proCost + proCost)
    assert.equal(modelState.lastModel, 'deepseek-v4-pro')
  }

  // ---------- message 换模型 → 替换时按新模型重新计价 ----------
  {
    const usage = usageOf(100, 0, 0, 50)
    let modelSwitch = def.init()
    modelSwitch = def.apply(modelSwitch, attemptEvent({ turn: 1, step: 1, usage })) // fallback flash
    const flashCost = costOf({ input: 100, output: 50 }, 'deepseek-flash', VALLEY_TIME)
    assert.equal(modelSwitch.total.cost, flashCost)
    modelSwitch = def.apply(modelSwitch, messageEvent({ turn: 1, step: 1, model: 'deepseek-v4-pro', usage })) // 同 usage，换模型
    const proCost = costOf({ input: 100, output: 50 }, 'deepseek-v4-pro', VALLEY_TIME)
    assert.equal(modelSwitch.total.input, 100, '换模型替换不应重复累计 token')
    assert.equal(modelSwitch.total.output, 50)
    assert.equal(modelSwitch.total.cost, proCost, '替换后按 message 的模型计价')
    assert.deepEqual(Object.keys(modelSwitch.models), ['deepseek-v4-pro'], '归零的 flash 条目应被移除')
    assert.equal(modelSwitch.last.model, 'deepseek-v4-pro')
  }

  // ---------- 跨峰谷边界的替换（attempt 高峰价、message 谷价） ----------
  {
    const usage = usageOf(1000, 0, 0, 100)
    let crossing = def.init()
    crossing = def.apply(crossing, attemptEvent({ turn: 7, step: 1, time: PEAK_TIME, usage }))
    assert.equal(crossing.last.peak, true)
    crossing = def.apply(crossing, messageEvent({ turn: 7, step: 1, time: VALLEY_TIME, usage }))
    assert.equal(crossing.last.peak, false)
    assert.equal(crossing.total.cost, costOf({ input: 1000, output: 100 }, 'deepseek-flash', VALLEY_TIME))
    assert.equal(crossing.total.input, 1000)
    assert.equal(crossing.turns[7].peak, false)
  }

  // ---------- turn 聚合 / mixed ----------
  {
    const usage = usageOf(100, 10, 0, 20)
    const valleyCost = costOf({ input: 100, cacheRead: 10, output: 20 }, 'deepseek-flash', VALLEY_TIME)
    const peakCost = costOf({ input: 100, cacheRead: 10, output: 20 }, 'deepseek-flash', PEAK_TIME)
    let turnState = def.init()
    turnState = def.apply(turnState, messageEvent({ turn: 5, step: 1, time: PEAK_TIME, usage }))
    assert.equal(turnState.turns[5].peak, true)
    assert.equal(turnState.turns[5].mixed, false)
    assert.equal(turnState.turns[5].time, PEAK_TIME)
    turnState = def.apply(turnState, messageEvent({ turn: 5, step: 2, time: VALLEY_TIME, usage }))
    assert.equal(turnState.turns[5].peak, false)
    assert.equal(turnState.turns[5].mixed, true, '同一轮出现峰/谷两种时段 → mixed')
    assert.equal(turnState.turns[5].time, VALLEY_TIME)
    assert.equal(turnState.turns[5].cost, peakCost + valleyCost)
    turnState = def.apply(turnState, messageEvent({ turn: 5, step: 3, time: VALLEY_TIME_2, usage }))
    assert.equal(turnState.turns[5].mixed, true, 'mixed 一旦出现应保持')
    assert.equal(turnState.turns[5].peak, false)
    assert.equal(turnState.turns[5].cost, peakCost + valleyCost + valleyCost)
    // 另一轮只在高峰 → 自身 mixed = false。
    turnState = def.apply(turnState, messageEvent({ turn: 6, step: 1, time: PEAK_TIME_2, usage }))
    assert.equal(turnState.turns[6].mixed, false)
    assert.equal(turnState.turns[6].peak, true)
  }

  // ---------- stream usage 采样 ----------
  {
    const usageA = usageOf(11, 22, 33, 44)
    const usageB = usageOf(55, 66, 77, 88)
    const stream = [textChunk('a'), usageChunk(usageA), textChunk('b'), usageChunk(usageB)]
    const fromStream = def.apply(def.init(), messageEvent({ usage: undefined, stream }))
    assert.equal(fromStream.total.input, 55, '应取最后一个 usage chunk')
    assert.equal(fromStream.total.cacheRead, 66)
    assert.equal(fromStream.total.cacheWrite, 77)
    assert.equal(fromStream.total.output, 88)
    assert.deepEqual(sampleUsage(messageEvent({ usage: undefined, stream })), { input: 55, cacheRead: 66, cacheWrite: 77, output: 88 })

    // data.usage 优先于 stream（即使 stream 里有别的 usage）。
    const preferred = def.apply(def.init(), messageEvent({ usage: usageA, stream: [usageChunk(usageB)] }))
    assert.equal(preferred.total.input, 11, 'data.usage 优先')

    // attempt 也走 stream 采样。
    const attemptStream = def.apply(def.init(), attemptEvent({ usage: undefined, stream: [usageChunk(usageA)] }))
    assert.equal(attemptStream.total.input, 11)

    // 无 usage chunk 的 stream → 不改变状态。
    const noUsage = messageEvent({ usage: undefined, stream: [textChunk('x')] })
    const before = def.init()
    assert.ok(Object.is(def.apply(before, noUsage), before))
    assert.equal(sampleUsage(noUsage), null)
    assert.equal(sampleUsage({ type: 'assistant/message', data: { stream: null } }), null)
  }

  // ---------- 非法 usage / turn / step 一律忽略 ----------
  {
    let invalidState = def.init()
    const invalidEvents = [
      messageEvent({ usage: usageOf(-1, 0, 0, 0) }),
      messageEvent({ usage: usageOf(1.5, 0, 0, 0) }),
      messageEvent({ usage: usageOf(10, -5, 0, 0) }),
      messageEvent({ usage: usageOf(10, 0, Number.NaN, 0) }),
      messageEvent({ usage: { inputTokens: '10', outputTokens: 5 } }),
      messageEvent({ usage: { outputTokens: 5 } }),
      messageEvent({ usage: { inputTokens: 10 } }),
      messageEvent({ usage: null }),
      messageEvent({ turn: -1, usage: usageOf(1, 0, 0, 1) }),
      messageEvent({ turn: 1.5, usage: usageOf(1, 0, 0, 1) }),
      { type: 'assistant/message', time: VALLEY_TIME, data: { step: 1, usage: usageOf(1, 0, 0, 1) } },
      { type: 'assistant/message', time: VALLEY_TIME, data: { turn: 1, usage: usageOf(1, 0, 0, 1) } },
      attemptEvent({ turn: Number.NaN, usage: usageOf(1, 0, 0, 1) }),
    ]
    for (const event of invalidEvents) {
      const current = invalidState
      assert.ok(Object.is(def.apply(current, event), current), '非法事件应忽略: ' + JSON.stringify(event.data))
    }
    // 缺 message.source.model 时退回目标模型名，但仍可计价（不因缺模型名丢事件）。
    const missingModel = def.apply(invalidState, messageEvent({ model: null, usage: usageOf(10, 0, 0, 5) }))
    assert.equal(missingModel.total.input, 10)
    assert.equal(missingModel.last.model, FALLBACK_MODEL)
  }

  // ---------- 同槽连续多次替换 ----------
  {
    const usageA = usageOf(10, 0, 0, 1)
    const usageB = usageOf(20, 0, 0, 2)
    const usageC = usageOf(30, 0, 0, 3)
    let repeated = def.init()
    repeated = def.apply(repeated, attemptEvent({ usage: usageA }))
    repeated = def.apply(repeated, messageEvent({ usage: usageB }))
    repeated = def.apply(repeated, messageEvent({ usage: usageC }))
    assert.equal(repeated.total.input, 30)
    assert.equal(repeated.total.output, 3)
    // 参考实现做同样的折叠，token 必须一致。
    // 注意：已安装 tokenUsage 的 attempt 只从 stream 采样（不看 data.usage），所以对照事件按真实日志形状
    // （attempt 带 stream usage chunk、不带 data.usage）构造。
    let reference = referenceTokenUsageInit()
    const pairedEvents = [
      attemptEvent({ usage: usageA, stream: [usageChunk(usageA)] }),
      messageEvent({ usage: usageB }),
      messageEvent({ usage: usageC }),
    ]
    for (const event of pairedEvents) reference = referenceTokenUsageApply(reference, event)
    assert.deepEqual(
      { input: repeated.total.input, cacheRead: repeated.total.cacheRead, cacheWrite: repeated.total.cacheWrite, output: repeated.total.output },
      referenceTokenTotals(reference),
    )
  }

  // ---------- 与 tokenUsage projection 的差分对照（随机事件序列） ----------
  {
    const buildEvent = (random, context) => {
      const roll = random()
      const time = random() < 0.5 ? VALLEY_TIME : PEAK_TIME
      const usage = usageOf(
        Math.floor(random() * 5000),
        Math.floor(random() * 50000),
        random() < 0.2 ? Math.floor(random() * 1000) : 0,
        Math.floor(random() * 5000),
      )
      if (roll < 0.26) return messageEvent({ turn: context.turn, step: context.step, time, usage, model: random() < 0.3 ? 'deepseek-v4-pro' : 'deepseek-flash' })
      // attempt 按真实日志形状：只有 stream 里的 usage chunk（已安装 tokenUsage 也只从 stream 采样 attempt）。
      if (roll < 0.46) return attemptEvent({ turn: context.turn, step: context.step, time, stream: [usageChunk(usage, time)] })
      if (roll < 0.54) return retryEvent(context.turn, context.step, time)
      if (roll < 0.66) return messageEvent({ turn: context.turn, step: context.step, time, usage: undefined, stream: [usageChunk(usage)] })
      if (roll < 0.74) return messageEvent({ turn: context.turn, step: context.step, time, usage, model: 'unknown-model-x' })
      if (roll < 0.84) {
        context.step += 1
        return { type: 'step/start', time, data: { turn: context.turn, step: context.step } }
      }
      if (roll < 0.92) {
        context.step += 1
        context.turn += 1
        return { type: 'turn/start', time, data: { turn: context.turn } }
      }
      return { type: 'tool/result', time, data: { turn: context.turn, step: context.step } }
    }

    for (let seed = 1; seed <= 30; seed += 1) {
      const random = makeRandom(seed * 7919)
      const context = { turn: 1, step: 1 }
      const events = []
      for (let index = 0; index < 60; index += 1) events.push(buildEvent(random, context))

      let ours = def.init()
      let reference = referenceTokenUsageInit()
      for (const event of events) {
        ours = def.apply(ours, event)
        reference = referenceTokenUsageApply(reference, event)
      }
      assert.deepEqual(
        { input: ours.total.input, cacheRead: ours.total.cacheRead, cacheWrite: ours.total.cacheWrite, output: ours.total.output },
        referenceTokenTotals(reference),
        'seed ' + seed + ': token 统计必须与 tokenUsage projection 完全一致',
      )
      // 所有金额必须是有限非负数字。
      assert.ok(Number.isFinite(ours.total.cost) && ours.total.cost >= 0, 'seed ' + seed + ': total.cost 必须有限非负')
      for (const bucket of Object.values(ours.models)) {
        assert.ok(Number.isFinite(bucket.cost) && bucket.cost >= 0)
      }
      for (const entry of Object.values(ours.turns)) {
        assert.ok(Number.isFinite(entry.cost) && entry.cost >= 0)
      }
    }
  }

  // ---------- wire view 形状与不变量 ----------
  {
    const usageA = usageOf(980, 12544, 0, 635)
    const usageB = usageOf(111, 222, 333, 444)
    const state = fold([
      messageEvent({ turn: 2, step: 1, time: PEAK_TIME, model: 'deepseek-v4-pro', usage: usageA }),
      messageEvent({ turn: 1, step: 1, time: VALLEY_TIME, usage: usageB }),
      messageEvent({ turn: 1, step: 2, time: VALLEY_TIME_2, usage: usageB }),
    ])
    const view = usageCostView(state)
    assert.equal(view.v, 1)
    assert.equal(view.currency, 'CNY')
    assert.equal(view.unitTokens, 1000000)
    assert.equal(view.updatedAt, state.updatedAt)
    assert.equal(view.pricing, pricingView())
    assert.equal(view.total.tokens, view.total.input + view.total.cacheRead + view.total.cacheWrite + view.total.output)
    assert.equal(view.total.tokens, 980 + 12544 + 635 + 2 * (111 + 222 + 333 + 444))
    // turns 按 turn 升序。
    assert.deepEqual(view.turns.map((entry) => entry.turn), [1, 2])
    assert.equal(turnEntry(view, 1).cost, state.turns[1].cost)
    assert.equal(turnEntry(view, 2).cost, state.turns[2].cost)
    assert.equal(turnEntry(view, 2).peak, true)
    assert.equal(turnEntry(view, 1).mixed, false)
    // models 按 cost 降序。
    assert.deepEqual(view.models.map((entry) => entry.model), ['deepseek-v4-pro', 'deepseek-flash'])
    assert.equal(modelEntry(view, 'deepseek-v4-pro').cost, state.models['deepseek-v4-pro'].cost)
    for (const entry of view.models) {
      assert.equal(entry.cost, state.models[entry.model].cost)
      assert.deepEqual(Object.keys(entry).sort(), ['cacheRead', 'cacheWrite', 'cost', 'input', 'model', 'output'])
    }
    // 纯 JSON / 无 NaN。
    assert.deepEqual(JSON.parse(JSON.stringify(view)), view)
    assert.ok(!JSON.stringify(view).includes('NaN'))
    assert.deepEqual(JSON.parse(JSON.stringify(state)), state)
    // 空状态的 view 也要合法。
    const emptyView = usageCostView(createInitialState())
    assert.deepEqual(emptyView.turns, [])
    assert.deepEqual(emptyView.models, [])
    assert.equal(emptyView.total.tokens, 0)
    assert.equal(emptyView.total.cost, 0)
  }

  // ---------- cost 与 isPeak 的一致性：peak 轮费用 = 2×谷价（Flash） ----------
  {
    const usage = usageOf(1000000, 0, 0, 0)
    const peakState = fold([messageEvent({ time: PEAK_TIME, usage })])
    const valleyState = fold([messageEvent({ time: VALLEY_TIME, usage })])
    assert.equal(isPeak(PEAK_TIME), true)
    assert.equal(isPeak(VALLEY_TIME), false)
    assert.equal(peakState.total.cost, 2 * valleyState.total.cost)
    assert.equal(peakState.total.cost, 2)
  }
}

export default run
