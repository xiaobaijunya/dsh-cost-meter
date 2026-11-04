/**
 * dsh-cost-meter — Host 插件入口（DESIGN §3）。
 *
 * 只做三件事，全部是「可选服务 + 全异常吞掉」：
 * 1. 写 Host 验证状态文件（$DSH_HOME/.dsh-cost-meter-status.json）；
 * 2. 向 ctx.sessionProjections 注册 `usageCost` 投影；
 * 3. 向 ctx.webServer 注册 /dsh-cost-meter/status 验证路由，并跟踪
 *    ctx.clientModules 的 boot graph 里是否出现本插件的 client bundle。
 *
 * 约束（DESIGN §3.1 / §6）：
 * - 纯 ESM，只 import node: 内建模块与本包相对文件（不 import 任何 npm / @deepseek-ai 包，
 *   因为第三方 profile 的 Node 解析不到 DSH 安装目录里的包）。
 * - apply() 在任何路径下都不抛错、不产生未处理 rejection；服务缺失时插件仍激活。
 * - import 本身无副作用（状态文件只在 apply() 里写）。
 */
import { usageCostProjectionDefinition } from './projection.js'
import { createStatusHandler, createStatusStore, STATUS_ROUTE, warn } from './status.js'
import { createSubagentHandler, SUBAGENTS_ROUTE } from './subagents.js'

/** Cordis 插件名。 */
export const name = 'cost-meter'

/** 插件版本（与 package.json 保持一致，仅用于诊断）。 */
export const version = '0.1.0'

/** 本包在 client-modules boot graph 里的 entry id（= package.json 的 name）。 */
export const CLIENT_MODULE_ID = 'dsh-cost-meter'

/**
 * 把一个「普通 disposer」挂到 scoped fiber 的 effect 上，fiber 卸载时自动调用。
 * register()/onGraphChanged() 返回的 disposer 不受 cordis fiber 管理，必须自己绑定。
 * @param {object} scoped - ctx.inject 回调收到的 scoped context。
 * @param {() => void} dispose - 待清理函数。
 * @param {string} label - 诊断标签。
 */
function bindDisposer(scoped, dispose, label) {
  if (typeof dispose !== 'function') return
  const cleanup = () => {
    try {
      dispose()
    } catch (error) {
      warn(label + ' disposer failed', error)
    }
  }
  try {
    if (scoped !== null && scoped !== undefined && typeof scoped.effect === 'function') {
      scoped.effect(() => cleanup)
      return
    }
  } catch (error) {
    warn(label + ' could not bind disposer', error)
    return
  }
  // 没有 effect 可用时至少不泄漏：不主动调用（保留路由到进程退出），只 warn。
  warn(label + ' has no scoped.effect(); disposer kept for process lifetime')
}

/**
 * 安全地做一次可选服务注入：ctx.inject 或其回调抛错都被吞掉。
 * @param {object} ctx - 插件 context。
 * @param {string[]} services - 需要的服务名。
 * @param {(scoped: object) => void} callback - 服务就绪后的注册逻辑。
 * @param {string} label - 诊断标签。
 */
function injectOptional(ctx, services, callback, label) {
  try {
    if (ctx === null || ctx === undefined || typeof ctx.inject !== 'function') {
      warn(label + ': ctx.inject unavailable, skipped')
      return
    }
    ctx.inject(services, (scoped) => {
      try {
        callback(scoped)
      } catch (error) {
        warn(label + ' registration failed', error)
      }
    })
  } catch (error) {
    warn(label + ' inject failed', error)
  }
}

/** 注册 usageCost 投影（可选服务 sessionProjections）。 */
function registerProjection(ctx, store) {
  injectOptional(ctx, ['sessionProjections'], (scoped) => {
    const registry = scoped !== null && scoped !== undefined ? scoped.sessionProjections : undefined
    if (registry === null || registry === undefined || typeof registry.register !== 'function') {
      warn('sessionProjections.register unavailable, projection not registered')
      return
    }
    registry.register(usageCostProjectionDefinition)
    if (store !== null) store.patch({ projectionRegistered: true })
  }, 'sessionProjections')
}

/** 注册 /dsh-cost-meter/status 验路由（可选服务 webServer）。 */
function registerStatusRoute(ctx, store) {
  injectOptional(ctx, ['webServer'], (scoped) => {
    const webServer = scoped !== null && scoped !== undefined ? scoped.webServer : undefined
    if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
      warn('webServer.register unavailable, status route not registered')
      return
    }
    const handler = createStatusHandler({ store })
    const dispose = webServer.register({ kind: 'exact', path: STATUS_ROUTE, handler })
    bindDisposer(scoped, dispose, 'webServer status route')
  }, 'webServer')
}

/** 注册 /dsh-cost-meter/subagents 子智能体费用聚合路由（可选服务 webServer）。 */
function registerSubagentRoute(ctx) {
  injectOptional(ctx, ['webServer'], (scoped) => {
    const webServer = scoped !== null && scoped !== undefined ? scoped.webServer : undefined
    if (webServer === null || webServer === undefined || typeof webServer.register !== 'function') {
      warn('webServer.register unavailable, subagent route not registered')
      return
    }
    const handler = createSubagentHandler()
    const dispose = webServer.register({ kind: 'exact', path: SUBAGENTS_ROUTE, handler })
    bindDisposer(scoped, dispose, 'webServer subagent route')
  }, 'webServer subagents')
}

/** 跟踪 clientModules boot graph 里是否出现本插件的 client bundle（可选服务 clientModules）。 */
function trackClientGraph(ctx, store) {
  injectOptional(ctx, ['clientModules'], (scoped) => {
    const clientModules = scoped !== null && scoped !== undefined ? scoped.clientModules : undefined
    if (clientModules === null || clientModules === undefined) {
      warn('clientModules unavailable, client entry not tracked')
      return
    }
    /** 读取 graph 里 id === CLIENT_MODULE_ID 的 entry（任何异常都返回 null）。 */
    const readClientEntry = () => {
      try {
        if (typeof clientModules.graph !== 'function') return null
        const graph = clientModules.graph()
        const entries = graph !== null && typeof graph === 'object' && Array.isArray(graph.entries) ? graph.entries : []
        for (const candidate of entries) {
          if (candidate === null || typeof candidate !== 'object' || candidate.id !== CLIENT_MODULE_ID) continue
          return {
            url: typeof candidate.url === 'string' ? candidate.url : String(candidate.url === undefined ? '' : candidate.url),
            rev: typeof candidate.rev === 'string' ? candidate.rev : String(candidate.rev === undefined ? '' : candidate.rev),
          }
        }
        return null
      } catch (error) {
        warn('clientModules.graph() failed', error)
        return null
      }
    }
    /** 重新读取并写状态文件。 */
    const refresh = () => {
      if (store === null) return
      try {
        const clientEntry = readClientEntry()
        store.patch({ clientEntry, clientEntryInGraph: clientEntry !== null })
      } catch (error) {
        warn('failed to refresh client entry status', error)
      }
    }
    refresh()
    try {
      if (typeof clientModules.onGraphChanged !== 'function') return
      const unsubscribe = clientModules.onGraphChanged(() => {
        try {
          refresh()
        } catch (error) {
          warn('clientModules.onGraphChanged handler failed', error)
        }
      })
      bindDisposer(scoped, unsubscribe, 'clientModules.onGraphChanged')
    } catch (error) {
      warn('clientModules.onGraphChanged unavailable', error)
    }
  }, 'clientModules')
}

/**
 * 插件入口：注册投影 + 验证路由 + client graph 跟踪；任何异常都不外抛。
 * @param {object} ctx - cordis context。
 */
export function apply(ctx) {
  let store = null
  try {
    store = createStatusStore()
  } catch (error) {
    warn('failed to initialise status store', error)
  }
  try {
    registerProjection(ctx, store)
  } catch (error) {
    warn('projection setup failed', error)
  }
  try {
    registerStatusRoute(ctx, store)
  } catch (error) {
    warn('status route setup failed', error)
  }
  try {
    registerSubagentRoute(ctx)
  } catch (error) {
    warn('subagent route setup failed', error)
  }
  try {
    trackClientGraph(ctx, store)
  } catch (error) {
    warn('client graph setup failed', error)
  }
}

export default { name, apply }
