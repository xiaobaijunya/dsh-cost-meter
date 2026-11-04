/**
 * Host 自测：lib/index.js 的 apply() 行为（DESIGN §3.1 / §3.2 / §3.6）。
 *
 * 用最小 fake ctx 模拟 cordis 的 ctx.inject / scoped.effect 与三个可选服务，
 * 验证：import 无副作用、三个注册行为、client graph 跟踪、disposer 清理、
 * 服务缺失/抛错时 apply 绝不抛错，以及整个流程没有未处理 rejection。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as plugin from '../../lib/index.js'
import { STATUS_ROUTE, readStatusFile, statusFilePath } from '../../lib/status.js'
import { fakeRequest, fakeResponse, freshTempDir, removeTempDir, responseJson, wait } from './_harness.mjs'

export const meta = { name: 'apply', section: 'DESIGN §3.1/§3.2/§3.6' }

/** 构造一个假的 clientModules 服务。 */
function createFakeClientModules(initialEntries = []) {
  let entries = initialEntries.slice()
  const listeners = new Set()
  let graphCalls = 0
  return {
    graph() {
      graphCalls += 1
      if (this.throwGraph) throw new Error('graph boom')
      return {
        rev: 'graph-rev-1',
        release: { version: '0.2.1-rc.5', commit: 'deadbeef' },
        entries: entries.map((entry) => ({ ...entry })),
        batches: [],
      }
    },
    onGraphChanged(listener) {
      if (this.throwOnGraphChanged) throw new Error('onGraphChanged boom')
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setEntries(next) {
      entries = next.slice()
      for (const listener of [...listeners]) listener()
    },
    get listenerCount() {
      return listeners.size
    },
    get graphCalls() {
      return graphCalls
    },
    throwGraph: false,
    throwOnGraphChanged: false,
  }
}

/** 构造 fake ctx + 记录注册结果的世界。 */
function createWorld(options = {}) {
  const calls = []
  const effects = []
  const registrations = { projections: [], routes: [], projectionDispose: null, routeDispose: null }
  const services = {
    sessionProjections: {
      register(definition) {
        registrations.projections.push(definition)
        const dispose = () => {
          registrations.projectionDispose = true
        }
        return dispose
      },
    },
    webServer: {
      register(route) {
        registrations.routes.push(route)
        return () => {
          registrations.routeDispose = true
        }
      },
    },
  }
  if (options.clientModules !== undefined) services.clientModules = options.clientModules
  if (options.services !== undefined) Object.assign(services, options.services)
  for (const name of options.missingServices === undefined ? [] : options.missingServices) delete services[name]
  function makeScoped(serviceNames) {
    const scoped = {
      effect(execute) {
        const handle = { execute, dispose: null, disposed: false }
        const dispose = execute()
        if (typeof dispose === 'function') handle.dispose = dispose
        effects.push(handle)
        return () => {
          if (handle.disposed) return
          handle.disposed = true
          if (typeof handle.dispose === 'function') handle.dispose()
        }
      },
    }
    for (const name of serviceNames) {
      if (name in services) scoped[name] = services[name]
      else if (options.missingServices !== undefined && options.missingServices.includes(name)) continue
      else scoped[name] = undefined
    }
    return scoped
  }
  const ctx = {
    inject(serviceNames, callback) {
      calls.push({ services: serviceNames.slice() })
      if (options.injectThrows) throw new Error('inject boom')
      if (options.skipInject !== undefined && options.skipInject.includes(serviceNames[0])) return { fiber: {} }
      const scoped = makeScoped(serviceNames)
      callback(scoped)
      return { fiber: {} }
    },
  }
  return { ctx, calls, effects, registrations, services }
}

/** 完整 boot graph entry（client bundle 已进图）。 */
const CLIENT_ENTRY = { id: 'dsh-cost-meter', url: 'plugins/dsh-cost-meter/client.js??dsh-cost-meter/client.js&rev=abc123', rev: 'abc123' }

export async function run() {
  // ---------- import 本身无副作用 ----------
  assert.equal(plugin.name, 'cost-meter')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof plugin.default?.apply, 'function')
  assert.equal(plugin.default.name, 'cost-meter')
  assert.equal(plugin.CLIENT_MODULE_ID, 'dsh-cost-meter')

  const rejectionEvents = []
  const onRejection = (reason) => rejectionEvents.push(reason)
  process.on('unhandledRejection', onRejection)

  const dirs = []
  const savedHome = process.env.DSH_HOME
  /** 给一次 apply 准备独立的 DSH_HOME（隔离状态文件）。 */
  const useFreshHome = (label) => {
    const dir = freshTempDir('apply-' + label)
    dirs.push(dir)
    process.env.DSH_HOME = dir
    return dir
  }
  try {
    // import 无副作用：在 apply 之前不写状态文件。
    const preHome = useFreshHome('pre')
    assert.equal(fs.existsSync(statusFilePath()), false, 'import lib/index.js 不应写状态文件')
    assert.ok(preHome.length > 0)

    // ---------- 三个可选服务齐全：全部注册 ----------
    {
      useFreshHome('full')
      const clientModules = createFakeClientModules([CLIENT_ENTRY])
      const world = createWorld({ clientModules })
      plugin.apply(world.ctx)

      // ctx.inject 调用顺序 / 服务名
      assert.deepEqual(world.calls.map((call) => call.services[0]), ['sessionProjections', 'webServer', 'webServer', 'clientModules'])

      // projection 注册
      assert.equal(world.registrations.projections.length, 1)
      const definition = world.registrations.projections[0]
      assert.equal(definition.key, 'usageCost')
      assert.equal(definition.stateVersion, 1)
      assert.equal(typeof definition.apply, 'function')
      assert.equal(typeof definition.init, 'function')
      assert.equal(typeof definition.stateSchema.parse, 'function')
      assert.equal(typeof definition.wire.viewSchema.parse, 'function')
      assert.equal(typeof definition.wire.view, 'function')

      // 路由注册形状（status + subagents 两条路由）
      assert.equal(world.registrations.routes.length, 2)
      const route = world.registrations.routes[0]
      assert.equal(route.kind, 'exact')
      assert.equal(route.path, STATUS_ROUTE)
      assert.equal(route.path, '/dsh-cost-meter/status')
      assert.equal(typeof route.handler, 'function')
      const subagentRoute = world.registrations.routes[1]
      assert.equal(subagentRoute.kind, 'exact')
      assert.equal(subagentRoute.path, '/dsh-cost-meter/subagents')
      assert.equal(typeof subagentRoute.handler, 'function')
      // subagent 路由：缺少 sessionId → 400；无子智能体会话 → 空结果
      const badRes = fakeResponse()
      await subagentRoute.handler(fakeRequest({ method: 'GET' }), badRes)
      assert.equal(badRes.statusCode, 400)
      const emptyRes = fakeResponse()
      await subagentRoute.handler(Object.assign(fakeRequest({ method: 'GET' }), { url: '/dsh-cost-meter/subagents?sessionId=nobody' }), emptyRes)
      assert.equal(emptyRes.statusCode, 200)
      const emptyJson = responseJson(emptyRes)
      assert.equal(emptyJson.ok, true)
      assert.equal(emptyJson.children.length, 0)

      // client graph 跟踪
      assert.ok(clientModules.graphCalls >= 1, '应读取一次 ctx.clientModules.graph()')

      // 状态文件内容
      const status = readStatusFile()
      assert.equal(status.host, true)
      assert.equal(status.projectionRegistered, true)
      assert.equal(status.clientEntryInGraph, true)
      assert.deepEqual(status.clientEntry, { url: CLIENT_ENTRY.url, rev: CLIENT_ENTRY.rev })
      assert.ok(status.activatedAt > 0)

      // 路由 GET 返回注册事实
      const res = fakeResponse()
      await route.handler(fakeRequest({ method: 'GET' }), res)
      assert.equal(res.statusCode, 200)
      const json = responseJson(res)
      assert.equal(json.ok, true)
      assert.equal(json.host, true)
      assert.equal(json.projectionRegistered, true)
      assert.equal(json.clientEntryInGraph, true)

      // 路由 POST 写状态文件（§5.1）
      const postRes = fakeResponse()
      await route.handler(fakeRequest({ method: 'POST', body: { kind: 'client-active', version: '0.1.0', href: 'dsh-app://app/', ua: 'UA', errors: [] } }), postRes)
      assert.equal(postRes.statusCode, 200)
      const afterPost = readStatusFile()
      assert.equal(afterPost.clientActive, true)
      assert.ok(afterPost.lastClientEventAt > 0)

      // graph 变化时刷新 clientEntry / clientEntryInGraph
      clientModules.setEntries([])
      let changed = readStatusFile()
      assert.equal(changed.clientEntryInGraph, false, 'graph 移除后应更新为 false')
      assert.equal(changed.clientEntry, null)
      clientModules.setEntries([CLIENT_ENTRY])
      changed = readStatusFile()
      assert.equal(changed.clientEntryInGraph, true)
      assert.deepEqual(changed.clientEntry, { url: CLIENT_ENTRY.url, rev: CLIENT_ENTRY.rev })

      // scoped.effect 上挂了 route / graph listener 的 disposer
      assert.ok(world.effects.length >= 2, '路由与 graph 监听都应通过 scoped.effect 绑定 disposer')
      const beforeDisposeListeners = clientModules.listenerCount
      assert.equal(beforeDisposeListeners, 1)
      for (const handle of world.effects) {
        if (typeof handle.dispose === 'function') handle.dispose()
      }
      assert.equal(clientModules.listenerCount, 0, 'disposer 应解除 onGraphChanged 订阅')
      assert.equal(world.registrations.routeDispose, true, 'disposer 应注销 HTTP 路由')
      // 手动 dispose 后再次调用 graph 变化不应抛错。
      clientModules.setEntries([CLIENT_ENTRY])
    }

    // ---------- 初始 graph 里没有本插件 entry ----------
    {
      useFreshHome('empty-graph')
      const clientModules = createFakeClientModules([
        { id: '@deepseek-ai/dsh-client-modules', url: 'plugins/@deepseek-ai/dsh-client-modules/client.js', rev: 'r1' },
        { id: 'dshmarket', url: 'plugins/dshmarket/client.js', rev: 'r2' },
      ])
      const world = createWorld({ clientModules })
      plugin.apply(world.ctx)
      const status = readStatusFile()
      assert.equal(status.clientEntryInGraph, false)
      assert.equal(status.clientEntry, null)
      assert.equal(status.projectionRegistered, true)
    }

    // ---------- 服务缺失：apply 仍然成功、状态文件仍写 host=true ----------
    {
      useFreshHome('no-services')
      const world = createWorld({ missingServices: ['sessionProjections', 'webServer', 'clientModules'] })
      plugin.apply(world.ctx)
      const status = readStatusFile()
      assert.equal(status.host, true)
      assert.equal(status.projectionRegistered, false)
      assert.equal(status.clientEntryInGraph, false)
      assert.equal(world.registrations.routes.length, 0)
    }

    // ---------- ctx.inject 抛错：apply 不抛 ----------
    {
      useFreshHome('inject-throw')
      const world = createWorld({ injectThrows: true })
      assert.doesNotThrow(() => plugin.apply(world.ctx))
      const status = readStatusFile()
      assert.equal(status.host, true)
      assert.equal(status.projectionRegistered, false)
    }

    // ---------- 依赖永远不满足（callback 不被调用）：apply 不抛 ----------
    {
      useFreshHome('inject-skip')
      const world = createWorld({ skipInject: ['sessionProjections', 'webServer', 'clientModules'] })
      assert.doesNotThrow(() => plugin.apply(world.ctx))
      assert.equal(readStatusFile().host, true)
    }

    // ---------- 服务方法抛错：apply 不抛 ----------
    {
      useFreshHome('service-throw')
      const clientModules = createFakeClientModules([CLIENT_ENTRY])
      clientModules.throwGraph = true
      clientModules.throwOnGraphChanged = true
      const world = createWorld({
        clientModules,
        services: {
          sessionProjections: {
            register() {
              throw new Error('register boom')
            },
          },
          webServer: {
            register() {
              throw new Error('route boom')
            },
          },
        },
      })
      assert.doesNotThrow(() => plugin.apply(world.ctx))
      const status = readStatusFile()
      assert.equal(status.host, true)
      assert.equal(status.projectionRegistered, false)
      assert.equal(status.clientEntryInGraph, false)
      assert.equal(status.clientEntry, null)
    }

    // ---------- 畸形 ctx：apply 不抛 ----------
    {
      useFreshHome('bad-ctx')
      assert.doesNotThrow(() => plugin.apply(null))
      assert.equal(readStatusFile().host, true)
      useFreshHome('bad-ctx-2')
      assert.doesNotThrow(() => plugin.apply({}))
      assert.equal(readStatusFile().host, true)
      useFreshHome('bad-ctx-3')
      assert.doesNotThrow(() => plugin.apply({ inject: 'not-a-function' }))
      assert.equal(readStatusFile().host, true)
    }

    // ---------- 模拟热重载：连续两次 apply 都成功且状态文件是最新一次的 ----------
    {
      useFreshHome('reload')
      const firstWorld = createWorld({ clientModules: createFakeClientModules([CLIENT_ENTRY]) })
      plugin.apply(firstWorld.ctx)
      const firstStatus = readStatusFile()
      await wait(5)
      const secondWorld = createWorld({ clientModules: createFakeClientModules([CLIENT_ENTRY]) })
      plugin.apply(secondWorld.ctx)
      const secondStatus = readStatusFile()
      assert.equal(secondStatus.host, true)
      assert.equal(secondStatus.projectionRegistered, true)
      assert.equal(secondStatus.clientEntryInGraph, true)
      assert.ok(secondStatus.activatedAt >= firstStatus.activatedAt)
      assert.equal(secondWorld.registrations.projections.length, 1)
    }

    // ---------- 无未处理 rejection ----------
    await wait(60)
    assert.deepEqual(rejectionEvents, [], 'apply/路由不应产生未处理的 Promise rejection')
  } finally {
    process.removeListener('unhandledRejection', onRejection)
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    for (const dir of dirs) removeTempDir(dir)
  }
}

export default run
