/**
 * Host 自测：真实会话日志回放（DESIGN §3.5 / 任务描述）。
 *
 * 读取本机会话的 v4 JSONL+zstd 日志（多帧：按 magic 28 B5 2F FD 切帧、逐帧
 * zstd 解压），把事件流喂给 usageCost projection，并与已安装 tokenUsage 的
 * 参考实现做 token 差分对照，报告 totalTokens 与会话总费用。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { sampleUsage, usageCostProjectionDefinition as def, usageCostView } from '../../lib/projection.js'
import { costOf, isPeak } from '../../lib/pricing.js'
import {
  referenceTokenTotals,
  referenceTokenUsageApply,
  referenceTokenUsageInit,
} from './_reference.mjs'

export const meta = { name: 'replay', section: 'DESIGN §3.5 / 真实会话日志回放' }

/**
 * 可选的真实会话日志：回放用例是增强检查，在没有任何本地会话日志的环境中自动跳过。
 * 1. 环境变量 DSH_COST_LOG 指定的日志路径；
 * 2. 否则在 $DSH_HOME/sessions 下挑选最大的会话日志；
 * 3. 都找不到时返回 null，run() 返回 { skipped: true }。
 * @returns {string | null} 日志绝对路径，或 null。
 */
export function findSessionLog() {
  const explicit = process.env.DSH_COST_LOG
  if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim()
  const home = process.env.DSH_HOME || process.env.USERPROFILE || process.env.HOME
  if (typeof home !== 'string' || home.trim().length === 0) return null
  const dshHome = process.env.DSH_HOME || path.join(home.trim(), '.dsh')
  const root = path.join(dshHome, 'sessions')
  const candidates = []
  try {
    for (const workspace of fs.readdirSync(root, { withFileTypes: true })) {
      if (!workspace.isDirectory()) continue
      const dir = path.join(root, workspace.name)
      for (const session of fs.readdirSync(dir, { withFileTypes: true })) {
        if (!session.isDirectory()) continue
        const file = path.join(dir, session.name, 'session.v4.jsonl.zstd')
        try {
          const stat = fs.statSync(file)
          if (stat.size > 20000) candidates.push({ file, size: stat.size })
        } catch {}
      }
    }
  } catch {
    return null
  }
  candidates.sort((left, right) => right.size - left.size)
  return candidates.length > 0 ? candidates[0].file : null
}

/** 默认日志（无则 null；run() 会跳过）。 */
export const SESSION_LOG = findSessionLog()

/** zstd 帧 magic：0x28 0xB5 0x2F 0xFD。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/**
 * 把多帧 zstd 字节流解压成文本。
 * 逐帧调用 zstdDecompressSync：从 cursor 起找到下一个 magic 作为候选帧尾；
 * 解压失败说明该 magic 是压缩数据里的巧合字节 / 或末帧正在写入 —— 前者继续向后找，
 * 后者丢弃不完整的尾部（日志可能正在被宿主追加）。
 * @param {Buffer} buffer - 原始文件内容。
 * @returns {{ text: string, frames: number, skippedTailBytes: number }}
 */
export function decompressMultiFrame(buffer) {
  const starts = []
  let searchFrom = 0
  while (true) {
    const at = buffer.indexOf(ZSTD_MAGIC, searchFrom)
    if (at < 0) break
    starts.push(at)
    searchFrom = at + ZSTD_MAGIC.length
  }
  assert.ok(starts.length > 0, '日志里应至少有一个 zstd 帧')
  const pieces = []
  let frames = 0
  let cursor = starts[0]
  let skippedTailBytes = 0
  let boundaryIndex = 0
  while (boundaryIndex < starts.length) {
    let decoded = null
    let nextBoundary = -1
    for (let index = boundaryIndex + 1; index <= starts.length; index += 1) {
      const end = index < starts.length ? starts[index] : buffer.length
      try {
        decoded = zlib.zstdDecompressSync(buffer.subarray(cursor, end))
        nextBoundary = index
        break
      } catch {
        // 该候选边界不是帧尾（magic 巧合或末帧不完整），继续找下一个候选。
      }
    }
    if (decoded === null) {
      // 找不到可用帧尾：剩余字节是不完整的尾部（日志正在追加），丢弃。
      skippedTailBytes = buffer.length - cursor
      break
    }
    pieces.push(decoded)
    frames += 1
    if (nextBoundary >= starts.length) break
    cursor = starts[nextBoundary]
    boundaryIndex = nextBoundary
  }
  return { text: Buffer.concat(pieces).toString('utf8'), frames, skippedTailBytes }
}

/**
 * 读取并解析会话日志事件（跳过末尾可能写到一半的行）。
 * @param {string} [logPath]
 * @returns {{ events: object[], frames: number, bytes: number, skippedTailBytes: number }}
 */
export function readSessionEvents(logPath = SESSION_LOG) {
  const buffer = fs.readFileSync(logPath)
  const { text, frames, skippedTailBytes } = decompressMultiFrame(buffer)
  const lines = text.split(/\r?\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  const events = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim().length === 0) continue
    try {
      events.push(JSON.parse(line))
    } catch (error) {
      // 只容忍末尾的残行（正在写入的日志）；中间的坏行是真问题。
      if (index === lines.length - 1) break
      throw new Error('session log line ' + String(index + 1) + ' is not valid JSON: ' + String(error && error.message))
    }
  }
  return { events, frames, bytes: buffer.length, skippedTailBytes }
}

/** 把 attempt 事件的 usage 改写成 tokenUsage 参考实现能读懂的形状（它只从 stream 采样 attempt）。 */
function toReferenceEvent(event) {
  if (event.type === 'assistant/attempt'
    && !Array.isArray(event.data.stream)
    && event.data.usage !== null && typeof event.data.usage === 'object') {
    return {
      ...event,
      data: {
        ...event.data,
        stream: [{ type: 'chunk', time: event.time, chunk: { type: 'usage', usage: event.data.usage } }],
      },
    }
  }
  return event
}

/** 事件是否是「usage 事件」（本插件会处理的两类）。 */
function isUsageEvent(event) {
  return event.type === 'assistant/message' || event.type === 'assistant/attempt'
}

/** 从 usage 事件里取模型名（与 projection 的规则一致；attempt 用 lastModel，由调用方处理）。 */
function messageModel(event) {
  const source = event.data.message && event.data.message.source
  return source && typeof source.model === 'string' && source.model.length > 0 ? source.model : 'deepseek-flash'
}

export async function run() {
  if (SESSION_LOG === null) {
    return { skipped: true, reason: 'no local DSH session log found (set DSH_COST_LOG to replay one)' }
  }
  const logPath = SESSION_LOG
  const { events, frames, bytes, skippedTailBytes } = readSessionEvents(logPath)
  assert.ok(bytes > 0)
  assert.ok(frames > 1, 'v4 日志应为多帧 zstd（实测 ' + String(frames) + ' 帧）')
  assert.ok(events.length > 50, '会话日志事件数过少: ' + String(events.length))
  assert.equal(events[0].type, 'session')
  assert.equal(events[0].version, 4)

  // 事件 seq 连续（真实 v4 日志的完整性检查；session 头没有 seq）。
  let expectedSeq = 0
  for (const event of events) {
    if (typeof event.seq !== 'number') continue
    assert.equal(event.seq, expectedSeq, '事件 seq 应连续（seq=' + String(expectedSeq) + '）')
    expectedSeq += 1
  }

  const usageEvents = events.filter(isUsageEvent)
  const messages = events.filter((event) => event.type === 'assistant/message')
  const attempts = events.filter((event) => event.type === 'assistant/attempt')
  const retries = events.filter((event) => event.type === 'llm/retry-started')
  assert.ok(messages.length > 0, '日志里应至少有 assistant/message')
  assert.equal(usageEvents.length, messages.length + attempts.length)
  // 每个 step 至多一条 assistant/message（DSH 一步只结算一次成功响应）。
  const messageSlots = new Set(messages.map((event) => String(event.data.turn) + '/' + String(event.data.step)))
  assert.equal(messageSlots.size, messages.length, '每个 (turn,step) 至多一条 assistant/message')

  // ---------- 回放 ----------
  let state = def.init()
  for (const event of events) state = def.apply(state, event)

  // ---------- 与已安装 tokenUsage projection 的 token 差分对照 ----------
  let reference = referenceTokenUsageInit()
  for (const event of events) reference = referenceTokenUsageApply(reference, toReferenceEvent(event))
  const expectedTokens = referenceTokenTotals(reference)
  assert.deepEqual(
    {
      input: state.total.input,
      cacheRead: state.total.cacheRead,
      cacheWrite: state.total.cacheWrite,
      output: state.total.output,
    },
    expectedTokens,
    '回放的 token 四项必须与 dsh-token-meter tokenUsage projection 完全一致',
  )

  const totalTokens = state.total.input + state.total.cacheRead + state.total.cacheWrite + state.total.output
  assert.ok(totalTokens > 0)

  // ---------- 独立核对：每个 step 的最后一次 usage 之和 ----------
  const slots = new Map()
  for (const event of usageEvents) {
    const sample = sampleUsage(event)
    if (sample === null) continue
    const key = String(event.data.turn) + '/' + String(event.data.step)
    slots.set(key, { event, sample })
  }
  if (retries.length === 0) {
    const expectedSum = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    for (const { sample } of slots.values()) {
      expectedSum.input += sample.input
      expectedSum.cacheRead += sample.cacheRead
      expectedSum.cacheWrite += sample.cacheWrite
      expectedSum.output += sample.output
    }
    assert.equal(state.total.input, expectedSum.input, 'total.input 应等于各 step 最终 usage 之和')
    assert.equal(state.total.cacheRead, expectedSum.cacheRead)
    assert.equal(state.total.cacheWrite, expectedSum.cacheWrite)
    assert.equal(state.total.output, expectedSum.output)
    assert.equal(totalTokens, expectedSum.input + expectedSum.cacheRead + expectedSum.cacheWrite + expectedSum.output)
  }

  // ---------- 独立核对：总费用 ----------
  // 投影按事件顺序「减去旧样本、加入新样本」累计；这里按 slot 最后样本重新加总，
  // 无重试/无重复 slot 时两种顺序的浮点结果一致。
  const noReplacement = retries.length === 0 && slots.size === usageEvents.length
  let expectedCost = 0
  let peakEvents = 0
  let valleyEvents = 0
  let lastModelSeen = null
  for (const event of usageEvents) {
    const sample = sampleUsage(event)
    if (sample === null) continue
    const model = event.type === 'assistant/message' ? messageModel(event) : (lastModelSeen === null ? 'deepseek-flash' : lastModelSeen)
    if (event.type === 'assistant/message') lastModelSeen = model
    if (isPeak(event.time)) peakEvents += 1
    else valleyEvents += 1
    if (!noReplacement) continue
    expectedCost += costOf(sample, model, event.time)
  }
  if (noReplacement) {
    assert.equal(state.total.cost, expectedCost, '总费用应等于各 step 最终用量的费用之和')
  } else {
    assert.ok(Math.abs(state.total.cost - expectedCost) < 1e-9, '总费用与独立估算的偏差应在容差内')
  }

  // ---------- wire view 检查 ----------
  const view = usageCostView(state)
  assert.equal(view.v, 1)
  assert.equal(view.currency, 'CNY')
  assert.equal(view.total.tokens, totalTokens)
  assert.equal(view.total.cost, state.total.cost)
  assert.ok(view.turns.length > 0)
  for (let index = 1; index < view.turns.length; index += 1) {
    assert.ok(view.turns[index - 1].turn < view.turns[index].turn, 'turns 必须按 turn 升序')
  }
  for (let index = 1; index < view.models.length; index += 1) {
    assert.ok(view.models[index - 1].cost >= view.models[index].cost, 'models 必须按 cost 降序')
  }
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view, 'wire view 必须是纯 JSON')
  assert.deepEqual(JSON.parse(JSON.stringify(state)), state, 'projection state 必须是纯 JSON')

  // 回放确定性：再折一遍得到完全相同的状态（updatedAt 也来自事件时间，因此逐位相同）。
  let replayAgain = def.init()
  for (const event of events) replayAgain = def.apply(replayAgain, event)
  assert.deepEqual(replayAgain, state, '同一日志回放两次必须得到完全相同的状态')

  // 值得关注的模型（当前会话只用了 deepseek-flash）。
  const models = view.models.map((entry) => entry.model)
  assert.deepEqual(models, [...new Set(models)], 'models 不应重复')
  assert.equal(state.lastModel === null || typeof state.lastModel === 'string', true)
  assert.equal(typeof state.updatedAt, 'number')

  return {
    logPath,
    logBytes: bytes,
    frames,
    skippedTailBytes,
    events: events.length,
    assistantMessages: messages.length,
    attempts: attempts.length,
    retries: retries.length,
    slots: slots.size,
    totalTokens,
    totalInputTokens: state.total.input,
    totalCacheReadTokens: state.total.cacheRead,
    totalCacheWriteTokens: state.total.cacheWrite,
    totalOutputTokens: state.total.output,
    totalCostCny: state.total.cost,
    turnCount: view.turns.length,
    peakEvents,
    valleyEvents,
    models: view.models,
    lastModel: state.lastModel,
    last: state.last,
    updatedAt: state.updatedAt,
  }
}

export default run
