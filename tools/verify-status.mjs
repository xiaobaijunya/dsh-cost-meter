/**
 * dsh-cost-meter 验证脚本
 *
 * 用途：在 run_code（或普通 Node）里直接 import 并调用，打印一份 JSON 摘要：
 *   - 读取 Host 验证状态文件：$DSH_HOME/.dsh-cost-meter-status.json
 *   - 可选 HTTP 探针：http://127.0.0.1:2835/dsh-cost-meter/status（3s 超时）
 *   - 汇总成 host / client / 界面三个层面的验收结论
 *
 * 设计约束：
 *   - 绝不抛错（所有路径 try/catch，导出 main() 永远 resolve）。
 *   - 只读文件；不写任何东西（状态文件由 host 插件自己写）。
 *   - 不依赖 npm 包，只用 node: 内置模块。
 *
 * 用法：
 *   const { main } = await import(new URL('./tools/verify-status.mjs', import.meta.url))
 *   await main()                       // 打印 JSON 摘要
 *   // 或：const summary = await verifyStatus({ fetchProbe: false })
 */                       // 打印 JSON 摘要
 *   // 或：const summary = await verifyStatus({ fetchProbe: false })
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** Host HTTP 地址（Web GUI / 状态路由）。 */
export const HOST_URL = 'http://127.0.0.1:2835'

/** 状态路由路径。 */
export const STATUS_ROUTE = '/dsh-cost-meter/status'

/** HTTP 探针超时（毫秒）。 */
export const FETCH_TIMEOUT_MS = 3000

/** DSH_HOME：环境变量优先，缺省 ~/.dsh。 */
export function dshHome() {
  try {
    const configured = process.env?.DSH_HOME
    if (typeof configured === 'string' && configured.length > 0) return configured
  } catch {}
  try {
    const home = os.homedir()
    if (typeof home === 'string' && home.length > 0) return path.join(home, '.dsh')
  } catch {}
  return ''
}

/** 状态文件绝对路径。 */
export function statusFilePath() {
  const home = dshHome()
  return home.length > 0 ? path.join(home, '.dsh-cost-meter-status.json') : ''
}

/** 读 JSON 文件；任何错误返回 { ok:false, error }，不抛。 */
function readJsonFile(file) {
  if (!file) return { ok: false, error: 'status path unavailable' }
  try {
    const text = fs.readFileSync(file, 'utf8')
    const value = JSON.parse(text)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, error: 'status file is not a JSON object' }
    }
    return { ok: true, value }
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    return { ok: false, error: (code ? code + ': ' : '') + String(error && error.message ? error.message : error) }
  }
}

/** 有上限的字符串/布尔/数字清洗，避免把巨量 UA/错误原样回显。 */
function safe(value, maxLength = 512) {
  try {
    if (value === undefined || value === null) return null
    if (typeof value === 'number' || typeof value === 'boolean') return value
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    return typeof text === 'string' && text.length > maxLength ? text.slice(0, maxLength) : text
  } catch {
    return null
  }
}

/** 汇总状态文件里的 Host/Client 事实。 */
function summarizeStatus(raw) {
  const clients = Array.isArray(raw.clients) ? raw.clients : []
  const errors = Array.isArray(raw.errors) ? raw.errors : []
  return {
    host: raw.host === true,
    activatedAt: typeof raw.activatedAt === 'number' ? raw.activatedAt : null,
    projectionRegistered: raw.projectionRegistered === true,
    clientEntryInGraph: raw.clientEntryInGraph === true,
    clientEntry: raw.clientEntry && typeof raw.clientEntry === 'object'
      ? { url: safe(raw.clientEntry.url, 512), rev: safe(raw.clientEntry.rev, 128) }
      : null,
    clientActive: raw.clientActive === true,
    pillMounted: raw.pillMounted === true,
    augmenterMounted: raw.augmenterMounted === true,
    pillLabel: safe(raw.pillLabel, 256),
    lastClientEventAt: typeof raw.lastClientEventAt === 'number' ? raw.lastClientEventAt : null,
    clientsCount: clients.length,
    clients: clients.slice(-5).map((entry) => ({
      at: entry && typeof entry.at === 'number' ? entry.at : null,
      kind: safe(entry && entry.kind, 80),
      href: safe(entry && entry.href, 300),
      version: safe(entry && entry.version, 64),
      label: safe(entry && entry.label, 200),
    })),
    errorsCount: errors.length,
    errors: errors.slice(-3).map((item) => safe(item, 300)),
  }
}

/** 带 3s 超时的 HTTP 探针；返回结构化结果，不抛。 */
async function fetchStatus(timeoutMs = FETCH_TIMEOUT_MS) {
  const url = HOST_URL + STATUS_ROUTE
  const result = { url, attempted: true, status: null, ok: false, kind: 'error', body: null, error: null }
  let controller
  let timer
  try {
    controller = new AbortController()
    timer = setTimeout(() => { try { controller.abort() } catch {} }, timeoutMs)
    const response = await fetch(url, { method: 'GET', signal: controller.signal, headers: { accept: 'application/json' } })
    result.status = response.status
    let text = ''
    try { text = await response.text() } catch (error) { result.error = 'body read failed: ' + String(error?.message || error) }
    if (text.length > 0) {
      try {
        const parsed = JSON.parse(text)
        result.body = parsed && typeof parsed === 'object'
          ? { ok: parsed.ok === true, host: parsed.host === true, projectionRegistered: parsed.projectionRegistered === true }
          : null
      } catch {
        result.body = { raw: safe(text, 200) }
      }
    }
    if (response.status === 200) { result.ok = true; result.kind = 'registered-and-open' }
    else if (response.status === 401 || response.status === 403) { result.kind = 'registered-but-fenced' }
    else if (response.status === 404) { result.kind = 'not-registered' }
    else { result.kind = 'http-' + String(response.status) }
    return result
  } catch (error) {
    const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
    const message = String(error && error.message ? error.message : error)
    if (name === 'AbortError') { result.kind = 'timeout'; result.error = 'timed out after ' + String(timeoutMs) + 'ms (host may not be listening)' }
    else { result.kind = 'unreachable'; result.error = safe(message, 300) }
    return result
  } finally {
    if (timer !== undefined) { try { clearTimeout(timer) } catch {} }
  }
}

/** 由所有事实推导验收结论。 */
function verdictOf(status, http) {
  try {
    if (status && status.host) {
      const clientOk = status.clientActive
      const uiOk = status.pillMounted && status.augmenterMounted
      if (clientOk && uiOk && status.projectionRegistered) return 'fully-active'
      if (clientOk && status.projectionRegistered) return 'active-with-partial-ui-evidence'
      if (status.projectionRegistered) return 'host-active-client-pending'
      return 'host-active-projection-pending'
    }
    if (http && http.ok) return 'route-only'
    if (http && http.kind === 'registered-but-fenced') return 'route-only-fenced'
    if (http && http.kind === 'not-registered') return 'not-installed'
    if (http && (http.kind === 'unreachable' || http.kind === 'timeout')) return 'host-unreachable'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

/**
 * 收集验证事实并返回摘要（永不 reject）。
 * @param {{ fetchProbe?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<object>}
 */
export async function verifyStatus(options = {}) {
  const fetchProbe = options.fetchProbe !== false
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0 ? options.timeoutMs : FETCH_TIMEOUT_MS
  const summary = {
    checkedAt: new Date().toISOString(),
    hostUrl: HOST_URL,
    statusFile: { path: '', exists: false, parseOk: false, error: null },
    status: null,
    http: { attempted: false, url: HOST_URL + STATUS_ROUTE },
    verdict: 'unknown',
    notes: [],
  }
  try {
    const file = statusFilePath()
    summary.statusFile.path = file
    try { summary.statusFile.exists = file.length > 0 && fs.existsSync(file) } catch { summary.statusFile.exists = false }
    const read = readJsonFile(file)
    summary.statusFile.parseOk = read.ok === true
    summary.statusFile.error = read.ok ? null : safe(read.error, 300)
    if (read.ok) summary.status = summarizeStatus(read.value)
  } catch (error) {
    summary.statusFile.error = safe(String(error && error.message ? error.message : error), 300)
  }
  try {
    if (fetchProbe) {
      summary.http = await fetchStatus(timeoutMs)
    } else {
      summary.notes.push('HTTP probe skipped (fetchProbe=false)')
    }
  } catch (error) {
    summary.http = { attempted: true, url: HOST_URL + STATUS_ROUTE, kind: 'error', error: safe(String(error), 300) }
  }
  try { summary.verdict = verdictOf(summary.status, summary.http) } catch { summary.verdict = 'unknown' }
  try {
    if (summary.verdict === 'not-installed' || summary.verdict === 'host-unreachable' || summary.verdict === 'unknown') {
      summary.notes.push('未检测到插件：确认 profile patch 已追加 insert 行、应用在运行、端口为 2835（见 tools/INSTALL.md）。')
    }
    if (summary.status && summary.status.projectionRegistered === false) {
      summary.notes.push('host 已激活但 projection 未注册：sessionProjections 服务缺失或 register 抛错，查 DSH 日志。')
    }
    if (summary.status && summary.status.clientEntryInGraph === false) {
      summary.notes.push('host 已激活但 client bundle 不在 boot graph：检查 package.json 的 dsh.client / exports["./client"]。')
    }
    if (summary.status && summary.status.clientEntryInGraph === true && summary.status.clientActive === false) {
      summary.notes.push('client bundle 已进 graph 但页面未 POST client-active：刷新页面或看浏览器控制台错误。')
    }
    if (summary.http && summary.http.kind === 'registered-but-fenced' && summary.status && summary.status.host) {
      summary.notes.push('HTTP 探针被认证栅栏拦截（401/403），但状态文件证明 host 侧已注册，可继续验收。')
    }
    if (summary.status && summary.status.errorsCount > 0) {
      summary.notes.push('状态文件里有 client 上报错误（见 status.errors），优先排查这些。')
    }
  } catch {}
  return summary
}

/**
 * 打印 JSON 摘要并返回它；永不抛错。
 * @param {{ fetchProbe?: boolean, timeoutMs?: number }} [options]
 * @returns {Promise<object>}
 */
export async function main(options = {}) {
  let summary
  try {
    summary = await verifyStatus(options)
  } catch (error) {
    summary = { checkedAt: new Date().toISOString(), verdict: 'unknown', error: String(error), notes: ['verifyStatus itself failed unexpectedly'] }
  }
  try { console.log(JSON.stringify(summary, null, 2)) } catch (error) { try { console.log(String(error)) } catch {} }
  return summary
}

// 直接 node 运行本文件时自动执行（被 run_code import 时不会）。
try {
  const entry = process.argv && process.argv[1] ? process.argv[1] : ''
  if (entry) {
    const { pathToFileURL } = await import('node:url')
    if (pathToFileURL(path.resolve(entry)).href === import.meta.url) await main()
  }
} catch {}
