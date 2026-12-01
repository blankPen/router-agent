import { join } from 'node:path'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine } from '@router-agent/core-service/engine.js'
import { CoreService } from '@router-agent/core-service/service.js'
import { createCoreServer } from '@router-agent/core-service/server/server.js'
import type { ServiceConfig } from '@router-agent/core-service/config.js'
import { defaultServiceConfig } from '@router-agent/core-service/config.js'
import { loadConfig, policyOf, projectsForRuntime, type AppConfig } from '../config.js'
import { createLogger, type CliIo } from './index.js'
import { logLevelOf } from '../router/log-levels.js'

/**
 * `ra core serve`：把核心服务单独跑起来。
 *
 * 服务只认工单与路由：消息从 HTTP 进、活从 HTTP 领、上报从 HTTP 回。
 * 通道与执行者都是它的客户端，谁在哪儿跑都不影响它。
 */

export interface CoreServeOptions {
  port?: string
  host?: string
  token?: string
}

/** 默认端口：与面板端口（3083）分开，避免两个服务抢同一个端口。 */
export const DEFAULT_CORE_PORT = 8787
export const DEFAULT_CORE_HOST = '127.0.0.1'

/** 宿主配置 → 核心服务配置：项目清单、群绑定与准入策略都从宿主配置折算。 */
export function serviceConfigOf(config: AppConfig): ServiceConfig {
  const base = defaultServiceConfig()
  const projects = projectsForRuntime(config).map(project => ({
    name: project.name,
    repo: project.repo,
    baseBranch: project.defaultBranch,
  }))
  const bindings = config.feishu.chats
    .filter(chat => chat.repo)
    .map(chat => ({
      conversationId: chat.chat,
      project: chat.repo,
      ...(chat.branch ? { baseBranch: chat.branch } : {}),
    }))
  return {
    ...base,
    policy: policyOf(config),
    projects,
    bindings,
  }
}

export async function cmdCoreServe(home: string, opts: CoreServeOptions, output: CliIo): Promise<number> {
  const logger = createLogger(home, output)
  const config = loadConfig(home, process.env, { logger })
  const port = Number(opts.port ?? DEFAULT_CORE_PORT)
  const host = opts.host ?? DEFAULT_CORE_HOST
  const token = (opts.token ?? config.core.token).trim()
  if (!Number.isFinite(port) || port < 0 || port > 65_535) {
    output.stderr(`端口不合法：${opts.port}`)
    return 2
  }

  const store = new Store(join(home, 'state.db'))
  const sink = (event: { event: string; [key: string]: unknown }): void => {
    const { event: name, ...extra } = event
    const level = logLevelOf(name)
    if (level === 'warn') logger.warn(name, extra)
    else if (level === 'error') logger.error(name, extra)
    else logger.info(name, extra)
  }
  const engine = new Engine({
    store,
    policy: policyOf(config),
    onEvent: sink,
  })
  const serviceConfig = serviceConfigOf(config)
  const service = new CoreService({
    store,
    engine,
    config: serviceConfig,
    logger,
    onEvent: sink,
    publicBaseUrl: `http://${host}:${port}`,
    workersDir: join(home, 'workers'),
  })
  const server = createCoreServer({ service, logger, ...(token ? { token } : {}) })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolve)
  })
  logger.info('core:serve-started', {
    host,
    port,
    auth: Boolean(token),
    projects: serviceConfig.projects.map(project => project.name),
  })
  output.stdout(`核心服务已启动：http://${host}:${port}`)
  if (!token && host !== DEFAULT_CORE_HOST) {
    output.stderr('警告：对外监听却没有设置访问令牌，任何人都能读写工单。')
  }
  return 0
}
