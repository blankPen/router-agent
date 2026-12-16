import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { logDimensions } from '@router-agent/core/events.js'
import type { Logger } from '@router-agent/infra/logger.js'

/**
 * 独立部署时的事件日志。
 *
 * 与宿主面板写的 `router-agent.log` 同一套格式（一行一个 JSON），
 * 但落在自己的目录里：`<home>/logs/core-service.log`。
 */

/** 事件日志文件：独立部署的核心服务用它落盘。 */
export function createFileLogger(home: string): Logger {
  const dir = join(home, 'logs')
  const path = join(dir, 'core-service.log')
  const write = (level: string, message: string, extra?: Record<string, unknown>): void => {
    // message 永远是事件名；业务字段里的 message 改写成 detail，避免把事件名冲掉。
    const { message: detail, ...rest } = extra ?? {}
    const dimensions = logDimensions(message, rest)
    const line = JSON.stringify({
      at: new Date().toISOString(),
      level,
      domain: dimensions.domain,
      event: dimensions.event,
      category: dimensions.category,
      message,
      ...(detail === undefined ? {} : { detail }),
      ...(dimensions.trace ? { trace: dimensions.trace } : {}),
      ...rest,
    })
    try {
      mkdirSync(dir, { recursive: true })
      appendFileSync(path, `${line}\n`)
    } catch {
      // 日志失败不影响主流程
    }
  }
  return {
    info: (message, extra) => write('info', message, extra),
    warn: (message, extra) => write('warn', message, extra),
    error: (message, extra) => write('error', message, extra),
  }
}
