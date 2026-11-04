/**
 * Host 自测：状态文件 + /dsh-cost-meter/status 路由（DESIGN §3.2 / §3.6 / §5.1）。
 * 所有写入都落在测试临时目录（通过 DSH_HOME 重定向），绝不碰真实 ~/.dsh。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  BODY_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_CLIENTS,
  MAX_ERRORS,
  STATUS_FILE_NAME,
  STATUS_ROUTE,
  createStatusHandler,
  createStatusStore,
  readStatusFile,
  statusFilePath,
} from '../../lib/status.js'
import { fakeRequest, fakeResponse, freshTempDir, removeTempDir, responseJson } from './_harness.mjs'

export const meta = { name: 'status', section: 'DESIGN §3.2/§3.6/§5.1' }

/** 列出目录里残留的 .tmp 文件（原子写的临时文件必须清干净）。 */
function leftoverTmpFiles(dir) {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))
  } catch {
    return []
  }
}

export async function run() {
  const dir = freshTempDir('status')
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  try {
    // ---------- 常量 ----------
    assert.equal(STATUS_FILE_NAME, '.dsh-cost-meter-status.json')
    assert.equal(STATUS_ROUTE, '/dsh-cost-meter/status')
    assert.equal(MAX_CLIENTS, 20)
    assert.equal(MAX_ERRORS, 50)
    assert.equal(MAX_BODY_BYTES, 8 * 1024)
    assert.equal(BODY_TIMEOUT_MS, 2000)
    assert.equal(statusFilePath(), path.join(dir, STATUS_FILE_NAME))

    // 空目录里读不到状态文件。
    assert.equal(readStatusFile(), null)

    // ---------- Host 激活时写一次 ----------
    const store = createStatusStore()
    const file = statusFilePath()
    assert.ok(fs.existsSync(file), 'createStatusStore 应立即写状态文件')
    assert.deepEqual(leftoverTmpFiles(dir), [], '原子写不应残留 .tmp')
    const initial = readStatusFile()
    assert.equal(initial.host, true)
    assert.equal(typeof initial.activatedAt, 'number')
    assert.ok(initial.activatedAt > 0)
    assert.equal(initial.projectionRegistered, false)
    assert.equal(initial.clientEntry, null)
    assert.equal(initial.clientEntryInGraph, false)
    assert.equal(initial.lastClientEventAt, null)
    assert.equal(initial.clientActive, false)
    assert.equal(initial.pillMounted, false)
    assert.equal(initial.augmenterMounted, false)
    assert.equal(initial.pillLabel, null)
    assert.deepEqual(initial.clients, [])
    assert.deepEqual(initial.errors, [])
    assert.equal(store.lastWriteOk, true)

    // ---------- Host 侧事实 patch ----------
    store.patch({ projectionRegistered: true })
    assert.equal(readStatusFile().projectionRegistered, true)
    store.patch({ clientEntry: { url: '/plugins/dsh-cost-meter/client.js', rev: 'abc123' }, clientEntryInGraph: true })
    const patched = readStatusFile()
    assert.deepEqual(patched.clientEntry, { url: '/plugins/dsh-cost-meter/client.js', rev: 'abc123' })
    assert.equal(patched.clientEntryInGraph, true)
    assert.equal(patched.projectionRegistered, true, 'patch 是浅合并，不应丢字段')

    // ---------- §5.1：Client 诊断事件 ----------
    const activeEntry = store.recordClientEvent({
      kind: 'client-active',
      version: '0.1.0',
      href: 'dsh-app://app/',
      ua: 'UA/1.0',
      primitivesOk: true,
      registrations: ['conversation.composer.dock#usage', 'conversation.chat.turnTail#usage-cost'],
      errors: ['register failed: x'],
    })
    assert.equal(activeEntry.kind, 'client-active')
    let status = readStatusFile()
    assert.equal(status.clientActive, true, 'client-active → clientActive = true')
    assert.equal(status.lastClientEventAt, activeEntry.at)
    assert.equal(status.clients.length, 1)
    assert.deepEqual(status.clients[0].registrations, ['conversation.composer.dock#usage', 'conversation.chat.turnTail#usage-cost'])
    assert.deepEqual(status.clients[0].errors, ['register failed: x'])
    assert.equal(status.clients[0].href, 'dsh-app://app/')
    assert.equal(status.clients[0].ua, 'UA/1.0')
    assert.equal(status.clients[0].version, '0.1.0')
    assert.deepEqual(status.errors, ['register failed: x'], 'client 上报的 errors 汇总到顶层')

    const pillEntry = store.recordClientEvent({
      kind: 'usage-pill-mounted',
      label: '12.3K tok · ¥0.0038',
      hasTokenUsage: true,
      hasUsageCost: true,
    })
    status = readStatusFile()
    assert.equal(status.pillMounted, true, 'usage-pill-mounted → pillMounted = true')
    assert.equal(status.pillLabel, '12.3K tok · ¥0.0038')
    assert.equal(status.lastClientEventAt, pillEntry.at)
    assert.equal(status.clients.length, 2)

    const augmenterEntry = store.recordClientEvent({ kind: 'turn-augmenter-mounted', turn: 3, hasCost: true })
    status = readStatusFile()
    assert.equal(status.augmenterMounted, true, 'turn-augmenter-mounted → augmenterMounted = true')
    assert.equal(status.clients.length, 3)
    assert.equal(status.clients[2].turn, 3)
    assert.equal(status.clients[2].hasCost, true)
    assert.equal(status.lastClientEventAt, augmenterEntry.at)

    // 任意 kind 都会追加（§5.1）。
    store.recordClientEvent({ kind: 'custom-diagnostic', note: 'x' })
    status = readStatusFile()
    assert.equal(status.clients.length, 4)
    assert.equal(status.clients[3].kind, 'custom-diagnostic')

    // 同 href+version 的 client-active 去重（§3.2），保留最新一条。
    store.recordClientEvent({ kind: 'client-active', version: '0.1.0', href: 'dsh-app://app/', ua: 'UA/2.0' })
    status = readStatusFile()
    const activeEntries = status.clients.filter((entry) => entry.kind === 'client-active')
    assert.equal(activeEntries.length, 1, '同 href+version 的 client-active 应去重')
    assert.equal(activeEntries[0].ua, 'UA/2.0', '去重后保留最新一条')

    // clients 只保留最近 20 条。
    for (let index = 0; index < 30; index += 1) {
      store.recordClientEvent({ kind: 'usage-pill-mounted', label: 'pill-' + String(index) })
    }
    status = readStatusFile()
    assert.equal(status.clients.length, MAX_CLIENTS)
    assert.equal(status.clients[status.clients.length - 1].label, 'pill-29')
    assert.equal(status.pillLabel, 'pill-29', 'pillLabel 跟随最新一次')

    // errors 去重 + 上限。
    for (let index = 0; index < 60; index += 1) {
      store.recordClientEvent({ kind: 'client-active', version: '9.9.9', href: 'dsh-app://other/', errors: ['err-' + String(index)] })
    }
    status = readStatusFile()
    assert.equal(status.errors.length, MAX_ERRORS)
    assert.equal(new Set(status.errors).size, status.errors.length, 'errors 不重复')
    assert.deepEqual(status.errors.slice(-1), ['err-59'])

    // ---------- HTTP handler：GET ----------
    const handler = createStatusHandler({ store })
    let res = fakeResponse()
    await handler(fakeRequest({ method: 'GET' }), res)
    assert.equal(res.statusCode, 200)
    assert.equal(res.headersSent, true)
    assert.equal(res.headers['Content-Type'], 'application/json; charset=utf-8')
    let json = responseJson(res)
    assert.equal(json.ok, true)
    assert.equal(json.host, true)
    assert.equal(json.projectionRegistered, true)
    assert.equal(json.clientEntryInGraph, true)
    assert.equal(json.clientActive, true)
    assert.equal(json.pillMounted, true)
    assert.equal(json.augmenterMounted, true)
    assert.ok(Array.isArray(json.clients))
    assert.ok(Array.isArray(json.errors))
    assert.equal(typeof json.activatedAt, 'number')

    // ---------- HTTP handler：POST client-active ----------
    res = fakeResponse()
    await handler(fakeRequest({
      method: 'POST',
      body: { kind: 'client-active', version: '0.1.0', href: 'dsh-app://app/', ua: 'Browser/1', primitivesOk: true, registrations: ['a'], errors: [] },
    }), res)
    assert.equal(res.statusCode, 200)
    json = responseJson(res)
    assert.equal(json.ok, true)
    assert.equal(json.kind, 'client-active')
    status = readStatusFile()
    assert.equal(status.clientActive, true)
    assert.ok(status.lastClientEventAt > 0)

    // 任意 kind 的 POST 也接受。
    res = fakeResponse()
    await handler(fakeRequest({ method: 'POST', body: { kind: 'usage-pill-mounted', label: '¥1.00' } }), res)
    assert.equal(res.statusCode, 200)
    assert.equal(responseJson(res).kind, 'usage-pill-mounted')

    // 空 body → 记录 kind=unknown，但不报错。
    res = fakeResponse()
    await handler(fakeRequest({ method: 'POST', body: '' }), res)
    assert.equal(res.statusCode, 200)

    // ---------- 错误路径 ----------
    // 非法 JSON → 400。
    res = fakeResponse()
    await handler(fakeRequest({ method: 'POST', body: '{not json' }), res)
    assert.equal(res.statusCode, 400)
    assert.equal(responseJson(res).ok, false)

    // 非对象 JSON → 400。
    res = fakeResponse()
    await handler(fakeRequest({ method: 'POST', body: '[1,2,3]' }), res)
    assert.equal(res.statusCode, 400)

    // 超过 8KB → 413（用更小的 maxBodyBytes 测同一逻辑）。
    const smallHandler = createStatusHandler({ store, maxBodyBytes: 32 })
    res = fakeResponse()
    await handler2(smallHandler, { method: 'POST', body: 'x'.repeat(200) }, res)
    assert.equal(res.statusCode, 413)
    assert.equal(responseJson(res).ok, false)

    // 读取超时 → 408。
    const timeoutHandler = createStatusHandler({ store, timeoutMs: 40 })
    res = fakeResponse()
    await timeoutHandler(fakeRequest({ method: 'POST', hang: true }), res)
    assert.equal(res.statusCode, 408)

    // 不支持的方法 → 405。
    res = fakeResponse()
    await handler(fakeRequest({ method: 'PUT', body: {} }), res)
    assert.equal(res.statusCode, 405)

    // 没有 store 的 handler：GET/POST 都返回 500，且不抛错。
    const noStoreHandler = createStatusHandler({})
    res = fakeResponse()
    await noStoreHandler(fakeRequest({ method: 'GET' }), res)
    assert.equal(res.statusCode, 500)
    res = fakeResponse()
    await noStoreHandler(fakeRequest({ method: 'POST', body: { kind: 'x' } }), res)
    assert.equal(res.statusCode, 500)

    // 畸形 req/res 也不抛错。
    await handler(null, fakeResponse())
    await handler({}, null)
    const throwingReq = {
      method: 'POST',
      on() {
        throw new Error('req.on boom')
      },
      destroy() {
        throw new Error('destroy boom')
      },
    }
    res = fakeResponse()
    await handler(throwingReq, res)
    assert.equal(res.statusCode, 400)

    // ---------- 写失败只 warn，不抛错 ----------
    const blocking = path.join(dir, 'not-a-directory')
    fs.writeFileSync(blocking, 'x')
    const savedForFailure = process.env.DSH_HOME
    process.env.DSH_HOME = path.join(blocking, 'child')
    const failingStore = createStatusStore()
    assert.equal(failingStore.lastWriteOk, false)
    failingStore.patch({ projectionRegistered: true })
    failingStore.recordClientEvent({ kind: 'client-active' })
    // 恢复
    process.env.DSH_HOME = savedForFailure

    // ---------- 路径解析：与 DSH resolveDshHome 一致的优先级 ----------
    const homeBefore = os.homedir()
    // 空白 $DSH_HOME 视为未设置。
    process.env.DSH_HOME = '   '
    if (typeof homeBefore === 'string' && homeBefore.length > 0) {
      assert.equal(statusFilePath(), path.join(homeBefore, '.dsh', STATUS_FILE_NAME))
    } else {
      assert.equal(statusFilePath(), '')
    }
    // ~ 前缀展开。
    process.env.DSH_HOME = '~/custom-dsh-home'
    if (typeof homeBefore === 'string' && homeBefore.length > 0) {
      assert.equal(statusFilePath(), path.join(homeBefore, 'custom-dsh-home', STATUS_FILE_NAME))
    }
    // 未设置 → ~/.dsh。
    delete process.env.DSH_HOME
    if (typeof homeBefore === 'string' && homeBefore.length > 0) {
      assert.equal(statusFilePath(), path.join(homeBefore, '.dsh', STATUS_FILE_NAME))
    } else {
      assert.equal(statusFilePath(), '')
    }
    process.env.DSH_HOME = dir
    assert.deepEqual(leftoverTmpFiles(dir), [], '所有写入后都不应残留 .tmp')
  } finally {
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    removeTempDir(dir)
  }
}

/** 用任意 handler 执行一次请求（避免重复的 set 逻辑）。 */
async function handler2(requestHandler, requestOptions, res) {
  return requestHandler(fakeRequest(requestOptions), res)
}

export default run
