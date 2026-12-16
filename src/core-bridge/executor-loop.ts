import type { Assignment } from '#core/model.js'
import type { CoreClient, WorkItem } from '#core/protocol.js'
import { errorMessage, noopLogger, type Logger } from '#infra/logger.js'
import type { WorkerContext, WorkerRef, WorkerRuntime } from '#runtime/port.js'

/**
 * 执行者桥接：把核心服务的活交给本地运行时跑。
 *
 * 服务只发号施令，不认识 Claude Code / Codex / Orca；
 * 这里负责领单、起运行时、投递输入、回报状态。
 * Worker 自己的进展上报直接打服务（`/v1/reports`），这条循环不重复上报。
 */

export interface ExecutorLoopOptions {
  client: CoreClient
  runtime: WorkerRuntime
  /** 执行者 id；同机不同运行时用不同 id 区分。 */
  executorId: string
  /** 路由标签；工单按标签匹配执行者。 */
  labels?: string[]
  /** 同时最多跑几张工单。 */
  maxConcurrency?: number
  logger?: Logger
  clock?: () => string
}

interface ActiveWork {
  assignment: Assignment
  ref: WorkerRef
}

export class ExecutorLoop {
  private readonly client: CoreClient
  private readonly runtime: WorkerRuntime
  private readonly executorId: string
  private readonly labels: string[]
  private readonly maxConcurrency: number
  private readonly logger: Logger
  private readonly clock: () => string
  private readonly active = new Map<string, ActiveWork>()

  constructor(options: ExecutorLoopOptions) {
    this.client = options.client
    this.runtime = options.runtime
    this.executorId = options.executorId
    this.labels = options.labels ?? []
    this.maxConcurrency = options.maxConcurrency ?? 1
    this.logger = options.logger ?? noopLogger
    this.clock = options.clock ?? (() => new Date().toISOString())
  }

  /** 登记自己；服务靠它把工单派给这个执行者。 */
  async register(): Promise<void> {
    await this.client.registerExecutor({
      id: this.executorId,
      labels: this.labels,
      runtimeId: this.runtime.id,
      maxConcurrency: this.maxConcurrency,
    })
    this.logger.info('executor:registered', { executorId: this.executorId, runtime: this.runtime.id, labels: this.labels })
  }

  /** 跑一轮：领单、起运行时、投递输入；已关单的活收尾。返回新起的工单数。 */
  async tick(): Promise<number> {
    await this.reapClosed()
    const work = await this.client.pollWork(this.executorId)
    let started = 0
    for (const item of work) {
      if (this.active.has(item.ticketId)) continue
      if (this.active.size >= this.maxConcurrency) break
      if (await this.start(item)) started += 1
    }
    return started
  }

  /** 心跳：告诉服务自己还活着、正在跑哪些工单。 */
  async heartbeat(phase: 'starting' | 'running' | 'blocked' | 'exited' | 'lost' | 'unknown' = 'running'): Promise<void> {
    await this.client.heartbeat({
      executorId: this.executorId,
      phase,
      activeTickets: [...this.active.keys()],
      lastActivityAt: this.clock(),
    })
  }

  /** 停止全部在跑的工单。 */
  async stop(reason: string): Promise<void> {
    for (const [ticketId, work] of this.active) {
      try {
        await this.runtime.stop(work.ref, reason)
      } catch (error) {
        this.logger.warn('executor:stop-failed', { ticketId, message: errorMessage(error) })
      }
    }
    this.active.clear()
  }

  /** 领一张单并把运行时拉起来。 */
  private async start(item: WorkItem): Promise<boolean> {
    let assignment: Assignment
    try {
      // 先占位：句柄要等运行时起来才有。
      assignment = await this.client.claimWork({
        executorId: this.executorId,
        ticketId: item.ticketId,
        handle: '',
        workdir: '',
      })
    } catch (error) {
      // 别人先领走了是常态，不用当异常。
      this.logger.info('executor:claim-skipped', { ticketId: item.ticketId, message: errorMessage(error) })
      return false
    }
    const ctx: WorkerContext = {
      ticket: item.ticket,
      assignment,
      workdir: '',
      brief: {
        ticketId: item.ticketId,
        title: item.title,
        scope: item.scope,
        workBranch: item.workBranch,
        contract: item.contract,
      },
      report: { statePath: item.report.statePath, eventsPath: '' },
      tools: item.tools,
    }
    try {
      const started = await this.runtime.start(ctx)
      await this.client.updateAssignment(assignment.id, { handle: started.handle, workdir: started.workdir })
      const ref: WorkerRef = { handle: started.handle, ticketId: item.ticketId, workdir: started.workdir }
      this.active.set(item.ticketId, { assignment: { ...assignment, handle: started.handle, workdir: started.workdir }, ref })
      this.logger.info('executor:started', { ticketId: item.ticketId, handle: started.handle, workdir: started.workdir })
      if (item.inputs.length > 0) await this.deliver(item, ref)
      return true
    } catch (error) {
      this.logger.error('executor:launch-failed', { ticketId: item.ticketId, message: errorMessage(error) })
      return false
    }
  }

  /** 把待投递的输入交给运行时。 */
  private async deliver(item: WorkItem, ref: WorkerRef): Promise<void> {
    try {
      await this.runtime.deliver(ref, item.inputs.map(input => ({ id: input.id, kind: input.kind, text: input.text })))
    } catch (error) {
      this.logger.warn('executor:deliver-failed', { ticketId: item.ticketId, message: errorMessage(error) })
    }
  }

  /** 工单已关单就收掉对应的运行时；关单没停 worker 是最常见的「幽灵进程」来源。 */
  private async reapClosed(): Promise<void> {
    for (const [ticketId, work] of [...this.active]) {
      const detail = await this.client.getTicket(ticketId)
      if (!detail || detail.ticket.stage !== 'done') continue
      try {
        await this.runtime.stop(work.ref, 'ticket-closed')
      } catch (error) {
        this.logger.warn('executor:stop-failed', { ticketId, message: errorMessage(error) })
      }
      this.active.delete(ticketId)
    }
  }
}
