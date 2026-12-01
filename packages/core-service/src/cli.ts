import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { defaultServiceConfig, type ServiceConfig } from '@router-agent/core/config.js'
import { logLevelOf } from '@router-agent/core/events.js'
import { startCoreService } from './serve.js'
import { createFileLogger } from './file-logger.js'

/**
 * 核心服务的独立命令行入口。
 *
 * 装 `@router-agent/core-service` 之后用 `ra-core serve` 起服务，
 * 不需要装 router-agent：通道与执行者都是它的 HTTP 客户端。
 */

/** 默认端口：与面板端口（3083）分开，避免两个服务抢同一个端口。 */
export const DEFAULT_CORE_PORT = 8787
export const DEFAULT_CORE_HOST = '127.0.0.1'

/** 服务自己的配置文件：`<home>/core.yaml`。 */
export const CORE_CONFIG_FILE = 'core.yaml'

export interface CoreCliIo {
  stdout(message: string): void
  stderr(message: string): void
  env: NodeJS.ProcessEnv
}

/** 配置文件里的内容：服务自己的配置，不含宿主那套 AppConfig。 */
export interface CoreFileConfig {
  host?: string
  port?: number
  token?: string
  service?: Partial<ServiceConfig>
}

export interface CoreCliOptions {
  home: string
  host: string
  port: number
  token: string
  configPath: string
}

/** 读服务自己的配置文件；文件不存在时返回 null（用默认配置起服务）。 */
export function readCoreFile(path: string): CoreFileConfig | null {
  if (!existsSync(path)) return null
  const parsed = parseYaml(readFileSync(path, 'utf8')) as CoreFileConfig | null
  return parsed ?? {}
}

/** 配置文件 → 服务配置；没写的部分用默认策略补齐。 */
export function serviceConfigOf(file: CoreFileConfig | null): ServiceConfig {
  const base = defaultServiceConfig()
  const service = file?.service
  return {
    policy: service?.policy ?? base.policy,
    routing: { ...base.routing, ...(service?.routing ?? {}) },
    projects: service?.projects ?? base.projects,
    bindings: service?.bindings ?? base.bindings,
    ...(service?.llm ? { llm: service.llm } : {}),
  }
}

export function parseCoreArgs(args: string[], io: CoreCliIo): CoreCliOptions | null {
  const home = io.env.RA_HOME?.trim() || join(homedir(), '.router-agent')
  const options: CoreCliOptions = {
    home,
    host: DEFAULT_CORE_HOST,
    port: DEFAULT_CORE_PORT,
    token: '',
    configPath: '',
  }
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!
    const next = (): string => {
      const value = args[i + 1]
      if (value === undefined) {
        io.stderr(`参数缺值：${arg}`)
        return ''
      }
      i += 1
      return value
    }
    if (arg === '--home') options.home = next()
    else if (arg === '--host') options.host = next()
    else if (arg === '--port') options.port = Number(next())
    else if (arg === '--token') options.token = next()
    else if (arg === '--config') options.configPath = next()
    else {
      io.stderr(`不认识的参数：${arg}`)
      return null
    }
  }
  // 配置文件默认跟着 home 走；--config 指定的路径优先。
  if (!options.configPath) options.configPath = join(options.home, CORE_CONFIG_FILE)
  return options
}

/** 起服务并一直运行到进程被停掉。 */
export async function runCoreCli(argv: string[], io: CoreCliIo): Promise<number> {
  const [command, ...rest] = argv
  if (command !== 'serve') {
    io.stderr('用法：ra-core serve [--home <dir>] [--host <host>] [--port <port>] [--token <token>] [--config <file>]')
    return 2
  }
  const options = parseCoreArgs(rest, io)
  if (!options) return 2
  if (!Number.isFinite(options.port) || options.port < 0 || options.port > 65_535) {
    io.stderr(`端口不合法：${options.port}`)
    return 2
  }
  const file = readCoreFile(options.configPath)
  const token = options.token.trim() || (file?.token ?? '').trim()
  const logger = createFileLogger(options.home)
  const handle = await startCoreService({
    home: options.home,
    config: serviceConfigOf(file),
    host: options.host,
    port: options.port,
    ...(token ? { token } : {}),
    logger,
    onEvent: event => {
      const { event: name, ...extra } = event
      const level = logLevelOf(name)
      logger[level](name, extra)
    },
  })
  const config = await handle.service.getConfig()
  logger.info('core:serve-started', {
    host: options.host,
    port: options.port,
    auth: Boolean(token),
    projects: config.projects.map(project => project.name),
  })
  io.stdout(`核心服务已启动：http://${options.host}:${options.port}`)
  if (!token && options.host !== DEFAULT_CORE_HOST) {
    io.stderr('警告：对外监听却没有设置访问令牌，任何人都能读写工单。')
  }
  await new Promise<void>(resolve => handle.server.once('close', () => resolve()))
  return 0
}

/** bin 入口：把真实 IO 接上。 */
export async function main(argv: string[]): Promise<number> {
  return runCoreCli(argv, {
    stdout: message => process.stdout.write(`${message}\n`),
    stderr: message => process.stderr.write(`${message}\n`),
    env: process.env,
  })
}
