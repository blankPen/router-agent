import { join } from 'node:path'
import type { Server } from 'node:http'
import { Store } from './store/db.js'
import { Engine } from './engine.js'
import { CoreService } from './service.js'
import { createCoreServer } from './server/server.js'
import type { ServiceConfig } from '@router-agent/core/config.js'
import type { EventSink } from '@router-agent/core/events.js'
import type { Logger } from '@router-agent/infra/logger.js'

/**
 * 核心服务的组装入口。
 *
 * 宿主内嵌（`ra serve` 里的 CoreService）和独立部署（`ra-core serve`）
 * 走的是同一段装配逻辑，差别只在配置从哪来、令牌从哪来。
 */

export interface CoreServeOptions {
  /** 状态目录：state.db、执行者状态目录都落在这里。 */
  home: string
  config: ServiceConfig
  host: string
  /** 传 0 让系统选端口（测试用）。 */
  port: number
  token?: string
  logger?: Logger
  onEvent?: EventSink
}

export interface CoreServeHandle {
  service: CoreService
  server: Server
  close(): Promise<void>
}

/** 组装核心服务并把 HTTP 出口拉起来。 */
export async function startCoreService(options: CoreServeOptions): Promise<CoreServeHandle> {
  const store = new Store(join(options.home, 'state.db'))
  const engine = new Engine({
    store,
    policy: options.config.policy,
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
  })
  const service = new CoreService({
    store,
    engine,
    config: options.config,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    publicBaseUrl: `http://${options.host}:${options.port}`,
    workersDir: join(options.home, 'workers'),
  })
  const server = createCoreServer({
    service,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.token ? { token: options.token } : {}),
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port, options.host, resolve)
  })
  return {
    service,
    server,
    close: async () => {
      await new Promise<void>(resolve => server.close(() => resolve()))
      store.close()
    },
  }
}
