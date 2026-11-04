/**
 * tests/host 共用的小工具（仅供测试，不参与插件运行时）。
 * 只 import node: 内建模块。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** 本测试目录（tests/host）。 */
export const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))

/** 测试临时目录根（工作区内，测试结束可安全删除）。 */
export const TEMP_ROOT = path.join(TEST_DIR, '.tmp')

let tempSeq = 0

/**
 * 创建一个全新的临时目录（并清空同名历史残留）。
 * @param {string} label - 目录名标签。
 * @returns {string} 绝对路径。
 */
export function freshTempDir(label) {
  const dir = path.join(TEMP_ROOT, String(label) + '-' + String(process.pid) + '-' + String(++tempSeq))
  fs.rmSync(dir, { recursive: true, force: true })
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/** 删除临时目录（忽略错误）。 */
export function removeTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

/**
 * 北京时间 → epoch 毫秒（无夏令时）。
 * @param {number} year - 年。
 * @param {number} month - 月（1-12）。
 * @param {number} day - 日。
 * @param {number} hour - 时（0-23，北京时间）。
 * @param {number} [minute] - 分。
 * @returns {number}
 */
export function beijingTime(year, month, day, hour, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute)
}

/** 等待若干毫秒（测试里给异步事件/清理留出窗口）。 */
export function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 最小化的假 IncomingMessage：
 * - method / headers 可指定；
 * - body 在下一个 tick 以 data+end 事件送达；
 * - hang=true 时永远不 end（用于超时用例）。
 * @param {{ method?: string, body?: unknown, headers?: object, hang?: boolean }} [options]
 */
export function fakeRequest(options = {}) {
  const method = options.method === undefined ? 'GET' : String(options.method).toUpperCase()
  const listeners = new Map()
  const req = {
    method,
    headers: options.headers === undefined ? {} : { ...options.headers },
    destroyed: false,
    /** 按事件名注册监听（对齐 node:http IncomingMessage 的 on/removeListener）。 */
    on(event, callback) {
      const list = listeners.get(event) || []
      list.push(callback)
      listeners.set(event, list)
      return req
    },
    removeListener(event, callback) {
      const list = listeners.get(event) || []
      const index = list.indexOf(callback)
      if (index >= 0) list.splice(index, 1)
      return req
    },
    destroy() {
      req.destroyed = true
    },
    emitForTest(event, value) {
      for (const callback of (listeners.get(event) || []).slice()) callback(value)
    },
  }
  if (options.hang !== true) {
    let payload = Buffer.alloc(0)
    if (options.body !== undefined) {
      payload = Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(typeof options.body === 'string' ? options.body : JSON.stringify(options.body), 'utf8')
    }
    setTimeout(() => {
      if (payload.length > 0) req.emitForTest('data', payload)
      req.emitForTest('end')
    }, 5)
  }
  return req
}

/** 最小化的假 ServerResponse：记录 statusCode / headers / body。 */
export function fakeResponse() {
  const res = {
    statusCode: null,
    headers: null,
    headersSent: false,
    writableEnded: false,
    body: '',
    /** 模拟 writeHead。 */
    writeHead(code, headers) {
      res.statusCode = code
      res.headers = headers === undefined ? null : headers
      res.headersSent = true
      return res
    },
    /** 模拟 end。 */
    end(chunk) {
      if (chunk !== undefined && chunk !== null) res.body += String(chunk)
      res.writableEnded = true
    },
  }
  return res
}

/** 解析假响应的 JSON body（解析失败返回 null）。 */
export function responseJson(res) {
  try {
    return JSON.parse(res.body)
  } catch {
    return null
  }
}
