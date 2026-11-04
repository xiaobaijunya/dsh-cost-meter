/**
 * Host 自测：价目表 + 峰谷规则（DESIGN §3.4 / §3.5 第 1、2 条）。
 * 运行方式见 tests/host/run-all.mjs（run_code 里动态 import）。
 */
import assert from 'node:assert/strict'
import {
  CURRENCY,
  FALLBACK_MODEL,
  HOLIDAYS,
  MODEL_PRICES,
  PEAK_HOURS,
  PRICING,
  UNIT_TOKENS,
  WEEKEND_VALLEY_FROM,
  costOf,
  isPeak,
  priceForModel,
  pricingView,
} from '../../lib/pricing.js'
import { beijingTime } from './_harness.mjs'

export const meta = { name: 'pricing', section: 'DESIGN §3.4/§3.5(1)(2)' }

const FLASH = MODEL_PRICES['deepseek-flash']
const PRO = MODEL_PRICES['deepseek-v4-pro']
const SAMPLE = { input: 980, cacheRead: 12544, cacheWrite: 0, output: 635 }
const VALLEY_2241 = beijingTime(2026, 11, 4, 22, 41)
const PEAK_1000 = beijingTime(2026, 11, 4, 10, 0)

/** 2026 年法定节假日完整清单（与 dsh-whale-widget HOLIDAY_VALLEY 一致）。 */
const EXPECTED_2026_HOLIDAYS = [
  '2026-01-01', '2026-01-02', '2026-01-03',
  '2026-02-15', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19',
  '2026-02-20', '2026-02-21', '2026-02-22', '2026-02-23',
  '2026-04-04', '2026-04-05', '2026-04-06',
  '2026-05-01', '2026-05-02', '2026-05-03', '2026-05-04', '2026-05-05',
  '2026-06-19', '2026-06-20', '2026-06-21',
  '2026-09-25', '2026-09-26', '2026-09-27',
  '2026-10-01', '2026-10-02', '2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07',
]

export async function run() {
  // ---------- 常量形状 ----------
  assert.equal(PRICING.currency, 'CNY')
  assert.equal(PRICING.unitTokens, 1000000)
  assert.equal(UNIT_TOKENS, 1000000)
  assert.equal(CURRENCY, 'CNY')
  assert.deepEqual(PRICING.peakHours, [[9, 12], [14, 18]])
  assert.deepEqual(PEAK_HOURS, [[9, 12], [14, 18]])
  assert.equal(PRICING.weekendValley, true)
  assert.equal(PRICING.weekendValleyFrom, 1787414400000)
  assert.equal(WEEKEND_VALLEY_FROM, 1787414400000)
  assert.equal(WEEKEND_VALLEY_FROM, Date.UTC(2026, 7, 22, 16, 0, 0))
  assert.equal(PRICING.fallback, 'deepseek-flash')
  assert.equal(FALLBACK_MODEL, 'deepseek-flash')
  assert.equal(PRICING.models, MODEL_PRICES)
  assert.deepEqual(Object.keys(MODEL_PRICES).sort(), [
    'deepseek-flash',
    'deepseek-v4-flash',
    'deepseek-v4-flash-vision-exp',
    'deepseek-v4-pro',
  ])
  assert.deepEqual(FLASH, { hit: [0.02, 0.04], miss: [1, 2], out: [4, 8] })
  assert.deepEqual(PRO, { hit: [0.15, 0.3], miss: [4.5, 9], out: [13.5, 27] })
  assert.ok(Object.isFrozen(FLASH) && Object.isFrozen(FLASH.hit) && Object.isFrozen(MODEL_PRICES))
  assert.ok(Object.isFrozen(HOLIDAYS) && Object.isFrozen(PEAK_HOURS))

  // ---------- 节假日表 ----------
  assert.deepEqual(HOLIDAYS, EXPECTED_2026_HOLIDAYS)
  assert.equal(HOLIDAYS.length, 33)
  assert.equal(new Set(HOLIDAYS).size, HOLIDAYS.length, 'holidays 不应重复')
  assert.deepEqual([...HOLIDAYS].sort(), HOLIDAYS, 'holidays 应为升序')

  // ---------- §3.5 第 1 条：isPeak 边界（全部按北京时间构造） ----------
  const peakCases = [
    ['2026-11-04(周三) 09:00 → 高峰', beijingTime(2026, 11, 4, 9, 0), true],
    ['2026-11-04(周三) 11:59 → 高峰', beijingTime(2026, 11, 4, 11, 59), true],
    ['2026-11-04(周三) 12:00 → 谷价', beijingTime(2026, 11, 4, 12, 0), false],
    ['2026-11-04(周三) 14:00 → 高峰', beijingTime(2026, 11, 4, 14, 0), true],
    ['2026-11-04(周三) 17:59 → 高峰', beijingTime(2026, 11, 4, 17, 59), true],
    ['2026-11-04(周三) 18:00 → 谷价', beijingTime(2026, 11, 4, 18, 0), false],
    ['2026-11-04(周三) 08:59 → 谷价', beijingTime(2026, 11, 4, 8, 59), false],
    ['2026-11-07(周六) 10:00 → 谷价（周末规则）', beijingTime(2026, 11, 7, 10, 0), false],
    ['2026-10-01(国庆) 10:00 → 谷价（法定节假日）', beijingTime(2026, 10, 1, 10, 0), false],
    ['2026-08-22(周六，周末规则生效前) 10:00 → 高峰（旧规则）', beijingTime(2026, 8, 22, 10, 0), true],
    ['2026-08-23(周日，周末规则生效后) 10:00 → 谷价', beijingTime(2026, 8, 23, 10, 0), false],
    ['2026-11-02(周一) 09:30 → 高峰', beijingTime(2026, 11, 2, 9, 30), true],
    ['2026-11-02(周一) 13:00 → 谷价', beijingTime(2026, 11, 2, 13, 0), false],
    ['2026-11-06(周五) 17:00 → 高峰', beijingTime(2026, 11, 6, 17, 0), true],
    ['2026-11-08(周日) 15:00 → 谷价', beijingTime(2026, 11, 8, 15, 0), false],
    ['2026-10-08(国庆后周四) 10:00 → 高峰', beijingTime(2026, 10, 8, 10, 0), true],
    ['2026-02-18(春节) 10:00 → 谷价', beijingTime(2026, 2, 18, 10, 0), false],
    ['2026-09-26(中秋) 10:00 → 谷价', beijingTime(2026, 9, 26, 10, 0), false],
    ['2026-12-05(周六) 10:00 → 谷价', beijingTime(2026, 12, 5, 10, 0), false],
    ['2026-07-04(周六，周末规则生效前) 10:00 → 高峰（旧规则）', beijingTime(2026, 7, 4, 10, 0), true],
  ]
  for (const [label, time, expected] of peakCases) {
    assert.equal(isPeak(time), expected, label)
  }

  // 所有节假日 10:00 都必须是谷价（即使落在工作日）。
  for (const day of EXPECTED_2026_HOLIDAYS) {
    const timestamp = Date.parse(day + 'T02:00:00Z') // 北京时间 10:00
    assert.equal(isPeak(timestamp), false, '节假日 ' + day + ' 应为谷价')
  }

  // 非法输入一律按谷价（防御，不抛错）。
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, undefined, null, 'not-a-time', {}]) {
    assert.equal(isPeak(value), false, '非法时间 ' + String(value) + ' 应为谷价')
  }

  // ---------- §3.5 第 2 条：costOf 精确金额 ----------
  assert.equal(costOf(SAMPLE, 'deepseek-flash', VALLEY_2241), 0.00377088, 'flash 谷价费用')
  assert.equal(costOf(SAMPLE, 'deepseek-v4-pro', VALLEY_2241), 0.0148641, 'pro 谷价费用')
  assert.equal(costOf(SAMPLE, 'deepseek-flash', PEAK_1000), 0.00754176, 'flash 高峰费用')
  assert.equal(costOf(SAMPLE, 'deepseek-flash', PEAK_1000), 2 * costOf(SAMPLE, 'deepseek-flash', VALLEY_2241))

  // 单桶定价：1M 未缓存输入 = miss 价；1M 缓存命中 = hit 价；1M 输出 = out 价；缓存写入按 miss 价。
  assert.equal(costOf({ input: 1000000 }, 'deepseek-flash', VALLEY_2241), 1)
  assert.equal(costOf({ cacheRead: 1000000 }, 'deepseek-flash', VALLEY_2241), 0.02)
  assert.equal(costOf({ cacheWrite: 1000000 }, 'deepseek-flash', VALLEY_2241), 1, '缓存写入按未命中输入价')
  assert.equal(costOf({ output: 1000000 }, 'deepseek-flash', VALLEY_2241), 4)
  assert.equal(costOf({ input: 1000000 }, 'deepseek-v4-pro', VALLEY_2241), 4.5)
  assert.equal(costOf({ output: 1000000 }, 'deepseek-v4-pro', PEAK_1000), 27)

  // 别名与 provider 前缀都按对应模型计价。
  assert.equal(costOf(SAMPLE, 'deepseek-v4-flash', PEAK_1000), costOf(SAMPLE, 'deepseek-flash', PEAK_1000))
  assert.equal(costOf(SAMPLE, 'deepseek-v4-flash-vision-exp', PEAK_1000), costOf(SAMPLE, 'deepseek-flash', PEAK_1000))
  assert.equal(costOf(SAMPLE, 'deepseek-account/deepseek-v4-pro', VALLEY_2241), costOf(SAMPLE, 'deepseek-v4-pro', VALLEY_2241))
  // 未知模型按 Flash 价估算。
  assert.equal(costOf(SAMPLE, 'some-unknown-model-xyz', VALLEY_2241), costOf(SAMPLE, 'deepseek-flash', VALLEY_2241))
  assert.equal(costOf(SAMPLE, undefined, VALLEY_2241), costOf(SAMPLE, 'deepseek-flash', VALLEY_2241))

  // 防御：非常规 buckets 不抛错。
  assert.equal(costOf(null, 'deepseek-flash', VALLEY_2241), 0)
  assert.equal(costOf({}, 'deepseek-flash', VALLEY_2241), 0)
  assert.equal(costOf({ input: -100, cacheRead: Number.NaN, cacheWrite: '5', output: 0 }, 'deepseek-flash', VALLEY_2241), 0)

  // ---------- priceForModel ----------
  for (const model of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'DEEPSEEK-V4-FLASH']) {
    assert.equal(priceForModel(model), FLASH, 'Flash 别名: ' + model)
  }
  for (const model of ['deepseek-v4-pro', ' DeepSeek-V4-Pro ']) {
    assert.equal(priceForModel(model), PRO, 'Pro 别名: ' + model)
  }
  for (const model of ['unknown', '', null, undefined, 42]) {
    assert.equal(priceForModel(model), FLASH, '未知模型回落 Flash: ' + String(model))
  }

  // ---------- pricingView（wire.pricing 部分） ----------
  const view = pricingView()
  assert.equal(view.currency, 'CNY')
  assert.equal(view.unitTokens, 1000000)
  assert.equal(view.weekendValley, true)
  assert.equal(view.weekendValleyFrom, 1787414400000)
  assert.equal(view.fallback, 'deepseek-flash')
  assert.deepEqual(view.peakHours, [[9, 12], [14, 18]])
  assert.deepEqual(view.holidays, EXPECTED_2026_HOLIDAYS)
  assert.deepEqual(Object.keys(view.models).sort(), Object.keys(MODEL_PRICES).sort())
  assert.ok(Object.isFrozen(view), 'pricingView 应冻结')
  assert.ok(Object.isFrozen(view.models['deepseek-flash']))
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view, 'pricingView 应是纯 JSON')
  assert.equal(typeof view.peakHours[0][0], 'number')
  // 再调用必须返回同一个冻结视图（不泄漏可变引用）。
  assert.equal(pricingView(), view)
}

export default run
