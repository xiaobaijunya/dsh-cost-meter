/**
 * dsh-cost-meter — Host 验证状态文件 + HTTP 状态路由（DESIGN §3.2 / §3.6 / §5.1）。
 *
 * 职责：
 * 1. 把 Host/Client 的激活与诊断事实写进 `$DSH_HOME/.dsh-cost-meter-status.json`，
 *    供无法截图时做验收（维护者 在 run_code 里直接读文件）。
 * 2. 提供 `/dsh-cost-meter/status` 路由：
 *    - GET 返回当前状态 JSON；
 *    - POST 接收 Client 诊断事件（client-active / usage-pill-mounted /
 *      turn-augmenter-mounted 等任意 kind），追加到 clients 并更新对应字段。
 *
 * 容错红线（DESIGN §3.1 / §6）：所有 IO 与请求处理都只 console.warn，绝不抛错、
 * 绝不产生未处理的 Promise rejection，也绝不写 DSH 安装目录。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 状态文件名（放在 $DSH_HOME 根下）。 */
export const STATUS_FILE_NAME = '.dsh-cost-meter-status.json'

/** Host 侧验证路由。 */
export const STATUS_ROUTE = '/dsh-cost-meter/status'

/** clients 列表最多保留的条数（最近 N 条）。 */
export const MAX_CLIENTS = 20

/** 顶层 errors 列表最多保留的条数。 */
export const MAX_ERRORS = 50

/** POST body 上限（字节）。 */
export const MAX_BODY_BYTES = 8 * 1024

/** POST body 读取超时（毫秒）。 */
export const BODY_TIMEOUT_MS = 2000

/**
 * 统一的警告输出：任何情况下都不抛错。
 * @param {string} message - 日志正文。
 * @param {unknown} [error] - 可选异常。
 */
export function warn(message, error) {
  try {
    const detail = error === undefined || error === null
      ? ''
      : ' :: ' + (error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error))
    console.warn('[dsh-cost-meter] ' + String(message) + detail)
  } catch {
    // ignore
  }
}

/**
 * 展开 DSH 支持的 ~ / ~/ / ~\ 前缀（与 @deepseek-ai/dsh-home-paths 的 expandHomePath 一致）。
 * @param {string} value - 可能是 ~ 开头的路径。
 * @returns {string}
 */
function expandHome(value) {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(os.homedir(), value.slice(2))
  return value
}

/**
 * 解析 $DSH_HOME（缺省 %USERPROFILE%/.dsh）；读不到返回空串。
 * 优先级与 DSH 自己的 resolveDshHome 一致：$DSH_HOME（空白视为未设置）→ ~/.dsh。
 * @returns {string}
 */
export function dshHome() {
  try {
    const configured = process.env ? process.env.DSH_HOME : undefined
    if (typeof configured === 'string' && configured.trim().length > 0) {
      return path.resolve(expandHome(configured))
    }
  } catch {
    // ignore
  }
  try {
    const home = os.homedir()
    if (typeof home === 'string' && home.length > 0) return path.join(home, '.dsh')
  } catch {
    // ignore
  }
  return ''
}

/**
 * 状态文件绝对路径；无法确定 $DSH_HOME 时返回空串（调用方跳过写入）。
 * @returns {string}
 */
export function statusFilePath() {
  const home = dshHome()
  return home.length > 0 ? path.join(home, STATUS_FILE_NAME) : ''
}

/** 一个单调递增的临时文件名后缀，避免热重载/多实例并发写同一个 .tmp。 */
let tmpSeq = 0

/**
 * 原子写：先写 <file>.<pid>.<seq>.tmp，再 rename 覆盖目标。
 * 任何异常都只 warn，返回 false。
 * @param {string} file - 目标文件绝对路径。
 * @param {string} text - 文件内容（UTF-8）。
 * @returns {boolean} 是否写入成功。
 */
function atomicWriteFile(file, text) {
  if (typeof file !== 'string' || file.length === 0) return false
  const tmpFile = file + '.' + String(process.pid) + '.' + String(++tmpSeq) + '.tmp'
  try {
    const dir = path.dirname(file)
    if (dir && dir !== '.' && !fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(tmpFile, text, 'utf8')
    fs.renameSync(tmpFile, file)
    return true
  } catch (error) {
    warn('failed to write status file ' + file, error)
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
    } catch {
      // ignore
    }
    return false
  }
}

/**
 * 读取状态文件（只读；供验证脚本/测试使用）。读不到或 JSON 非法返回 null。
 * @returns {object | null}
 */
export function readStatusFile() {
  const file = statusFilePath()
  if (file.length === 0) return null
  try {
    const text = fs.readFileSync(file, 'utf8')
    const value = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/** 初始状态（纯 JSON）。 */
function initialState(activatedAt) {
  return {
    host: true,
    activatedAt,
    projectionRegistered: false,
    clientEntry: null,
    clientEntryInGraph: false,
    lastClientEventAt: null,
    clientActive: false,
    pillMounted: false,
    probe: null,
    augmenterMounted: false,
    pillLabel: null,
    clients: [],
    errors: [],
  }
}

/** 截断字符串并保证是 string 类型。 */
function boundedString(value, maxLength) {
  if (typeof value !== 'string') return undefined
  return value.length > maxLength ? value.slice(0, maxLength) : value
}

/** 把 POST body 里允许出现在 clients 条目里的字段清洗出来。 */
function cleanClientEntry(body, at) {
  const entry = { at, kind: 'unknown' }
  if (typeof body.kind === 'string' && body.kind.length > 0) entry.kind = body.kind.slice(0, 80)
  const href = boundedString(body.href, 2048)
  if (href !== undefined) entry.href = href
  const ua = boundedString(body.ua !== undefined ? body.ua : body.userAgent, 2048)
  if (ua !== undefined) entry.ua = ua
  const version = boundedString(body.version, 64)
  if (version !== undefined) entry.version = version
  const label = boundedString(body.label, 512)
  if (label !== undefined) entry.label = label
  if (typeof body.hasUsageCost === 'boolean') entry.hasUsageCost = body.hasUsageCost
  if (typeof body.hasTokenUsage === 'boolean') entry.hasTokenUsage = body.hasTokenUsage
  if (typeof body.hasCost === 'boolean') entry.hasCost = body.hasCost
  if (typeof body.turn === 'number' && Number.isSafeInteger(body.turn) && body.turn >= 0) entry.turn = body.turn
  if (Array.isArray(body.registrations)) {
    const registrations = []
    for (const item of body.registrations) {
      if (typeof item !== 'string') continue
      registrations.push(item.slice(0, 200))
      if (registrations.length >= 100) break
    }
    if (registrations.length > 0) entry.registrations = registrations
  }
  const errors = []
  if (Array.isArray(body.errors)) {
    for (const item of body.errors) {
      if (typeof item !== 'string' || item.length === 0) continue
      errors.push(item.slice(0, 1000))
      if (errors.length >= 20) break
    }
  }
  if (errors.length > 0) entry.errors = errors
  // 诊断字段：把 body 里剩余的标量字段原样带上（dom-probe 的计数等）。
  try {
    let extraCount = 0
    for (const key of Object.keys(body)) {
      if (extraCount >= 24) break
      if (key === 'kind' || key === 'href' || key === 'ua' || key === 'userAgent' || key === 'version') continue
      if (key === 'label' || key === 'hasCost' || key === 'hasUsageCost' || key === 'hasTokenUsage' || key === 'turn') continue
      if (key === 'registrations' || key === 'errors') continue
      if (key.length > 40) continue
      const value = body[key]
      if (typeof value === 'string') { entry[key] = value.slice(0, 512); extraCount += 1; continue }
      if (typeof value === 'boolean') { entry[key] = value; extraCount += 1; continue }
      if (typeof value === 'number' && Number.isFinite(value)) { entry[key] = value; extraCount += 1 }
    }
  } catch {}
  return { entry, errors }
}

/** 同一客户端诊断事件的去重键：client-active 按 href+version，其余按 kind+href+label+turn。 */
function clientKey(entry) {
  if (entry.kind === 'client-active') {
    return 'client-active|' + String(entry.href || '') + '|' + String(entry.version || '')
  }
  return [
    String(entry.kind || ''),
    String(entry.href || ''),
    String(entry.label || ''),
    entry.turn === undefined ? '' : String(entry.turn),
  ].join('|')
}

/**
 * 创建状态存储：创建时立即写一次文件（Host 激活证据）。
 * @param {{ now?: () => number }} [options]
 * @returns {object} store
 */
export function createStatusStore(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now
  let state = initialState(now())
  let lastWriteOk = false

  /** 状态快照（深拷贝可安全返回/序列化）。 */
  function snapshot() {
    return {
      host: state.host,
      activatedAt: state.activatedAt,
      projectionRegistered: state.projectionRegistered,
      clientEntry: state.clientEntry === null
        ? null
        : { url: String(state.clientEntry.url || ''), rev: String(state.clientEntry.rev || '') },
      clientEntryInGraph: state.clientEntryInGraph,
      lastClientEventAt: state.lastClientEventAt,
      clientActive: state.clientActive,
      pillMounted: state.pillMounted,
      augmenterMounted: state.augmenterMounted,
      pillLabel: state.pillLabel,
      probe: state.probe === undefined ? null : state.probe,
      clients: state.clients.map((entry) => ({ ...entry })),
      errors: state.errors.slice(),
    }
  }

  /** 把当前状态写盘（原子写；失败只 warn）。 */
  function write() {
    try {
      const file = statusFilePath()
      if (file.length === 0) {
        warn('status file path unavailable (no $DSH_HOME / homedir)')
        lastWriteOk = false
        return false
      }
      lastWriteOk = atomicWriteFile(file, JSON.stringify(snapshot(), null, 2) + '\n')
      return lastWriteOk
    } catch (error) {
      warn('failed to persist status', error)
      lastWriteOk = false
      return false
    }
  }

  /**
   * 合并一组字段并写盘（用于 projectionRegistered / clientEntry 等宿主事实）。
   * @param {object} patch - 浅合并字段。
   * @returns {object} 最新状态快照。
   */
  function patch(patchObject) {
    try {
      if (patchObject !== null && typeof patchObject === 'object') {
        state = { ...state, ...patchObject }
        write()
      }
    } catch (error) {
      warn('failed to patch status', error)
    }
    return snapshot()
  }

  /**
   * 记录一个 Client 诊断事件（DESIGN §5.1）：任何 kind 都追加到 clients，
   * 并按 kind 更新 clientActive / pillMounted / augmenterMounted / pillLabel / errors。
   * @param {object} body - POST body。
   * @returns {object} 写入的 clients 条目。
   */
  function recordClientEvent(body) {
    const at = now()
    let entry = { at, kind: 'unknown' }
    let incomingErrors = []
    try {
      if (body !== null && typeof body === 'object' && !Array.isArray(body)) {
        const cleaned = cleanClientEntry(body, at)
        entry = cleaned.entry
        incomingErrors = cleaned.errors
      }
    } catch (error) {
      warn('failed to clean client event', error)
    }
    try {
      const next = { ...state }
      next.lastClientEventAt = at
      if (entry.kind === 'client-active') next.clientActive = true
      if (entry.kind === 'usage-pill-mounted') {
        next.pillMounted = true
        if (typeof entry.label === 'string') next.pillLabel = entry.label
      }
      if (entry.kind === 'turn-augmenter-mounted') next.augmenterMounted = true
      const key = clientKey(entry)
      const clients = state.clients.filter((existing) => clientKey(existing) !== key)
      clients.push(entry)
      next.clients = clients.slice(-MAX_CLIENTS)
      if (incomingErrors.length > 0) {
        const errors = state.errors.slice()
        for (const message of incomingErrors) {
          if (!errors.includes(message)) errors.push(message)
        }
        while (errors.length > MAX_ERRORS) errors.shift()
        next.errors = errors
      }
      state = next
      write()
      return entry
    } catch (error) {
      warn('failed to record client event', error)
      return entry
    }
  }

  // Host 激活时写一次（DESIGN §3.2）。
  write()

  return {
    snapshot,
    patch,
    recordClientEvent,
    write,
    /** 最近一次写盘是否成功（测试/诊断用）。 */
    get lastWriteOk() {
      return lastWriteOk
    },
    /** 当前状态引用（只读用途；外部不要修改）。 */
    getState() {
      return state
    },
  }
}

/** 读取 JSON 请求体：8KB 上限 + 2s 超时，绝不 reject（返回结果对象）。 */
function readJsonBody(req, options) {
  const maxBytes = options.maxBodyBytes
  const timeoutMs = options.timeoutMs
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    let timer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      if (timer !== null) {
        try {
          clearTimeout(timer)
        } catch {
          // ignore
        }
        timer = null
      }
      resolve(result)
    }
    const fail = (status, error) => finish({ ok: false, status, error })
    try {
      timer = setTimeout(() => {
        try {
          if (typeof req.destroy === 'function') req.destroy()
        } catch {
          // ignore
        }
        fail(408, 'request body timeout')
      }, timeoutMs)
    } catch {
      timer = null
    }
    try {
      req.on('data', (chunk) => {
        if (settled) return
        let piece
        try {
          piece = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        } catch {
          fail(400, 'invalid request body chunk')
          return
        }
        size += piece.length
        if (size > maxBytes) {
          try {
            if (typeof req.destroy === 'function') req.destroy()
          } catch {
            // ignore
          }
          fail(413, 'request body too large')
          return
        }
        chunks.push(piece)
      })
      req.on('end', () => {
        if (settled) return
        try {
          const text = Buffer.concat(chunks).toString('utf8')
          if (text.trim().length === 0) {
            finish({ ok: true, value: {} })
            return
          }
          const value = JSON.parse(text)
          if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            fail(400, 'request body must be a JSON object')
            return
          }
          finish({ ok: true, value })
        } catch {
          fail(400, 'invalid JSON body')
        }
      })
      req.on('error', () => fail(400, 'request stream error'))
      req.on('aborted', () => fail(400, 'request aborted'))
    } catch (error) {
      fail(400, 'cannot read request body')
    }
  })
}

/** 发送 JSON 响应；自身异常也吞掉（请求响应失败不应影响事件循环）。 */
function sendJson(res, statusCode, payload) {
  try {
    const body = JSON.stringify(payload)
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    })
    res.end(body)
    return true
  } catch (error) {
    warn('failed to write HTTP response', error)
    try {
      res.writeHead(500)
      res.end()
    } catch {
      // ignore
    }
    return false
  }
}

/**
 * 构造 /dsh-cost-meter/status 的 handler。
 * GET 返回状态快照；POST 接收 Client 诊断事件；其它方法 405；所有异常转 500 JSON，绝不抛到事件循环。
 * @param {{ store?: object, maxBodyBytes?: number, timeoutMs?: number }} [options]
 * @returns {(req: object, res: object) => Promise<void>}
 */
export function createStatusHandler(options = {}) {
  const store = options.store !== undefined ? options.store : null
  const maxBodyBytes = typeof options.maxBodyBytes === 'number' && options.maxBodyBytes > 0
    ? options.maxBodyBytes
    : MAX_BODY_BYTES
  const timeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : BODY_TIMEOUT_MS
  return async function statusHandler(req, res) {
    try {
      const method = String(req !== null && req !== undefined && req.method ? req.method : 'GET').toUpperCase()
      if (method === 'GET' || method === 'HEAD') {
        if (store === null) {
          sendJson(res, 500, { ok: false, host: false, error: 'status store unavailable' })
          return
        }
        sendJson(res, 200, { ok: true, ...store.snapshot() })
        return
      }
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method not allowed' })
        return
      }
      if (store === null) {
        sendJson(res, 500, { ok: false, host: false, error: 'status store unavailable' })
        return
      }
      const body = await readJsonBody(req, { maxBodyBytes, timeoutMs })
      if (!body.ok) {
        sendJson(res, body.status, { ok: false, error: body.error })
        return
      }
      const entry = store.recordClientEvent(body.value)
      sendJson(res, 200, { ok: true, kind: entry !== null && typeof entry === 'object' && typeof entry.kind === 'string' ? entry.kind : 'unknown' })
    } catch (error) {
      warn('status route failed', error)
      try {
        if (res && res.headersSent !== true) sendJson(res, 500, { ok: false, error: 'internal error' })
        else if (res && res.writableEnded !== true) res.end()
      } catch {
        // ignore
      }
    }
  }
}
