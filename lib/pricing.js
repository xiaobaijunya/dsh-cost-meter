/**
 * dsh-cost-meter — DeepSeek 价目表与峰谷时段判定（纯函数，无副作用）。
 *
 * 数据来源（与 DESIGN.md §3.4 一致）：
 * - 参考实现 dsh-whale-widget 0.4.2 的 PEAK_HOURS / BASE_PRICE / PRO_PRICE / HOLIDAY_VALLEY；
 * - 官方价目：https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *
 * 规则：
 * - 时区固定北京时间（UTC+8，无夏令时），与宿主本地时区无关，不依赖 Intl。
 * - 高峰 = 周一至周五（不含法定节假日）09:00–12:00、14:00–18:00；其余时段为谷价。
 * - 2026-08-23 00:00（北京时间）起，周末全天谷价；更早的历史时间按旧规则（周末参与高峰判定）。
 * - 法定节假日全天谷价（2026 年放假安排，来源：国办发明电〔2025〕7 号；2027 年表待发布后追加）。
 *
 * 注意：本文件计算的是「估算费用」，不写入任何会话状态，也不发起网络请求。
 */

/** 北京时间相对 UTC 的固定偏移（毫秒）：UTC+8，无夏令时。 */
export const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

/** 计价单位：每百万 token。 */
export const UNIT_TOKENS = 1000000

/** 展示币种。 */
export const CURRENCY = 'CNY'

/** 高峰时段（北京时间整点小时区间，左闭右开）。 */
export const PEAK_HOURS = Object.freeze([
  Object.freeze([9, 12]),
  Object.freeze([14, 18]),
])

/**
 * 周末谷价规则的生效时刻：2026-08-23 00:00 北京时间（UTC 2026-08-22T16:00:00Z）。
 * 更早的历史时间仍按旧规则（周末参与高峰判定）。
 */
export const WEEKEND_VALLEY_FROM = Date.UTC(2026, 7, 22, 16, 0, 0) // = 1787414400000

/**
 * 生成从 start（YYYY-MM-DD，北京时间日历日）起连续 days 天的日期字符串。
 * 用 UTC 毫秒算术，避免宿主本地时区影响。
 * @param {string} start - 起始日期 YYYY-MM-DD。
 * @param {number} days - 连续天数（>= 1）。
 * @returns {string[]} YYYY-MM-DD 列表。
 */
function dayRange(start, days) {
  const base = Date.UTC(
    Number(start.slice(0, 4)),
    Number(start.slice(5, 7)) - 1,
    Number(start.slice(8, 10)),
  )
  const out = []
  for (let index = 0; index < days; index += 1) {
    out.push(new Date(base + index * 24 * 60 * 60 * 1000).toISOString().slice(0, 10))
  }
  return out
}

/**
 * 2026 年法定节假日（仅放假日期；调休上班的周末不单列 —— 周末本来就是谷价）。
 * 与 dsh-whale-widget 的 HOLIDAY_VALLEY 键完全一致。
 */
export const HOLIDAYS = Object.freeze([
  ...dayRange('2026-01-01', 3), // 元旦 01-01..03
  ...dayRange('2026-02-15', 9), // 春节 02-15..23
  ...dayRange('2026-04-04', 3), // 清明 04-04..06
  ...dayRange('2026-05-01', 5), // 劳动节 05-01..05
  ...dayRange('2026-06-19', 3), // 端午 06-19..21
  ...dayRange('2026-09-25', 3), // 中秋 09-25..27
  ...dayRange('2026-10-01', 7), // 国庆 10-01..07
])

const HOLIDAY_SET = new Set(HOLIDAYS)

/** Flash（deepseek-flash / deepseek-v4-flash / deepseek-v4-flash-vision-exp）价目：[谷价, 峰价]，元/百万 token。 */
const FLASH_PRICE = Object.freeze({
  hit: Object.freeze([0.02, 0.04]),
  miss: Object.freeze([1, 2]),
  out: Object.freeze([4, 8]),
})

/** Pro（deepseek-v4-pro）价目：Flash 的 3 倍，[谷价, 峰价]，元/百万 token。 */
const PRO_PRICE = Object.freeze({
  hit: Object.freeze([0.15, 0.3]),
  miss: Object.freeze([4.5, 9]),
  out: Object.freeze([13.5, 27]),
})

/** 已知模型 → 价目（含官方别名）。未知名回落到 fallback。 */
export const MODEL_PRICES = Object.freeze({
  'deepseek-flash': FLASH_PRICE,
  'deepseek-v4-flash': FLASH_PRICE,
  'deepseek-v4-flash-vision-exp': FLASH_PRICE,
  'deepseek-v4-pro': PRO_PRICE,
})

/** 未知模型的兜底模型名（wire 里注明，显示端标「按 Flash 价估算」）。 */
export const FALLBACK_MODEL = 'deepseek-flash'

/** 已知模型名按长度降序，用于「provider 前缀 + 模型名」这类字符串的最长匹配。 */
const MODEL_KEYS_BY_LENGTH = Object.freeze(Object.keys(MODEL_PRICES).sort((a, b) => b.length - a.length))

/**
 * 价格查表：先精确匹配（大小写/首尾空白不敏感），再按已知模型名做最长子串匹配，
 * 最后回落到 Flash 价。返回的对象是冻结的，可安全共享。
 * @param {string | null | undefined} model - 模型名（可能带 provider 前缀）。
 * @returns {{ hit: readonly number[], miss: readonly number[], out: readonly number[] }} 价目（[谷价, 峰价]）。
 */
export function priceForModel(model) {
  const name = typeof model === 'string' ? model.trim().toLowerCase() : ''
  if (name.length > 0) {
    const exact = MODEL_PRICES[name]
    if (exact !== undefined) return exact
    for (const key of MODEL_KEYS_BY_LENGTH) {
      if (name.includes(key)) return MODEL_PRICES[key]
    }
  }
  return MODEL_PRICES[FALLBACK_MODEL]
}

/**
 * 峰谷判定：给定 epoch 毫秒，返回是否为高峰（true = 高峰，false = 空闲/谷价）。
 * 非有限数值一律按谷价处理（防御，不抛错）。
 * @param {number} timeMs - epoch 毫秒。
 * @returns {boolean}
 */
export function isPeak(timeMs) {
  const value = typeof timeMs === 'number' ? timeMs : Number(timeMs)
  if (!Number.isFinite(value)) return false
  // 平移到 UTC+8 坐标系后按 UTC 读取，即北京时间的日历日/小时（不依赖宿主时区）。
  const beijing = new Date(value + BEIJING_OFFSET_MS)
  if (!Number.isFinite(beijing.getTime())) return false
  if (value >= WEEKEND_VALLEY_FROM) {
    const weekday = beijing.getUTCDay() // 0 = 周日，6 = 周六
    if (weekday === 0 || weekday === 6) return false
  }
  if (HOLIDAY_SET.has(beijing.toISOString().slice(0, 10))) return false
  const hour = beijing.getUTCHours()
  for (const [start, end] of PEAK_HOURS) {
    if (hour >= start && hour < end) return true
  }
  return false
}

/** 把任意值收敛成非负有限数字（用于防御非法 usage 字段；投影层已先做安全整数校验）。 */
function amount(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * 计算一次用量的费用（CNY，全精度，不四舍五入）。
 * cost = 未缓存输入×miss + 缓存读取×hit + 缓存写入×miss + 输出×out，单位元/百万 token。
 * 数学上等价于「先求和再除以 1e6」，但这里按 dsh-whale-widget 的写法逐桶先除再乘，
 * 使 IEEE-754 结果与 DESIGN §3.5 的期望值逐位一致（0.00377088 / 0.00754176）。
 * DeepSeek 不单独收缓存写入费，缓存写入按未命中输入价计。
 * @param {{ input?: number, cacheRead?: number, cacheWrite?: number, output?: number }} buckets - token 四项。
 * @param {string} model - 模型名；未知按 Flash 价。
 * @param {number} timeMs - epoch 毫秒，用于峰谷选价。
 * @returns {number} 人民币金额。
 */
export function costOf(buckets, model, timeMs) {
  const usage = buckets && typeof buckets === 'object' ? buckets : {}
  const price = priceForModel(model)
  const column = isPeak(timeMs) ? 1 : 0
  const unit = UNIT_TOKENS
  return (
    (amount(usage.input) / unit) * price.miss[column]
    + (amount(usage.cacheRead) / unit) * price.hit[column]
    + (amount(usage.cacheWrite) / unit) * price.miss[column]
    + (amount(usage.output) / unit) * price.out[column]
  )
}

/** wire.pricing 的冻结视图（不含时间，可安全下发给客户端）。 */
const PRICING_VIEW = Object.freeze({
  currency: CURRENCY,
  unitTokens: UNIT_TOKENS,
  peakHours: PEAK_HOURS,
  weekendValley: true,
  weekendValleyFrom: WEEKEND_VALLEY_FROM,
  holidays: HOLIDAYS,
  models: MODEL_PRICES,
  fallback: FALLBACK_MODEL,
})

/**
 * 返回 wire.pricing 部分（冻结的深拷贝视图，不含时间）。
 * 客户端用它在本地按同样的规则显示「当前：高峰/空闲」与各模型价目。
 * @returns {Readonly<object>}
 */
export function pricingView() {
  return PRICING_VIEW
}

/** 价目表 + 峰谷规则的聚合常量（DESIGN §3.4 的导出形状）。 */
export const PRICING = Object.freeze({
  currency: CURRENCY,
  unitTokens: UNIT_TOKENS,
  peakHours: PEAK_HOURS,
  weekendValley: true,
  weekendValleyFrom: WEEKEND_VALLEY_FROM,
  holidays: HOLIDAYS,
  models: MODEL_PRICES,
  fallback: FALLBACK_MODEL,
})
