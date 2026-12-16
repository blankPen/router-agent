import type { Ticket } from '@router-agent/core/model.js'
import type { ExecutorRow } from '../store/db.js'
import type { ProjectConfig, RoutingConfig } from '../config.js'

/**
 * 执行者路由：这张工单交给谁去干。
 *
 * 优先级：
 * 工单已定的执行者 > 项目的执行者 > 项目的标签 > 路由默认 > 无。
 * 找不到执行者时工单留在「待办」，等执行者注册上来再派 —— 不猜。
 */

export interface ExecutorTarget {
  id: string
  labels?: string[]
}

/** 这个执行者能不能接这张工单：看标签有没有交集。 */
export function executorMatches(executor: ExecutorRow, ticket: Ticket): boolean {
  if (!ticket.executor) return true
  if (ticket.executor.id === executor.id) return true
  const wanted = ticket.executor.labels ?? []
  if (wanted.length === 0) return false
  return wanted.some(label => executor.labels.includes(label))
}

/** 给工单选一个执行者；选不出来返回 undefined。 */
export function pickExecutor(input: {
  ticket: Ticket
  project?: ProjectConfig
  executors: ExecutorRow[]
  routing: RoutingConfig
}): ExecutorTarget | undefined {
  const { ticket, project, executors, routing } = input
  if (executors.length === 0) return undefined

  if (ticket.executor?.id) {
    const found = executors.find(executor => executor.id === ticket.executor!.id)
    if (found) return { id: found.id, ...(found.labels.length > 0 ? { labels: found.labels } : {}) }
  }

  if (project?.executorId) {
    const found = executors.find(executor => executor.id === project.executorId)
    if (found) return { id: found.id, ...(found.labels.length > 0 ? { labels: found.labels } : {}) }
  }

  if (project?.executorLabels?.length) {
    const found = executors.find(executor => project.executorLabels!.some(label => executor.labels.includes(label)))
    if (found) return { id: found.id, ...(found.labels.length > 0 ? { labels: found.labels } : {}) }
  }

  if (routing.defaultExecutorId) {
    const found = executors.find(executor => executor.id === routing.defaultExecutorId)
    if (found) return { id: found.id, ...(found.labels.length > 0 ? { labels: found.labels } : {}) }
  }

  return undefined
}

/** 执行者当前在办多少张工单（按心跳里报的活跃工单算）。 */
export function activeCount(executor: ExecutorRow): number {
  return executor.activeTickets.length
}
