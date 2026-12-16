/**
 * 核心服务的跨进程契约。
 *
 * 这里只放「跨进程要传的东西」：中立 DTO、客户端接口、错误码。
 * 不放飞书 / open_id / 某个 CLI 的概念 —— 内核不知道外面是什么通道、什么执行器。
 */

import type { Assignment, Input, InputKind, Mandate, Report, ReportState, Ticket } from './model.js'
import type { ReplyBlock } from './reply.js'
import type { ServiceConfig } from './config.js'

/* ------------------------------------------------------------------ 入站 */

/** 通道侧送进来的一条外部消息。 */
export interface IncomingMessage {
  /** 通道实例 id（feishu / slack …）；与 messageId 一起构成幂等键。 */
  channelId: string
  /** 通道自己的消息 id；同一通道内唯一且稳定。 */
  messageId: string
  /** 中立会话（话题）id；跨通道通用，不要求长得像 chat_id。 */
  conversationId: string
  conversationTitle?: string
  actor: {
    id: string
    name?: string
    /** 通道侧解析出的身份类型；内核不认任何平台的用户名册。 */
    kind: 'human' | 'bot' | 'service'
    /** 通道侧解析出的授权级别；内核只看 admin / member。 */
    authority: 'admin' | 'member'
  }
  text: string
  addressed: 'mention' | 'direct' | 'none'
  attachments?: { id: string; mimeType?: string; name?: string }[]
  /** 通道私有载荷，原样存下便于回放。 */
  raw?: unknown
  occurredAt: string
}

const ADDRESSED = new Set(['mention', 'direct', 'none'])
const ACTOR_KINDS = new Set(['human', 'bot', 'service'])
const AUTHORITIES = new Set(['admin', 'member'])

function requireText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('message:missing-field')
  return value
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

/**
 * 校验并归一一条入站消息。
 *
 * 通道侧只需要填必填字段，其余按保守默认值补齐：
 * 没声明权限一律按普通成员处理（宁可少接单，不可误接单）。
 */
export function normalizeIncomingMessage(raw: unknown, now: () => string = () => new Date().toISOString()): IncomingMessage {
  if (!raw || typeof raw !== 'object') throw new Error('message:invalid')
  const doc = raw as Record<string, unknown>
  const actorRaw = (doc.actor ?? {}) as Record<string, unknown>
  const addressed = typeof doc.addressed === 'string' && ADDRESSED.has(doc.addressed) ? (doc.addressed as IncomingMessage['addressed']) : 'none'
  const kind = typeof actorRaw.kind === 'string' && ACTOR_KINDS.has(actorRaw.kind) ? (actorRaw.kind as IncomingMessage['actor']['kind']) : 'human'
  const authority =
    typeof actorRaw.authority === 'string' && AUTHORITIES.has(actorRaw.authority)
      ? (actorRaw.authority as IncomingMessage['actor']['authority'])
      : 'member'
  return {
    channelId: requireText(doc.channelId),
    messageId: requireText(doc.messageId),
    conversationId: requireText(doc.conversationId),
    ...(optionalText(doc.conversationTitle) ? { conversationTitle: optionalText(doc.conversationTitle)! } : {}),
    actor: {
      id: requireText(actorRaw.id),
      ...(optionalText(actorRaw.name) ? { name: optionalText(actorRaw.name)! } : {}),
      kind,
      authority,
    },
    text: typeof doc.text === 'string' ? doc.text : '',
    addressed,
    ...(Array.isArray(doc.attachments) ? { attachments: doc.attachments as IncomingMessage['attachments'] } : {}),
    ...(doc.raw !== undefined ? { raw: doc.raw } : {}),
    occurredAt: optionalText(doc.occurredAt) ?? now(),
  }
}

/** 入站幂等键：同一通道的同一条消息只会入库一次。 */
export function incomingKey(message: Pick<IncomingMessage, 'channelId' | 'messageId'>): string {
  return `${message.channelId}:${message.messageId}`
}

/* ------------------------------------------------------------------ 判定 */

/** 服务对一条消息的判定结果。 */
export interface DecisionOutcome {
  kind: 'accept' | 'reply' | 'ignore' | 'unavailable'
  /** 判定依据，写进日志与决策记录。 */
  reason: string
  /** accept 时：工单标题。 */
  title?: string
  /** accept 时：授权范围。 */
  scope?: string
  /** accept 时：归属项目。 */
  project?: string
  /** accept 时：起始分支。 */
  baseBranch?: string
  /** reply 时：给用户看的话。 */
  reply?: string
}

/* --------------------------------------------------------------- 执行者 */

/** 执行者自报的身份与能力。 */
export interface ExecutorInfo {
  id: string
  /** 路由标签；工单按标签匹配执行者。 */
  labels?: string[]
  /** 执行者背后的运行时 id（宿主侧用；远端执行者可留空）。 */
  runtimeId?: string
  maxConcurrency?: number
  capabilities?: {
    liveStatus?: boolean
    cleanup?: boolean
    prLink?: boolean
  }
}

/** 执行者领到的活：工单契约 + 待投递输入。 */
export interface WorkItem {
  assignmentId: string
  ticketId: string
  /** 工单本体；执行者据此建工作副本、回报进展。 */
  ticket: Ticket
  title: string
  /** 授权范围：这份工作允许做什么。 */
  scope: string
  /** 发起人原话：需求的唯一依据。 */
  request?: string
  /** 源仓库与起始分支；执行者自己决定工作副本怎么建。 */
  repo: string
  baseBranch: string
  workBranch: string
  /** 中立任务契约正文：做什么 + 怎么上报。执行者原样交给 agent。 */
  contract: string
  tools: {
    fileAccess: 'read-only' | 'read-write'
    shell: 'deny' | 'allowlist' | 'allow'
    shellAllow?: string[]
    allowNetwork: boolean
  }
  /** 上报通道：worker 用它把进展发回服务。 */
  report: { endpoint: string; token?: string; statePath: string }
  inputs: { id: string; kind: InputKind; text: string }[]
}

/**
 * 执行者上报载荷。
 *
 * 字段名与现有 `ra report` / `ra reply` 完全一致 —— 那是已经在跑的跨进程契约，
 * 核心服务直接复用，老 worker 不用改一行。
 */
export interface ReportPayload {
  ticketId: string
  assignmentId?: string
  turn?: number
  state: ReportState
  summary: string
  humanAction?: string
  prNumber?: number
  prUrl?: string
  uiChange?: boolean
  reply?: string
  replyPayload?: { blocks: ReplyBlock[]; fallbackText: string }
  ackedInputs: string[]
  updatedAt?: string
}

const REPORT_STATES = new Set<ReportState>(['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'])

/** 校验并归一一条上报；不合法直接抛错，由服务端转成 400。 */
export function normalizeReportPayload(raw: unknown): ReportPayload {
  if (!raw || typeof raw !== 'object') throw new Error('report:invalid')
  const doc = raw as Record<string, unknown>
  const ticketId = typeof doc.ticketId === 'string' ? doc.ticketId.trim() : ''
  if (!ticketId) throw new Error('report:missing-field')
  const state = doc.state as ReportState
  if (!REPORT_STATES.has(state)) throw new Error('report:invalid-state')
  const prNumber = doc.prNumber === undefined || doc.prNumber === null ? undefined : Number(doc.prNumber)
  return {
    ticketId,
    ...(typeof doc.assignmentId === 'string' && doc.assignmentId ? { assignmentId: doc.assignmentId } : {}),
    ...(doc.turn === undefined || doc.turn === null ? {} : { turn: Number(doc.turn) }),
    state,
    summary: typeof doc.summary === 'string' ? doc.summary : '',
    ...(typeof doc.humanAction === 'string' && doc.humanAction ? { humanAction: doc.humanAction } : {}),
    ...(prNumber !== undefined && Number.isFinite(prNumber) ? { prNumber } : {}),
    ...(typeof doc.prUrl === 'string' && doc.prUrl ? { prUrl: doc.prUrl } : {}),
    ...(typeof doc.uiChange === 'boolean' ? { uiChange: doc.uiChange } : {}),
    ...(typeof doc.reply === 'string' && doc.reply ? { reply: doc.reply } : {}),
    ...(doc.replyPayload && typeof doc.replyPayload === 'object' ? { replyPayload: doc.replyPayload as ReportPayload['replyPayload'] } : {}),
    ackedInputs: Array.isArray(doc.ackedInputs) ? doc.ackedInputs.filter((id): id is string => typeof id === 'string') : [],
    ...(typeof doc.updatedAt === 'string' ? { updatedAt: doc.updatedAt } : {}),
  }
}

/** 服务侧记下的执行者状态。 */
export interface ExecutorRecord {
  id: string
  labels: string[]
  runtimeId?: string
  maxConcurrency: number
  phase: string
  activeTickets: string[]
  lastActivityAt?: string
  lastSeenAt: string
}

/** 执行者心跳：服务靠它判断执行者是否还活着。 */
export interface HeartbeatPayload {
  executorId: string
  phase: 'starting' | 'running' | 'blocked' | 'exited' | 'lost' | 'unknown'
  /** 最后一次可观测活动时间（ISO）。 */
  lastActivityAt?: string
  /** 正在执行的工单。 */
  activeTickets?: string[]
}

/* --------------------------------------------------------------- 出站 */

/** 服务写进出站队列、等着通道取走的一条消息。 */
export interface OutboxMessage {
  id: string
  /** 幂等键；同一 key 只发一次。 */
  key: string
  /** 通道实现 id（适配器的 id）。 */
  channelKind: string
  /** 通道实例 id。 */
  channelId: string
  /** 会话（话题）id。 */
  threadId: string
  text: string
  blocks?: ReplyBlock[]
  /** 触发这条回复的用户消息；回复成功后通道侧据此撤销回执。 */
  originMessageId?: string
}

export interface OutboxQuery {
  channelKind?: string
  /** 只取这个游标之后的消息。 */
  after?: string
  limit?: number
}

/* --------------------------------------------------------------- 工单 */

export interface TicketQuery {
  stage?: Ticket['stage']
  conversationId?: string
  executorId?: string
  project?: string
  limit?: number
}

export interface TicketDetail {
  ticket: Ticket
  mandate?: Mandate
  assignment?: Assignment
  inputs?: Input[]
  reports?: Report[]
}

/** 直接建单（自动化、外部系统）。 */
export interface CreateTicketInput {
  title: string
  scope?: string
  request?: string
  project?: string
  repo?: string
  branch?: string
  executorId?: string
  conversationId?: string
  channelId?: string
  actor?: { id: string; name?: string }
  /** 幂等键；同一个 externalId 重复提交只建一张单。 */
  externalId?: string
}

export interface AppendInputInput {
  kind: InputKind
  text: string
  /** 来源标识；同一条外部消息只入库一次。 */
  sourceKey?: string
}

/* ------------------------------------------------------------- 客户端 */

/** 消息进：通道桥接用。 */
export interface MessageClient {
  ingestMessage(message: IncomingMessage): Promise<IngestResult>
}

/** 一次接入的结果。 */
export interface IngestResult {
  /** 是否首次入库；false 表示重复投递被去重。 */
  accepted: boolean
  messageId: string
  /** 服务给出的判定（若已完成研判）。 */
  outcome?: DecisionOutcome
  /** 建出来的工单。 */
  ticket?: Ticket
}

/** 工单管理：面板、CLI、自动化用。 */
export interface TicketClient {
  listTickets(query?: TicketQuery): Promise<Ticket[]>
  getTicket(ticketId: string): Promise<TicketDetail | null>
  createTicket(input: CreateTicketInput): Promise<Ticket>
  appendInput(ticketId: string, input: AppendInputInput): Promise<Input>
  stopTicket(ticketId: string, reason: string): Promise<Ticket>
}

/** 出站：通道桥接轮询。 */
export interface OutboxClient {
  pollOutbox(query: OutboxQuery): Promise<OutboxMessage[]>
  ackOutbox(id: string): Promise<void>
  failOutbox(id: string, error: string): Promise<void>
}

/** 执行：执行者用。 */
export interface ExecutionClient {
  registerExecutor(info: ExecutorInfo): Promise<void>
  /** 当前登记的执行者。 */
  listExecutors(): Promise<ExecutorRecord[]>
  pollWork(executorId: string, opts?: { waitMs?: number }): Promise<WorkItem[]>
  /** 领单：把工单绑到这个执行者名下并开出派工记录。 */
  claimWork(input: { executorId: string; ticketId: string; handle: string; workdir: string }): Promise<Assignment>
  /** 领单后回填运行时句柄与工作目录；句柄拿到前先占位。 */
  updateAssignment(assignmentId: string, update: { handle: string; workdir: string }): Promise<void>
  ackInputs(assignmentId: string, inputIds: string[]): Promise<void>
  report(payload: ReportPayload): Promise<void>
  heartbeat(payload: HeartbeatPayload): Promise<void>
}

/**
 * 配置：面板与 CLI 用。
 *
 * 服务配置（项目清单、会话绑定、路由规则）也是跨进程契约的一部分，
 * 所以它的形状放在 core 包里，客户端接口才能引用它。
 */
export interface ConfigClient {
  getConfig(): Promise<ServiceConfig>
  updateConfig(config: ServiceConfig): Promise<ServiceConfig>
}

/**
 * 核心服务的统一客户端接口。
 *
 * 宿主只通过它访问工单状态：`LocalCoreClient` 进程内直连，`HttpCoreClient` 走网络。
 * 两种实现必须对同一组操作给出相同结果 —— 这是本仓库的核心契约测试。
 */
export interface CoreClient extends MessageClient, TicketClient, OutboxClient, ExecutionClient, ConfigClient {
  /** 底层实现的名字，写进日志便于排查「到底走的是本地还是远程」。 */
  readonly transport: 'local' | 'http'
}

/* ------------------------------------------------------------- 错误码 */

/** 服务的错误码；跨进程稳定，前端与 CLI 靠它分支。 */
export const CORE_ERROR_CODES = [
  'message:invalid',
  'message:missing-field',
  'report:invalid',
  'report:missing-field',
  'report:invalid-state',
  'ticket:not-found',
  'ticket:closed',
  'ticket:pr-open',
  'assignment:not-found',
  'executor:not-found',
  'auth:required',
  'not-found',
] as const

export type CoreErrorCode = (typeof CORE_ERROR_CODES)[number]
