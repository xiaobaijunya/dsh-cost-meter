/**
 * dsh-cost-meter — 子智能体（subagent）费用统计（DESIGN 追加需求 2026-11-04）。
 *
 * 主会话的 usageCost 投影只折叠「本会话」事件；子智能体在自己的 Session 中运行，
 * 费用不会进入主会话投影。这里提供按需聚合：扫描 $DSH_HOME/sessions 下的会话日志，
 * 通过 session header 的 parentSession 关系找出某会话的全部后代，并用同一套
 * usageCost fold + 价目规则计算每个子智能体的费用。
 *
 * 约束：只读用户 DSH 会话目录，不写任何会话/日志；结果有 mtime+size 缓存；
 * 任何异常都不外抛（路由层统一转 JSON 错误）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { applyUsageCost, createInitialState, usageCostView } from './projection.js'

/** 子智能体费用路由。 */
export const SUBAGENTS_ROUTE = '/dsh-cost-meter/subagents'

/** zstd 帧魔数。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 解压缓存上限（防止长会话无限增长）。 */
const MAX_CACHE_ENTRIES = 512

/** 结果缓存：file -> { mtimeMs, size, result }（header 与费用分别缓存）。 */
const headerCache = new Map()
const costCache = new Map()

/** 读取 $DSH_HOME（与 status.js 相同的解析规则）。 */
function dshHome() {
  try {
    const configured = process.env ? process.env.DSH_HOME : undefined
    if (typeof configured === 'string' && configured.trim().length > 0) return configured
  } catch {}
  try {
    return path.join(os.homedir(), '.dsh')
  } catch {
    return ''
  }
}

/** Session 日志根目录；无法确定时返回空串。 */
export function sessionsRoot() {
  const home = dshHome()
  return home.length > 0 ? path.join(home, 'sessions') : ''
}

/** 从 zstd 多帧文件里只解压第一帧（用于廉价读取 session header）。 */
function readFirstFrame(file) {
  const buf = fs.readFileSync(file)
  if (buf.length === 0) return ''
  if (buf.indexOf(ZSTD_MAGIC, 0) !== 0) {
    try { return zlib.zstdDecompressSync(buf).toString('utf8') } catch { return '' }
  }
  const next = buf.indexOf(ZSTD_MAGIC, 4)
  const slice = next > 0 ? buf.subarray(0, next) : buf
  try {
    return zlib.zstdDecompressSync(slice).toString('utf8')
  } catch {
    return ''
  }
}

/** 解压整个多帧 zstd 日志为事件数组；损坏帧跳过。 */
function readEvents(file) {
  const buf = fs.readFileSync(file)
  if (buf.length === 0) return []
  if (buf.indexOf(ZSTD_MAGIC, 0) !== 0) {
    try { return parseLines(zlib.zstdDecompressSync(buf).toString('utf8')) } catch { return [] }
  }
  const frames = []
  let index = 0
  while ((index = buf.indexOf(ZSTD_MAGIC, index)) !== -1) {
    frames.push(index)
    index += 4
  }
  let text = ''
  for (let i = 0; i < frames.length; i += 1) {
    const start = frames[i]
    const end = i + 1 < frames.length ? frames[i + 1] : buf.length
    try { text += zlib.zstdDecompressSync(buf.subarray(start, end)).toString('utf8') } catch {}
  }
  return parseLines(text)
}

/** 逐行 JSON 解析（跳过损坏行）。 */
function parseLines(text) {
  const events = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed !== null && typeof parsed === 'object') events.push(parsed)
    } catch {}
  }
  return events
}

/** 缓存写入并做容量裁剪（Map 迭代顺序即插入顺序）。 */
function cacheSet(cache, key, value) {
  cache.set(key, value)
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

/**
 * 扫描全部会话日志的轻量索引：id -> { id, parentSession, createdAt, delegationDepth, origin, file }.
 * 只解压每个日志的第一帧（header），并对 mtime+size 做缓存。
 * @returns {Map<string, object>}
 */
export function scanSessionIndex() {
  const index = new Map()
  const root = sessionsRoot()
  if (root.length === 0) return index
  let workspaces = []
  try { workspaces = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()) } catch { return index }
  for (const workspace of workspaces) {
    const workspaceDir = path.join(root, workspace.name)
    let children = []
    try { children = fs.readdirSync(workspaceDir, { withFileTypes: true }).filter(entry => entry.isDirectory()) } catch { continue }
    for (const child of children) {
      const file = path.join(workspaceDir, child.name, 'session.v4.jsonl.zstd')
      try {
        const stat = fs.statSync(file)
        const cached = headerCache.get(file)
        if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
          index.set(cached.header.id, cached.header)
          continue
        }
        const text = readFirstFrame(file)
        let header = null
        for (const line of text.split('\n')) {
          if (line.trim().length === 0) continue
          try {
            const parsed = JSON.parse(line)
            if (parsed !== null && parsed.type === 'session' && typeof parsed.id === 'string') { header = parsed; break }
          } catch {}
        }
        if (header === null) continue
        const record = {
          id: header.id,
          parentSession: typeof header.parentSession === 'string' ? header.parentSession : undefined,
          createdAt: typeof header.createdAt === 'number' ? header.createdAt : 0,
          delegationDepth: typeof header.delegationDepth === 'number' ? header.delegationDepth : 0,
          origin: header.origin,
          agentPreset: header.agentPreset,
          file,
        }
        cacheSet(headerCache, file, { mtimeMs: stat.mtimeMs, size: stat.size, header: record })
        index.set(record.id, record)
      } catch {}
    }
  }
  return index
}

/** 从子会话自己的日志里读取 subagent/descriptor 的 label/mode（失败返回 null）。 */
function readDescriptor(file) {
  try {
    const events = readEvents(file)
    for (const event of events) {
      if (event.type !== 'subagent/descriptor') continue
      const data = event.data !== null && typeof event.data === 'object' ? event.data : {}
      return {
        label: typeof data.label === 'string' ? data.label : null,
        mode: typeof data.mode === 'string' ? data.mode : null,
        model: typeof data.agentModel === 'string' ? data.agentModel : null,
      }
    }
  } catch {}
  return null
}

/**
 * 折叠一个会话日志的费用（复用 usageCost 投影 + 价目）。
 * @param {string} file - session.v4.jsonl.zstd 绝对路径。
 * @returns {{ cost: number, tokens: number, input: number, cacheRead: number, output: number, turns: number }}
 */
export function foldSessionCost(file) {
  try {
    const stat = fs.statSync(file)
    const cached = costCache.get(file)
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.result
    const events = readEvents(file)
    let state = createInitialState()
    for (const event of events) state = applyUsageCost(state, event)
    const view = usageCostView(state)
    const result = {
      cost: view.total.cost,
      tokens: view.total.tokens,
      input: view.total.input,
      cacheRead: view.total.cacheRead,
      output: view.total.output,
      turns: view.turns.length,
    }
    cacheSet(costCache, file, { mtimeMs: stat.mtimeMs, size: stat.size, result })
    return result
  } catch {
    return { cost: 0, tokens: 0, input: 0, cacheRead: 0, output: 0, turns: 0 }
  }
}

/** 截断展示文本。 */
function clampText(value, maxLength) {
  if (typeof value !== 'string') return ''
  return value.length > maxLength ? value.slice(0, maxLength) + '…' : value
}

/**
 * 收集某会话全部后代子智能体的费用（按 BFS 顺序，直接子级在前）。
 * @param {string} rootSessionId - 主会话 id。
 * @returns {{ sessionId: string, children: object[], subtotal: object, scannedAt: number }}
 */
export function collectSubagentCosts(rootSessionId) {
  const index = scanSessionIndex()
  const children = []
  const queue = [{ id: rootSessionId, depth: 0 }]
  const seen = new Set([rootSessionId])
  while (queue.length > 0) {
    const current = queue.shift()
    for (const record of index.values()) {
      if (record.parentSession !== current.id) continue
      if (seen.has(record.id)) continue
      seen.add(record.id)
      const cost = foldSessionCost(record.file)
      const descriptor = readDescriptor(record.file)
      children.push({
        id: record.id,
        parentSession: record.parentSession,
        depth: current.depth + 1,
        createdAt: record.createdAt,
        label: clampText(descriptor !== null && descriptor.label !== null ? descriptor.label : record.id, 120),
        mode: descriptor !== null ? descriptor.mode : null,
        model: descriptor !== null ? descriptor.model : null,
        cost: cost.cost,
        tokens: cost.tokens,
        input: cost.input,
        cacheRead: cost.cacheRead,
        output: cost.output,
        turns: cost.turns,
      })
      queue.push({ id: record.id, depth: current.depth + 1 })
    }
  }
  children.sort((left, right) => left.createdAt - right.createdAt)
  let subtotalCost = 0
  let subtotalTokens = 0
  for (const child of children) {
    subtotalCost += child.cost
    subtotalTokens += child.tokens
  }
  return {
    sessionId: rootSessionId,
    children,
    subtotal: { cost: subtotalCost, tokens: subtotalTokens },
    scannedAt: Date.now(),
  }
}

/** 读取查询参数 sessionId（兼容 req.url 无 query 的情况）。 */
function querySessionId(req) {
  try {
    const url = typeof req.url === 'string' ? req.url : ''
    const query = url.indexOf('?')
    if (query < 0) return ''
    const params = new URLSearchParams(url.slice(query + 1))
    const sessionId = params.get('sessionId')
    return typeof sessionId === 'string' ? sessionId : ''
  } catch {
    return ''
  }
}

/** 发送 JSON 响应（异常吞掉）。 */
function sendJson(res, statusCode, payload) {
  try {
    res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(payload))
  } catch {}
}

/**
 * 构造 /dsh-cost-meter/subagents 的 handler：GET ?sessionId=xxx 返回后代费用。
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function createSubagentHandler() {
  return async function subagentHandler(req, res) {
    try {
      const method = String(req !== null && req !== undefined && req.method ? req.method : 'GET').toUpperCase()
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      const sessionId = querySessionId(req)
      if (sessionId.length === 0) {
        sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        return
      }
      const result = collectSubagentCosts(sessionId)
      sendJson(res, 200, { ok: true, ...result })
    } catch (error) {
      try { console.warn('[dsh-cost-meter] subagent aggregation failed :: ' + String(error)) } catch {}
      sendJson(res, 500, { ok: false, error: 'subagent aggregation failed' })
    }
  }
}
