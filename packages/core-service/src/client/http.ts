import type { Assignment, Input, Ticket } from '@router-agent/core/model.js'
import type {
  AppendInputInput,
  CoreClient,
  CreateTicketInput,
  ExecutorInfo,
  ExecutorRecord,
  HeartbeatPayload,
  IncomingMessage,
  IngestResult,
  OutboxMessage,
  OutboxQuery,
  ReportPayload,
  TicketDetail,
  TicketQuery,
  WorkItem,
} from '@router-agent/core/protocol.js'
import type { ServiceConfig } from '../config.js'

/**
 * 走 HTTP 访问核心服务的客户端。
 *
 * 宿主用它在「服务在另一台机器上」时访问工单状态；
 * 本机部署时用 `CoreService` 直连，行为必须一致。
 */

export interface HttpCoreClientOptions {
  /** 服务地址，例如 `http://127.0.0.1:8787`。 */
  baseUrl: string
  /** 访问令牌；服务开了鉴权时必填。 */
  token?: string
  /** 注入的 fetch；测试与自定义代理用。 */
  fetch?: typeof globalThis.fetch
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number
}

export class HttpCoreClient implements CoreClient {
  readonly transport = 'http' as const
  private baseUrl: string
  private token?: string
  private fetchImpl: typeof globalThis.fetch
  private timeoutMs: number

  constructor(options: HttpCoreClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.token = options.token
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
  }

  /* ------------------------------------------------------------- 消息进 */

  async ingestMessage(message: IncomingMessage): Promise<IngestResult> {
    return this.request<IngestResult>('POST', '/v1/messages', message)
  }

  /* ------------------------------------------------------------- 工单管理 */

  async listTickets(query: TicketQuery = {}): Promise<Ticket[]> {
    const params = new URLSearchParams()
    if (query.stage) params.set('stage', query.stage)
    if (query.conversationId) params.set('conversationId', query.conversationId)
    if (query.executorId) params.set('executorId', query.executorId)
    if (query.project) params.set('project', query.project)
    if (query.limit) params.set('limit', String(query.limit))
    const suffix = params.toString() ? `?${params.toString()}` : ''
    const body = await this.request<{ tickets: Ticket[] }>('GET', `/v1/tickets${suffix}`)
    return body.tickets
  }

  async getTicket(ticketId: string): Promise<TicketDetail | null> {
    try {
      return await this.request<TicketDetail>('GET', `/v1/tickets/${encodeURIComponent(ticketId)}`)
    } catch (error) {
      // 服务用 404 表示「没有这张单」，对客户端就是 null，不是异常。
      if (error instanceof CoreHttpError && error.status === 404) return null
      throw error
    }
  }

  async createTicket(input: CreateTicketInput): Promise<Ticket> {
    const body = await this.request<{ ticket: Ticket }>('POST', '/v1/tickets', input)
    return body.ticket
  }

  async appendInput(ticketId: string, input: AppendInputInput): Promise<Input> {
    const body = await this.request<{ input: Input }>(
      'POST',
      `/v1/tickets/${encodeURIComponent(ticketId)}/inputs`,
      input,
    )
    return body.input
  }

  async stopTicket(ticketId: string, reason: string): Promise<Ticket> {
    const body = await this.request<{ ticket: Ticket }>(
      'POST',
      `/v1/tickets/${encodeURIComponent(ticketId)}/close`,
      { reason },
    )
    return body.ticket
  }

  /* --------------------------------------------------------------- 出站 */

  async pollOutbox(query: OutboxQuery = {}): Promise<OutboxMessage[]> {
    const params = new URLSearchParams()
    if (query.channelKind) params.set('channelKind', query.channelKind)
    if (query.after) params.set('after', query.after)
    if (query.limit) params.set('limit', String(query.limit))
    const suffix = params.toString() ? `?${params.toString()}` : ''
    const body = await this.request<{ items: OutboxMessage[] }>('GET', `/v1/outbox${suffix}`)
    return body.items
  }

  async ackOutbox(id: string): Promise<void> {
    await this.request('POST', `/v1/outbox/${encodeURIComponent(id)}/ack`)
  }

  async failOutbox(id: string, error: string): Promise<void> {
    await this.request('POST', `/v1/outbox/${encodeURIComponent(id)}/fail`, { error })
  }

  /* ------------------------------------------------------------- 执行者 */

  async registerExecutor(info: ExecutorInfo): Promise<void> {
    await this.request('POST', '/v1/executors/register', info)
  }

  async listExecutors(): Promise<ExecutorRecord[]> {
    const body = await this.request<{ executors: ExecutorRecord[] }>('GET', '/v1/executors')
    return body.executors
  }

  async pollWork(executorId: string, opts: { waitMs?: number } = {}): Promise<WorkItem[]> {
    const params = new URLSearchParams({ executorId })
    if (opts.waitMs) params.set('wait', String(opts.waitMs))
    const body = await this.request<{ items: WorkItem[] }>('GET', `/v1/executors/queue?${params.toString()}`)
    return body.items
  }

  async claimWork(input: { executorId: string; ticketId: string; handle: string; workdir: string }): Promise<Assignment> {
    const body = await this.request<{ assignment: Assignment }>('POST', '/v1/executors/claim', input)
    return body.assignment
  }

  async updateAssignment(assignmentId: string, update: { handle: string; workdir: string }): Promise<void> {
    await this.request('POST', `/v1/executors/assignments/${encodeURIComponent(assignmentId)}`, update)
  }

  async ackInputs(assignmentId: string, inputIds: string[]): Promise<void> {
    await this.request('POST', '/v1/executors/ack', { assignmentId, inputIds })
  }

  async report(payload: ReportPayload): Promise<void> {
    await this.request('POST', '/v1/reports', payload)
  }

  async heartbeat(payload: HeartbeatPayload): Promise<void> {
    await this.request('POST', '/v1/executors/heartbeat', payload)
  }

  /* --------------------------------------------------------------- 配置 */

  async getConfig(): Promise<ServiceConfig> {
    const body = await this.request<{ config: ServiceConfig }>('GET', '/v1/config')
    return body.config
  }

  async updateConfig(config: ServiceConfig): Promise<ServiceConfig> {
    const body = await this.request<{ config: ServiceConfig }>('PUT', '/v1/config', config)
    return body.config
  }

  /* --------------------------------------------------------------- 内部 */

  private async request<T = unknown>(method: string, path: string, payload?: unknown): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' }
    if (payload !== undefined) headers['Content-Type'] = 'application/json'
    if (this.token) headers.Authorization = `Bearer ${this.token}`
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers,
        ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        signal: controller.signal,
      })
    } catch (error) {
      throw new CoreHttpError(`core:unreachable`, 0, error instanceof Error ? error.message : String(error))
    } finally {
      clearTimeout(timer)
    }
    const text = await response.text()
    let body: unknown = {}
    try {
      body = text ? JSON.parse(text) : {}
    } catch {
      body = {}
    }
    if (!response.ok) {
      const code = typeof (body as { error?: string }).error === 'string' ? (body as { error: string }).error : `http:${response.status}`
      const detail = typeof (body as { message?: string }).message === 'string' ? (body as { message: string }).message : code
      throw new CoreHttpError(code, response.status, detail)
    }
    return body as T
  }
}

/**
 * HTTP 失败。
 *
 * `message` 固定是服务的错误码（跨进程稳定，宿主据此分支）；
 * 服务给的中文说明放在 `detail` 里，只用于日志。
 */
export class CoreHttpError extends Error {
  readonly code: string
  readonly status: number
  readonly detail: string

  constructor(code: string, status: number, detail: string) {
    super(code)
    this.name = 'CoreHttpError'
    this.code = code
    this.status = status
    this.detail = detail
  }
}
