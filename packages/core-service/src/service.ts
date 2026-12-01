import type { Assignment, Input, Mandate, Report, Ticket, Trigger } from '@router-agent/core/model.js'
import { gate } from '@router-agent/core/policy.js'
import { messageContext, preview, type EventSink } from '@router-agent/core/events.js'
import {
  normalizeIncomingMessage,
  normalizeReportPayload,
  type AppendInputInput,
  type CoreClient,
  type CreateTicketInput,
  type DecisionOutcome,
  type ExecutorInfo,
  type ExecutorRecord,
  type HeartbeatPayload,
  type IncomingMessage,
  type IngestResult,
  type OutboxMessage,
  type OutboxQuery,
  type ReportPayload,
  type TicketDetail,
  type TicketQuery,
  type WorkItem,
} from '@router-agent/core/protocol.js'
import { errorMessage, noopLogger, type Logger } from '@router-agent/infra/logger.js'
import { Engine, type Clock, type IdGen } from './engine.js'
import type { Store } from './store/db.js'
import type { ProjectConfig, ServiceConfig } from './config.js'
import { findProject } from './config.js'
import type { DecisionProvider } from './decision/port.js'
import { HeuristicDecisionProvider } from './decision/heuristic.js'
import { pickExecutor, executorMatches } from './executor/queue.js'
import { projectByName, resolveTarget } from './routing/resolve.js'
import { renderNeutralBrief } from './routing/contract.js'

/**
 * 核心服务：工单 + 路由的内核实现。
 *
 * 三件事：
 * 1. 接入外部消息，判定要不要接单，接了就建单；
 * 2. 把工单路由给执行者，并生成中立工单简报；
 * 3. 收执行者的上报，刷新工单阶段，把要发的消息写进出站队列。
 *
 * 它不认识飞书，也不认识 Claude Code：通道与执行者都是它的客户端。
 */

export interface CoreServiceOptions {
  store: Store
  engine: Engine
  config: ServiceConfig
  clock?: Clock
  ids?: IdGen
  logger?: Logger
  /** 研判实现；不传就用规则研判器。 */
  decision?: DecisionProvider
  onEvent?: EventSink
  /** 服务对外地址；写进执行者的上报指令。 */
  publicBaseUrl?: string
  /** 执行者状态目录；上报不可达时执行者把状态落在这里。 */
  workersDir?: string
}

const defaultClock: Clock = { now: () => new Date().toISOString() }
const defaultIds: IdGen = { next: prefix => `${prefix}_${crypto.randomUUID()}` }

/** 工单默认工具策略：执行者按自家 CLI 映射。 */
const DEFAULT_TOOLS = {
  fileAccess: 'read-write' as const,
  shell: 'allowlist' as const,
  shellAllow: ['ra report', 'ra reply', 'git', 'gh', 'glab'],
  allowNetwork: true,
}

export class CoreService implements CoreClient {
  readonly transport = 'local' as const
  private store: Store
  private engine: Engine
  private config: ServiceConfig
  private clock: Clock
  private ids: IdGen
  private logger: Logger
  private decision: DecisionProvider
  private onEvent: EventSink
  private publicBaseUrl: string
  private workersDir: string

  constructor(options: CoreServiceOptions) {
    this.store = options.store
    this.engine = options.engine
    this.config = options.config
    this.clock = options.clock ?? defaultClock
    this.ids = options.ids ?? defaultIds
    this.logger = options.logger ?? noopLogger
    this.decision = options.decision ?? new HeuristicDecisionProvider()
    this.onEvent = options.onEvent ?? (() => {})
    this.publicBaseUrl = options.publicBaseUrl ?? 'http://127.0.0.1:8787'
    this.workersDir = options.workersDir ?? '/tmp/router-agent-workers'
  }

  /** 当前配置（只读拷贝语义：改配置走 updateConfig）。 */
  async getConfig(): Promise<ServiceConfig> {
    return this.config
  }

  async updateConfig(config: ServiceConfig): Promise<ServiceConfig> {
    this.config = config
    this.engine.updatePolicy(config.policy)
    this.store.setPolicy(config.policy)
    this.onEvent({ event: 'config:updated', version: config.policy.version })
    return config
  }

  /* ------------------------------------------------------------- 消息进 */

  async ingestMessage(raw: IncomingMessage): Promise<IngestResult> {
    const message = normalizeIncomingMessage(raw, () => this.clock.now())
    const trigger = this.triggerOf(message)
    const stored = this.engine.ingest(trigger)
    if (!stored) {
      this.onEvent({ event: 'trigger:duplicate', triggerId: trigger.id, ...messageContext(trigger) })
      return { accepted: false, messageId: message.messageId }
    }
    this.onEvent({
      event: 'trigger:ingested',
      triggerId: trigger.id,
      ...messageContext(trigger),
      text: preview(message.text, 120),
    })

    const gated = gate(trigger, this.config.policy)
    if (gated.action === 'ignore') {
      this.onEvent({ event: 'trigger:dropped', triggerId: trigger.id, reason: gated.reason, ...messageContext(trigger) })
      return { accepted: true, messageId: message.messageId, outcome: { kind: 'ignore', reason: gated.reason } }
    }
    if (gated.action === 'reply-only') {
      return { accepted: true, messageId: message.messageId, outcome: { kind: 'ignore', reason: gated.reason } }
    }

    // 上一条消息缺项目、这一条补齐：走草稿续接，不再重新研判。
    const draft = this.store.getDispatchDraft(message.conversationId, message.actor.id)
    if (draft) {
      const said = projectByName(message.text, this.config.projects)
      if (!said.project) {
        const reply = this.askProjectText()
        this.enqueueReply(trigger, reply, `draft:${message.conversationId}:${message.actor.id}`)
        return { accepted: true, messageId: message.messageId, outcome: { kind: 'reply', reason: 'dispatch:awaiting-project', reply } }
      }
      const ticket = await this.openTicket(trigger, {
        title: draft.task,
        scope: `完成：${draft.task}`,
        request: draft.task,
        project: said.project,
        baseBranch: said.project.baseBranch,
        reason: 'dispatch:draft-resolved',
      })
      this.store.clearDispatchDraft(message.conversationId, message.actor.id)
      return { accepted: true, messageId: message.messageId, outcome: { kind: 'accept', reason: 'dispatch:draft-resolved' }, ticket }
    }

    const outcome = await this.decision.decide({
      message,
      policy: this.config.policy,
      projects: this.config.projects,
      openTickets: this.store.listOpenTickets(),
    })
    this.onEvent({
      event: 'decision:resolved',
      triggerId: trigger.id,
      ...messageContext(trigger),
      outcome: outcome.kind,
      reason: preview(outcome.reason, 120),
      provider: this.decision.id,
    })

    if (outcome.kind === 'ignore') {
      return { accepted: true, messageId: message.messageId, outcome }
    }
    if (outcome.kind === 'unavailable') {
      const reply = `研判暂时不可用（${outcome.reason}），这条消息没有变成工单。`
      this.enqueueReply(trigger, reply, `decision:unavailable:${trigger.id}`)
      return { accepted: true, messageId: message.messageId, outcome: { ...outcome, reply } }
    }
    if (outcome.kind === 'reply') {
      const reply = outcome.reply ?? ''
      if (reply) this.enqueueReply(trigger, reply, `decision:reply:${trigger.id}`)
      return { accepted: true, messageId: message.messageId, outcome }
    }

    // accept：先定派工目标，缺项目就追问，不硬开单。
    const target = resolveTarget({
      conversationId: message.conversationId,
      text: message.text,
      projects: this.config.projects,
      bindings: this.config.bindings,
    })
    if (!target.project || target.missing) {
      const reply = target.missing === 'branch' ? this.askBranchText(target.project!) : this.askProjectText()
      this.store.saveDispatchDraft({
        chatId: message.conversationId,
        threadId: trigger.threadId,
        actorId: message.actor.id,
        task: outcome.title ?? message.text,
        repo: target.project?.repo ?? '',
        branch: target.baseBranch ?? '',
        updatedAt: this.clock.now(),
      })
      this.enqueueReply(trigger, reply, `dispatch:awaiting:${trigger.id}`)
      return { accepted: true, messageId: message.messageId, outcome: { kind: 'reply', reason: 'dispatch:awaiting-target', reply } }
    }

    const ticket = await this.openTicket(trigger, {
      title: outcome.title ?? trigger.text,
      scope: outcome.scope ?? `完成：${outcome.title ?? trigger.text}`,
      request: message.text,
      project: target.project,
      baseBranch: target.baseBranch ?? target.project.baseBranch,
      reason: outcome.reason,
    })
    return { accepted: true, messageId: message.messageId, outcome, ticket }
  }

  /* ------------------------------------------------------------- 工单管理 */

  async listTickets(query: TicketQuery = {}): Promise<Ticket[]> {
    return this.store.listTickets({
      limit: query.limit ?? 200,
      ...(query.stage ? { stage: query.stage } : {}),
      ...(query.conversationId ? { conversationId: query.conversationId } : {}),
      ...(query.executorId ? { executorId: query.executorId } : {}),
      ...(query.project ? { project: query.project } : {}),
    })
  }

  async getTicket(ticketId: string): Promise<TicketDetail | null> {
    const ticket = this.store.getTicket(ticketId)
    if (!ticket) return null
    const mandate = this.store.getMandate(ticket.mandateId) ?? undefined
    const assignment = this.store.latestAssignment(ticketId) ?? undefined
    const inputs = this.store.listInputs(ticketId)
    const reports = this.store.listReports(ticketId)
    return {
      ticket,
      ...(mandate ? { mandate } : {}),
      ...(assignment ? { assignment } : {}),
      inputs,
      reports,
    }
  }

  async createTicket(input: CreateTicketInput): Promise<Ticket> {
    const now = this.clock.now()
    const project = input.project ? findProject(this.config, input.project) : undefined
    const threadId = input.conversationId ?? `core:${input.externalId ?? this.ids.next('conv')}`
    const trigger: Trigger = {
      id: this.ids.next('trg'),
      source: input.channelId ?? 'core',
      channelId: input.channelId ?? 'core',
      externalId: input.externalId ?? `${threadId}:${now}`,
      threadId,
      chatId: threadId,
      chatName: '',
      actorId: input.actor?.id ?? 'core',
      actorName: input.actor?.name ?? '系统',
      isBot: true,
      authority: 'admin',
      text: input.request ?? input.title,
      addressed: 'none',
      receivedAt: now,
      disposition: 'pending',
    }
    this.engine.ingest(trigger)
    const outcome = this.engine.decide({
      triggerId: trigger.id,
      decision: 'accept',
      strength: 'explicit',
      reason: 'ticket:created-directly',
      title: input.title,
      scope: input.scope ?? `完成：${input.title}`,
      request: input.request ?? input.title,
      repo: input.repo ?? project?.repo ?? '',
      branch: input.branch ?? project?.baseBranch ?? '',
    })
    const ticket = outcome.ticket!
    const executor = input.executorId
      ? { id: input.executorId }
      : pickExecutor({ ticket, project, executors: this.store.listExecutors(), routing: this.config.routing })
    const updated: Ticket = {
      ...ticket,
      conversationId: threadId,
      ...(project ? { project: project.name } : {}),
      ...(executor ? { executor } : {}),
    }
    this.store.updateTicket(updated)
    return updated
  }

  async appendInput(ticketId: string, input: AppendInputInput): Promise<Input> {
    return this.engine.deliverInput(ticketId, {
      kind: input.kind,
      text: input.text,
      ...(input.sourceKey ? { sourceKey: input.sourceKey } : {}),
    })
  }

  async stopTicket(ticketId: string, reason: string): Promise<Ticket> {
    return this.engine.stopTicket(ticketId, reason)
  }

  /* --------------------------------------------------------------- 出站 */

  async pollOutbox(query: OutboxQuery = {}): Promise<OutboxMessage[]> {
    const items = this.store.claimOutbox(this.clock.now(), query.limit ?? 20, query.channelKind)
    return items.map(item => ({
      id: item.id,
      key: item.key,
      channelKind: item.channelKind,
      channelId: item.channelId,
      threadId: item.threadId,
      text: item.text,
      ...(item.blocks ? { blocks: item.blocks } : {}),
      ...(item.originMessageId ? { originMessageId: item.originMessageId } : {}),
    }))
  }

  async ackOutbox(id: string): Promise<void> {
    this.store.succeedOutbox(id, this.clock.now())
    this.onEvent({ event: 'outbox:sent', key: id })
  }

  async failOutbox(id: string, error: string): Promise<void> {
    this.store.failOutbox(id, error, this.clock.now())
    this.onEvent({ event: 'outbox:failed', key: id, error: preview(error, 200) })
  }

  /* ------------------------------------------------------------- 执行者 */

  async registerExecutor(info: ExecutorInfo): Promise<void> {
    const now = this.clock.now()
    const existing = this.store.getExecutor(info.id)
    this.store.upsertExecutor({
      id: info.id,
      labels: info.labels ?? existing?.labels ?? [],
      runtimeId: info.runtimeId ?? existing?.runtimeId,
      maxConcurrency: info.maxConcurrency ?? existing?.maxConcurrency ?? 1,
      capabilities: (info.capabilities as Record<string, unknown> | undefined) ?? existing?.capabilities ?? {},
      phase: existing?.phase ?? 'unknown',
      activeTickets: existing?.activeTickets ?? [],
      lastActivityAt: existing?.lastActivityAt,
      at: now,
    })
    this.onEvent({ event: 'executor:registered', executorId: info.id, labels: info.labels ?? [] })
  }

  async listExecutors(): Promise<ExecutorRecord[]> {
    return this.store.listExecutors().map(row => ({
      id: row.id,
      labels: row.labels,
      ...(row.runtimeId ? { runtimeId: row.runtimeId } : {}),
      maxConcurrency: row.maxConcurrency,
      phase: row.phase,
      activeTickets: row.activeTickets,
      ...(row.lastActivityAt ? { lastActivityAt: row.lastActivityAt } : {}),
      lastSeenAt: row.lastSeenAt,
    }))
  }

  async pollWork(executorId: string): Promise<WorkItem[]> {
    const executor = this.store.getExecutor(executorId)
    if (!executor) throw new Error('executor:not-found')
    const tickets = this.store.listUnassignedTickets(50)
    const mine = tickets.filter(ticket => executorMatches(executor, ticket))
    return mine.map(ticket => this.workItemOf(ticket))
  }

  async claimWork(input: { executorId: string; ticketId: string; handle: string; workdir: string }): Promise<Assignment> {
    const ticket = this.store.getTicket(input.ticketId)
    if (!ticket) throw new Error('ticket:not-found')
    if (this.store.latestAssignment(input.ticketId)) throw new Error('ticket:already-claimed')
    const executor = this.store.getExecutor(input.executorId)
    if (!executor) throw new Error('executor:not-found')
    if (ticket.executor && !executorMatches(executor, ticket)) throw new Error('ticket:not-for-this-executor')
    const assignment = this.engine.startAssignment(input.ticketId, {
      runtimeId: executor.runtimeId ?? input.executorId,
      executorId: input.executorId,
      handle: input.handle,
      workdir: input.workdir,
    })
    this.onEvent({ event: 'assignment:started', ticketId: ticket.id, executorId: input.executorId, handle: input.handle })
    return assignment
  }

  async updateAssignment(assignmentId: string, update: { handle: string; workdir: string }): Promise<void> {
    const assignment = this.store.getAssignment(assignmentId)
    if (!assignment) throw new Error('assignment:not-found')
    this.store.updateAssignment({ ...assignment, handle: update.handle, workdir: update.workdir })
  }

  async ackInputs(assignmentId: string, inputIds: string[]): Promise<void> {
    const assignment = this.store.getAssignment(assignmentId)
    if (!assignment) throw new Error('assignment:not-found')
    this.engine.ackInputs(assignment.ticketId, inputIds)
  }

  async report(payload: ReportPayload): Promise<void> {
    const normalized = normalizeReportPayload(payload)
    const ticket = this.store.getTicket(normalized.ticketId)
    if (!ticket) throw new Error('ticket:not-found')
    const assignment = normalized.assignmentId
      ? this.store.getAssignment(normalized.assignmentId)
      : this.store.latestAssignment(normalized.ticketId)
    if (!assignment) throw new Error('assignment:not-found')
    const latest = this.store.latestReport(normalized.ticketId)
    const turn = normalized.turn ?? (latest ? latest.turn + 1 : 1)
    this.engine.report(assignment.id, {
      ticketId: ticket.id,
      turn,
      state: normalized.state,
      summary: normalized.summary,
      ...(normalized.humanAction ? { humanAction: normalized.humanAction } : {}),
      ...(normalized.prNumber ? { prNumber: normalized.prNumber } : {}),
      ...(normalized.prUrl ? { prUrl: normalized.prUrl } : {}),
      ...(normalized.reply ? { reply: normalized.reply } : {}),
      ackedInputs: normalized.ackedInputs,
    })
    this.onEvent({
      event: 'report:received',
      ticketId: ticket.id,
      assignmentId: assignment.id,
      state: normalized.state,
      summary: preview(normalized.summary, 120),
    })
    // 终态要通知发起人；中途进展由执行者自己决定要不要单独发。
    if (normalized.state === 'ready' || normalized.state === 'blocked' || normalized.state === 'failed') {
      const text = normalized.reply ?? normalized.summary
      if (text) this.enqueueReply(ticket, text, `report:${ticket.id}:${normalized.state}:${turn}`)
    }
  }

  async heartbeat(payload: HeartbeatPayload): Promise<void> {
    const now = this.clock.now()
    const existing = this.store.getExecutor(payload.executorId)
    this.store.upsertExecutor({
      id: payload.executorId,
      labels: existing?.labels ?? [],
      runtimeId: existing?.runtimeId,
      maxConcurrency: existing?.maxConcurrency ?? 1,
      capabilities: existing?.capabilities ?? {},
      phase: payload.phase,
      activeTickets: payload.activeTickets ?? [],
      lastActivityAt: payload.lastActivityAt ?? now,
      at: now,
    })
  }

  /* ------------------------------------------------------------- 内部件 */

  private triggerOf(message: IncomingMessage): Trigger {
    return {
      id: this.ids.next('trg'),
      source: message.channelId,
      channelId: message.channelId,
      externalId: message.messageId,
      threadId: message.conversationId,
      chatId: message.conversationId,
      chatName: message.conversationTitle ?? '',
      actorId: message.actor.id,
      actorName: message.actor.name ?? '',
      isBot: message.actor.kind !== 'human',
      authority: message.actor.authority,
      text: message.text,
      addressed: message.addressed,
      receivedAt: message.occurredAt,
      disposition: 'pending',
      ...(message.raw !== undefined ? { raw: message.raw } : {}),
    }
  }

  /** 建单并路由执行者；返回带中立字段的工单。 */
  private async openTicket(
    trigger: Trigger,
    input: { title: string; scope: string; request?: string; project: ProjectConfig; baseBranch: string; reason: string },
  ): Promise<Ticket> {
    const outcome = this.engine.decide({
      triggerId: trigger.id,
      decision: 'accept',
      strength: trigger.authority === 'admin' ? 'explicit' : 'inferred',
      reason: input.reason,
      title: input.title,
      scope: input.scope,
      request: input.request ?? trigger.text,
      repo: input.project.repo,
      branch: input.baseBranch,
    })
    const ticket = outcome.ticket!
    const executor = pickExecutor({
      ticket,
      project: input.project,
      executors: this.store.listExecutors(),
      routing: this.config.routing,
    })
    const updated: Ticket = {
      ...ticket,
      conversationId: trigger.chatId,
      project: input.project.name,
      ...(executor ? { executor } : {}),
    }
    this.store.updateTicket(updated)
    this.onEvent({
      event: 'ticket:created',
      ticketId: updated.id,
      title: updated.title,
      project: updated.project,
      executor: updated.executor?.id,
      ...messageContext(trigger),
    })
    this.enqueueReply(
      updated,
      `工单「${updated.title}」（${updated.id}）已创建，等执行者领单。`,
      `ticket:created:${updated.id}`,
    )
    return updated
  }

  /** 生成执行者领到的活。 */
  private workItemOf(ticket: Ticket): WorkItem {
    const mandate = this.store.getMandate(ticket.mandateId)
    const scope = mandate?.scope?.trim() || ticket.title
    const workBranch = `ra/${ticket.id}`
    const statePath = `${this.workersDir}/${ticket.id}/state.json`
    const reportEndpoint = `${this.publicBaseUrl.replace(/\/$/, '')}/v1/reports`
    const request = ticket.request?.trim()
    const contract = renderNeutralBrief({
      ticketId: ticket.id,
      title: ticket.title,
      scope,
      ...(request ? { request } : {}),
      repo: ticket.repo,
      baseBranch: ticket.branch,
      workBranch,
      reportEndpoint,
      statePath,
    })
    const inputs = this.store.pendingInputs(ticket.id).map(input => ({
      id: input.id,
      kind: input.kind,
      text: input.text,
    }))
    return {
      assignmentId: '',
      ticketId: ticket.id,
      ticket,
      title: ticket.title,
      scope,
      ...(request ? { request } : {}),
      repo: ticket.repo,
      baseBranch: ticket.branch,
      workBranch,
      contract,
      tools: DEFAULT_TOOLS,
      report: { endpoint: reportEndpoint, statePath },
      inputs,
    }
  }

  /** 写一条要发给发起人的消息。 */
  private enqueueReply(target: Ticket | Trigger, text: string, key: string): void {
    const channelKind = 'channelId' in target && target.channelId ? target.channelId : target.source
    const threadId = target.threadId
    const channelId = 'chatId' in target ? target.chatId : ''
    const now = this.clock.now()
    this.store.enqueueOutbox({
      id: this.ids.next('ob'),
      key,
      channelKind,
      channelId: channelId || channelKind,
      threadId,
      text,
      now,
    })
    this.onEvent({ event: 'outbox:queued', key, channel: channelKind, text: preview(text, 120) })
  }

  /** 追问：让发起人补项目。 */
  private askProjectText(): string {
    const names = this.config.projects.map(project => project.name).join('、')
    return names
      ? `这件事要在哪个项目上做？可选：${names}。`
      : '这件事要在哪个项目上做？服务还没有配置项目清单。'
  }

  /** 追问：让发起人补分支。 */
  private askBranchText(project: ProjectConfig): string {
    return `「${project.name}」从哪个分支开始？`
  }
}
