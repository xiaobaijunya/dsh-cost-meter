/**
 * 端到端验收脚本（无需截图，读取本机状态文件与本地会话日志）。
 *
 * 用法：
 *   const mod = await import(new URL('./tests/e2e/verify.mjs', import.meta.url))
 *   await mod.verify()
 *
 * 验收内容：
 * 1. 读 ~/.dsh/.dsh-cost-meter-status.json：host/projectionRegistered/clientActive/
 *    pillMounted/augmenterMounted/clientEntryInGraph/pillLabel/errors。
 * 2. 用 lib/pricing.js + lib/projection.js 独立回放「当前工作区最新会话」的日志，
 *    计算期望 totalTokens / totalCost / 每轮费用（与宿主内部实现同源，但独立驱动）。
 * 3. 打印对比信息；返回结构化结果（不抛错，ok 字段表示通过）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const STATUS_FILE = path.join(os.homedir(), '.dsh', '.dsh-cost-meter-status.json')
const SESSIONS_ROOT = path.join(os.homedir(), '.dsh', 'sessions')
const PLUGIN_ROOT = path.resolve(import.meta.dirname, '..', '..')

/** 读取状态文件。 */
export function readStatus() {
  try {
    return JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'))
  } catch {
    return null
  }
}

/** 解压一个 session.v4.jsonl.zstd（多帧 zstd）。 */
function readSessionEvents(file) {
  const buf = fs.readFileSync(file)
  const magic = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])
  const frames = []
  let index = 0
  while ((index = buf.indexOf(magic, index)) !== -1) {
    frames.push(index)
    index += 4
  }
  let text = ''
  if (frames.length === 0) {
    text = zlib.zstdDecompressSync(buf).toString('utf8')
  } else {
    for (let i = 0; i < frames.length; i += 1) {
      const start = frames[i]
      const end = i + 1 < frames.length ? frames[i + 1] : buf.length
      try {
        text += zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8')
      } catch {
        // 跳过损坏帧
      }
    }
  }
  return text.split('\n').filter(Boolean).map((line) => {
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  }).filter(Boolean)
}

/** 找某个工作区路径下最近的会话日志。 */
export function latestSessionLog() {
  // 只选主会话（非 subagent：header 无 parentSession/origin），并取最新 mtime 的日志。
  const slug = workspace.replace(/^[A-Za-z]:/, (match) => '--' + match.slice(0, 1))
  // 实际 slug 规则由 DSH 生成；退化为扫描所有 session 目录找最新 mtime 的日志。
  const candidates = []
  let dirs = []
  try {
    dirs = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return null
  }
  for (const dir of dirs) {
    const file = path.join(SESSIONS_ROOT, dir.name, 'session.v4.jsonl.zstd')
    try {
      const stat = fs.statSync(file)
      // 主会话判定：解压后的 header 不含 parentSession/origin === 'subagent'。
      let main = true
      try {
        const events = readSessionEvents(file)
        const header = events.find((event) => event.type === 'session')
        if (header !== undefined && (header.parentSession !== undefined || header.origin === 'subagent')) main = false
      } catch {}
      if (main) candidates.push({ file, mtimeMs: stat.mtimeMs, dir: dir.name })
    } catch {
      // ignore
    }
  }
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs)
  return candidates[0] ?? null
}

/** 独立回放日志，返回期望值。 */
export async function replayExpected(file) {
  const pricing = await import('file://' + path.join(PLUGIN_ROOT, 'lib', 'pricing.js').replace(/\\/g, '/'))
  const projection = await import('file://' + path.join(PLUGIN_ROOT, 'lib', 'projection.js').replace(/\\/g, '/'))
  const events = readSessionEvents(file)
  let state = projection.createInitialState()
  for (const event of events) state = projection.applyUsageCost(state, event)
  const view = projection.usageCostView(state)
  return { events: events.length, state, view, costOf: pricing.costOf, isPeak: pricing.isPeak }
}

/** 完整验收；返回 { ok, checks, status, expected }，不抛错。 */
export async function verify() {
  const checks = []
  const status = readStatus()
  const push = (name, ok, detail) => checks.push({ name, ok, detail })
  push('status-file', status !== null, STATUS_FILE)
  if (status !== null) {
    push('host-activated', status.host === true, status.activatedAt)
    push('projection-registered', status.projectionRegistered === true, status.projectionRegistered)
    push('client-entry-in-graph', status.clientEntryInGraph === true, status.clientEntry)
    push('client-active', status.clientActive === true, (status.clients || []).find((entry) => entry.kind === 'client-active'))
    push('usage-pill-mounted', status.pillMounted === true, status.pillLabel)
    push('turn-augmenter-mounted', status.augmenterMounted === true, (status.clients || []).find((entry) => entry.kind === 'turn-augmenter-mounted'))
    push('no-client-errors', !Array.isArray(status.errors) || status.errors.length === 0, status.errors)
  }
  const latest = latestSessionLog()
  let expected = null
  if (latest !== null) {
    try {
      expected = await replayExpected(latest.file)
      push('replay-total-tokens', Number.isSafeInteger(expected.view.total.tokens) && expected.view.total.tokens > 0, expected.view.total.tokens)
      push('replay-total-cost', expected.view.total.cost > 0, expected.view.total.cost)
    } catch (error) {
      push('replay', false, String((error && error.message) || error))
    }
  } else {
    push('session-log', false, 'no session log found')
  }
  const pill = status === null ? null : status.pillLabel
  if (typeof pill === 'string' && expected !== null) {
    const match = pill.match(/¥\s*([0-9]+(?:\.[0-9]+)?)/)
    const shown = match === null ? null : Number.parseFloat(match[1])
    if (shown !== null) {
      // 金额显示保留 2~4 位小数，允许 1% 或 0.001 元以内的显示误差（投影可能多fold了一两个事件）。
      const delta = Math.abs(shown - expected.view.total.cost)
      push('pill-cost-matches-replay', delta <= Math.max(0.001, expected.view.total.cost * 0.01), { shown, expected: expected.view.total.cost, delta })
    }
  }
  const ok = checks.every((check) => check.ok)
  return { ok, checks, status, expected: expected === null ? null : { totalTokens: expected.view.total.tokens, totalCost: expected.view.total.cost, turns: expected.view.turns, models: expected.view.models }, sessionLog: latest === null ? null : latest.file }
}

export default { verify, readStatus, replayExpected, latestSessionLog }
