import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine } from '@router-agent/core-service/engine.js'
import { RouterService, outboxTargetOf } from '../src/service.js'
import { defaultConfig, policyOf, type AppConfig, chatEntry } from '../src/config.js'
import { EventKickoff } from '../src/events/kickoff.js'
import { ChannelRegistry } from '#channel/registry.js'
import type { ChannelAdapter, OutboundMessage, SendReceipt } from '#channel/port.js'
import { } from '#core/policy.js'
import type {
  WorkerRuntime,
  WorkerContext,
  WorkerRef,
  StartResult,
  DeliveryReceipt,
  AgentStatus,
  WorkspaceInfo,
} from '#runtime/port.js'
import { WorkerRuntimeError } from '#runtime/port.js'
import type { DecisionEngine, DecisionEngineResult, DecisionRequest } from '../src/router/decision-engine.js'
import type { Ticket, Trigger } from '#core/model.js'

class FakeRuntime implements WorkerRuntime {
  readonly id = 'orca'
  readonly capabilities = {
    agent: { liveStatus: true, processExit: false, output: true, activity: true, structuredInput: true, nudge: true },
    workspace: { cleanup: true, prLink: true, discovery: true },
  }
  starts: WorkerContext[] = []
  delivered: { handle: string; text: string }[] = []
  stopped: string[] = []
  removed: string[] = []
  handles = new Map<string, boolean>()
  /** 测试可指定终端最后一次输出时间；默认取当前时间。 */
  outputAt = ''
  /** 测试可模拟 provider 拒绝删除（如工作区有未提交改动）。 */
  removeError = ''
  async start(ctx: WorkerContext): Promise<StartResult> {
    const handle = `term-${this.starts.length + 1}`
    this.starts.push(ctx)
    this.handles.set(handle, true)
    return { handle, workdir: `/tmp/${ctx.ticket.id}`, branch: `ra/${ctx.ticket.id}` }
  }
  async deliver(ref: WorkerRef | string, inputs: { text: string; id: string }[]): Promise<DeliveryReceipt> {
    const handle = typeof ref === 'string' ? ref : ref.handle
    if (!this.handles.has(handle)) throw new Error('orca:command-failed(terminal send): terminal not found')
    for (const input of inputs) this.delivered.push({ handle, text: input.text })
    return { status: 'accepted', inputIds: inputs.map(input => input.id) }
  }
  async registerContext() {}
  async stop(ref: WorkerRef | string) {
    const handle = typeof ref === 'string' ? ref : ref.handle
    this.stopped.push(handle)
    this.handles.delete(handle)
  }
  async nudge(ref: WorkerRef | string) {
    const handle = typeof ref === 'string' ? ref : ref.handle
    this.delivered.push({ handle, text: 'status?' })
  }
  async status(ref: WorkerRef | string): Promise<AgentStatus | null> {
    const handle = typeof ref === 'string' ? ref : ref.handle
    if (!this.handles.has(handle)) return { alive: false, phase: 'lost', acceptingInput: false }
    return {
      alive: true,
      phase: 'running',
      acceptingInput: true,
      lastActivityAt: this.outputAt || new Date().toISOString(),
    }
  }
  async output() {
    return { status: 'running' as const, lines: [] }
  }
  async activity() {
    return null
  }
  async inspectWorkspace(): Promise<WorkspaceInfo | null> {
    return null
  }
  async removeWorkspace(ref: { workdir: string }) {
    if (this.removeError) throw new Error(this.removeError)
    this.removed.push(`path:${ref.workdir}`)
  }
}

class AcceptEngine implements DecisionEngine {
  async assess(req: DecisionRequest): Promise<DecisionEngineResult> {
    const proposal = {
      triggerId: req.trigger.id,
      decision: 'accept' as const,
      strength: req.strength,
      reason: '测试接单',
      title: '测试工单',
      scope: '测试',
      rules: [],
    }
    return {
      proposal,
      audit: {
        engine: 'pi',
        triggerId: req.trigger.id,
        durationMs: 1,
        toolCalls: [],
        tokens: { input: 0, output: 0, total: 0 },
        promptChars: { system: 0, user: 0 },
        proposal,
      },
    }
  }
  async reply(): Promise<string> {
    return ''
  }
}

/** 第一次派工失败、之后成功的运行时，用来验证「失败 → 用户回复 → 重派」闭环。 */
class FlakyRuntime extends FakeRuntime {
  failures = 0
  constructor(private readonly failTimes = 1) {
    super()
  }
  override async start(ctx: WorkerContext) {
    if (this.failures < this.failTimes) {
      this.failures += 1
      throw new Error('orca:command-failed(worktree create): exit=1 | code=agent_session_operation_unknown | message:base branch master not found')
    }
    return super.start(ctx)
  }
}

class FakePrTracker {
  states = new Map<number, 'open' | 'merged' | 'closed'>()
  calls: { repo: string; number: number; hint?: { url?: string; cwd?: string } }[] = []
  async view(repo: string, number: number, hint: { url?: string; cwd?: string } = {}) {
    this.calls.push({ repo, number, hint })
    const state = this.states.get(number)
    return state ? { number, url: `https://github.com/o/r/pull/${number}`, state, title: 't', branch: 'b' } : null
  }
  async findByBranch() {
    return null
  }
}

class FakeSender {
  sent: { text: string; threadId: string; key: string }[] = []
  async send(item: { text: string; threadId: string; key: string }) {
    this.sent.push(item)
  }
}

/** 事件开工测试用的通道：私聊与话题回复都只记录，不发真实网络请求。 */
class FakeKickoffChannel implements ChannelAdapter {
  readonly id = 'feishu'
  readonly kind = 'feishu'
  readonly capabilities = {
    threadReply: true,
    ack: false,
    richText: true,
    documents: false,
    directory: false,
    attachmentsIn: false,
    attachmentsOut: false,
    idempotency: true,
    maxTextLength: 3500,
    directMessage: true,
  }
  directs: { userId: string; text: string }[] = []
  replies: { threadRef?: string; text: string }[] = []

  normalize(): { dropped: string } {
    return { dropped: 'test' }
  }

  async send(message: OutboundMessage): Promise<SendReceipt> {
    if (message.direct) {
      this.directs.push({ userId: message.targetId, text: message.text })
      return { messageId: 'om_dm', chatId: 'oc_p2p' }
    }
    this.replies.push({
      ...(message.threadRef ? { threadRef: message.threadRef } : {}),
      text: message.text,
    })
    if (message.threadRef === 'om_dm') return { messageId: 'om_thread', chatId: 'oc_p2p' }
    return { messageId: 'om_progress', chatId: message.targetId }
  }

  async resolveMessageThread(messageId: string): Promise<{ threadId: string; rootId: string; chatId: string } | null> {
    if (messageId !== 'om_thread') return null
    return { threadId: 'omt_topic', rootId: 'om_thread', chatId: 'oc_p2p' }
  }
}

function makeTrigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 't1',
    source: 'feishu',
    externalId: 'om_1',
    threadId: 'feishu:oc_dev:om_root',
    chatId: 'oc_dev',
    chatName: '研发群',
    actorId: 'ou_alice',
    actorName: 'Alice',
    isBot: false,
    text: '帮我把登录超时改成 30 秒',
    addressed: 'mention',
    receivedAt: '2026-11-06T09:59:00.000Z',
    disposition: 'pending',
    ...over,
  }
}

describe('RouterService 编排', () => {
  let store: Store
  let engine: Engine
  let runtime: FakeRuntime
  let prTracker: FakePrTracker
  let config: AppConfig
  let service: RouterService
  let logs: { level: string; message: string; extra?: Record<string, unknown> }[]

  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'ra-svc-'))
    logs = []
    store = new Store(':memory:')
    config = { ...defaultConfig(), home }
    config.projects = [{ name: 'acme/web', repo: 'acme/web', defaultBranch: 'main' }]
    config.policy = { acceptMode: 'auto', maxWorkers: 2, interruptedRecovery: 'auto', maxAutoRecover: 1 }
    config.feishu = { ...config.feishu, chats: [chatEntry('oc_dev')], allowed: ['ou_alice'] }
    let n = 0
    engine = new Engine({ store, policy: policyOf(config), clock: { now: () => '2026-11-06T10:00:00.000Z' }, ids: { next: p => `${p}_${++n}` } })
    runtime = new FakeRuntime()
    prTracker = new FakePrTracker()
    service = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: {
        info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
        warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
        error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
      },
      agentLoopOptions: { batchWindowMs: 0 },
    })
  })

  it('启动时把旧的自定义 soulFile 迁移到内置规范存储', async () => {
    const { writeFileSync, readFileSync, existsSync } = await import('node:fs')
    const legacy = join(config.home, 'legacy-soul.md')
    writeFileSync(legacy, '# 旧人格\n', 'utf8')
    writeFileSync(join(config.home, 'config.yaml'), [
      'router:',
      '  persona:',
      '    soulFile: ' + legacy,
      '',
    ].join('\n'), 'utf8')

    new RouterService({ config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker })

    expect(readFileSync(join(config.home, 'specs', 'router', 'soul.md'), 'utf8')).toBe('# 旧人格\n')
    expect(readFileSync(join(config.home, 'config.yaml'), 'utf8')).not.toContain('soulFile')
    // 原文件保留，不删除用户已有内容。
    expect(existsSync(legacy)).toBe(true)
  })

  it('接单后排工启动 worker，并建立 Assignment', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()

    expect(runtime.starts).toHaveLength(1)
    const ticket = store.listTickets()[0]!
    // 派工所需的项目与起始分支随工单一起落库，并交给 runtime
    expect(ticket.repo).toBe('acme/web')
    expect(ticket.branch).toBe('main')
    expect(runtime.starts[0]?.ticket).toMatchObject({ repo: 'acme/web', branch: 'main' })
    const assignment = store.latestAssignment(ticket.id)!
    expect(assignment.handle).toBe('term-1')
    expect(assignment.status).toBe('pending')
  })

  it('事件工单的 threadId 不是飞书消息 ID 时改发通知群，而不是当 message_id 回复', () => {
    const eventTicket = {
      id: 'tk_event',
      title: 'CI 失败',
      threadId: 'event:github-1:workflow_run:blankPen/router-agent#4225:failure',
      source: 'event:github-1',
      chatId: '',
    } as Ticket

    expect(outboxTargetOf(eventTicket, 'oc_admin')).toEqual({ channelId: 'oc_admin', threadId: '' })
    expect(outboxTargetOf({ ...eventTicket, chatId: '' }, '')).toBeNull()
  })

  it('事件工单派工前私聊通知并建话题，话题内消息可投给 worker', async () => {
    config.events = {
      ...defaultConfig().events,
      sources: { github: { enabled: true, kind: 'github', repo: 'acme/web', owner: 'pz@example.com' } },
    }
    engine.ingest({
      id: 'trg_event_evt1',
      source: 'event:github',
      externalId: 'issue:1',
      threadId: 'event:github:issue:1',
      chatId: 'oc_dev',
      chatName: 'github',
      actorId: 'event:github',
      actorName: '事件来源 github',
      isBot: true,
      text: 'CI 失败',
      addressed: 'none',
      receivedAt: '2026-11-06T09:59:00.000Z',
      disposition: 'pending',
    })
    const ticket = engine.decide({
      triggerId: 'trg_event_evt1',
      decision: 'accept',
      strength: 'inferred',
      reason: '测试事件开单',
      title: '修复 CI',
      scope: '只修构建脚本',
      request: '事件标题：CI 失败\n事件正文：修复构建',
      rules: ['event-decision'],
      repo: 'acme/web',
      branch: 'main',
    }).ticket!
    const channel = new FakeKickoffChannel()
    const channels = new ChannelRegistry()
    channels.register(channel)
    const kickoff = new EventKickoff({
      store,
      config: () => config,
      channels,
      clock: () => '2026-11-06T10:00:10.000Z',
      logger: {
        info: () => {},
        warn: () => {},
        error: () => {},
      },
      resolveOwner: async () => ({ openId: 'ou_pz', name: 'PZ' }),
    })
    service = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      agentLoopOptions: { batchWindowMs: 0 },
      kickoff,
    })

    await service.runOnce()

    expect(channel.directs).toHaveLength(1)
    expect(channel.directs[0]!.text).toContain(ticket.id)
    expect(store.getTicket(ticket.id)!.threadId).toBe('feishu:oc_p2p:om_thread')
    expect(runtime.starts).toHaveLength(1)

    engine.ingest({
      id: 'trg_topic_1',
      source: 'feishu',
      externalId: 'om_topic_user',
      threadId: 'feishu:oc_p2p:om_topic_user',
      threadKeys: ['omt_topic', 'om_thread', 'om_topic_user'],
      chatId: 'oc_p2p',
      chatName: 'PZ',
      actorId: 'ou_pz',
      actorName: 'PZ',
      isBot: false,
      text: '话题里追加消息',
      addressed: 'direct',
      receivedAt: '2026-11-06T09:59:30.000Z',
      disposition: 'pending',
    })
    await service.runOnce()

    expect(runtime.delivered.map(item => item.text)).toContain('话题里追加消息')
  })

  it('飞书工单仍用话题消息回复', () => {
    const ticket = { channelId: 'feishu', chatId: 'oc_dev', threadId: 'feishu:oc_dev:om_root' } as Ticket
    expect(outboxTargetOf(ticket, 'oc_admin')).toEqual({ channelId: 'oc_dev', threadId: 'om_root' })
  })

  it('并发上限生效：超出的工单排队而不是丢弃', async () => {
    config.policy.maxWorkers = 1
    engine.updatePolicy(policyOf(config))
    engine.ingest(makeTrigger({ id: 't1', externalId: 'e1' }))
    engine.ingest(makeTrigger({ id: 't2', externalId: 'e2', threadId: 'feishu:oc_dev:om_root2', text: '再修一个分页 bug' }))

    await service.runOnce()
    expect(runtime.starts).toHaveLength(1)

    // 让第一个 worker 结束，队列里的第二个才会启动
    const first = store.listTickets()[0]!
    const assignment = store.latestAssignment(first.id)!
    service.onWorkerState({
      ticketId: first.id,
      assignmentId: assignment.id,
      turn: 1,
      state: 'waiting',
      summary: '等新消息',
      prNumber: 0,
      prUrl: '',
      ackedInputs: [],
      updatedAt: '2026-11-06T10:01:00.000Z',
    })
    await service.runOnce()
    expect(runtime.starts.length).toBe(2)
  })

  it('派工失败：转人工释放并发、记录完整失败日志并回贴话题', async () => {
    const flaky = new FlakyRuntime(99)
    service = new RouterService({
      config, store, engine, runtime: flaky, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: {
        info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
        warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
        error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
      },
      agentLoopOptions: { batchWindowMs: 0 },
    })
    engine.ingest(makeTrigger())
    await service.runOnce()

    const ticket = store.listTickets()[0]!
    expect(store.latestAssignment(ticket.id)?.status).toBe('ended')
    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')
    expect(store.getAttention(ticket.id)?.question).toContain('执行环境创建失败')

    // 失败必须留下可诊断的日志，而不是只有 code=1
    const entry = logs.find(item => item.message === 'launch:failed')
    expect(entry).toBeDefined()
    expect(entry?.extra).toMatchObject({ repo: 'acme/web', branch: 'main', attempt: 1 })
    expect(String(entry?.extra?.reason)).toContain('base branch master not found')

    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    const notice = outbox.find(item => item.text.includes('执行环境创建失败'))
    expect(notice?.text).toContain('起始分支：main')
    expect(notice?.text).toContain('回复任意内容')
  })

  it('派工失败：运行时给了 hint 就用它，不再一律说「确认项目与分支存在」', async () => {
    const hinted = new FakeRuntime()
    hinted.start = async () => {
      throw new WorkerRuntimeError('agent:launch-failed', 't3 thread start 失败: --provider and --model go together.', {
        detail: { hint: 'T3 要求 provider 与 model 同时配置，请补上 runtime.options.t3code.model' },
      })
    }
    service = new RouterService({
      config, store, engine, runtime: hinted, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: {
        info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
        warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
        error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
      },
      agentLoopOptions: { batchWindowMs: 0 },
    })
    engine.ingest(makeTrigger())
    await service.runOnce()

    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    const notice = outbox.find(item => item.text.includes('执行环境创建失败'))
    expect(notice?.text).toContain('runtime.options.t3code.model')
    expect(notice?.text).not.toContain('请确认项目')
  })

  it('派工失败不会永久占用并发，后续工单能正常派出去', async () => {
    config.policy.maxWorkers = 1
    engine.updatePolicy(policyOf(config))
    const flaky = new FlakyRuntime(1)
    service = new RouterService({
      config, store, engine, runtime: flaky, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: {
        info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
        warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
        error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
      },
      agentLoopOptions: { batchWindowMs: 0 },
    })
    engine.ingest(makeTrigger({ id: 't1', externalId: 'e1' }))
    engine.ingest(makeTrigger({ id: 't2', externalId: 'e2', threadId: 'feishu:oc_dev:om_root2', text: '再修一个分页 bug' }))

    await service.runOnce()

    // 第一张失败后阶段回落，额度立刻释放给第二张
    expect(flaky.starts).toHaveLength(1)
    expect(store.listTickets().filter(ticket => ticket.stage === 'running')).toHaveLength(1)
    expect(store.listTickets().filter(ticket => ticket.stage === 'blocked')).toHaveLength(1)
  })

  it('并发已满时记录排队日志并回贴排队提示，而不是静默跳过', async () => {
    config.policy.maxWorkers = 1
    engine.updatePolicy(policyOf(config))
    engine.ingest(makeTrigger({ id: 't1', externalId: 'e1' }))
    engine.ingest(makeTrigger({ id: 't2', externalId: 'e2', threadId: 'feishu:oc_dev:om_root2', text: '再修一个分页 bug' }))

    await service.runOnce()

    expect(runtime.starts).toHaveLength(1)
    expect(logs.some(entry => entry.message === 'launch:queued')).toBe(true)
    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    expect(outbox.some(item => item.text.includes('已排队'))).toBe(true)
  })

  it('派工失败后，用户回复会重新派工；没有新输入时不会反复重试', async () => {
    config.policy.maxWorkers = 1
    engine.updatePolicy(policyOf(config))
    const flaky = new FlakyRuntime(1)
    service = new RouterService({
      config, store, engine, runtime: flaky, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: {
        info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
        warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
        error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
      },
      agentLoopOptions: { batchWindowMs: 0 },
    })
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')

    // 没有新输入：连续多轮也不能重试（否则每秒打一次 Orca）
    await service.runOnce()
    await service.runOnce()
    expect(flaky.failures).toBe(1)

    // 用户回复 = 重试信号，修好配置后能重新拉起 worker
    engine.deliverInput(ticket.id, { kind: 'followup', text: '分支改成 main 了，再试一次' })
    await service.runOnce()
    expect(flaky.starts).toHaveLength(1)
    expect(store.getTicket(ticket.id)?.stage).toBe('running')
  })

  it('服务重启后，失败前积压的旧输入不会再触发重试（水位持久化）', async () => {
    config.policy.maxWorkers = 1
    engine.updatePolicy(policyOf(config))
    const flaky = new FlakyRuntime(99)
    const logger = {
      info: (message: string, extra?: Record<string, unknown>) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
      warn: (message: string, extra?: Record<string, unknown>) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
      error: (message: string, extra?: Record<string, unknown>) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
    }
    const build = () => new RouterService({
      config, store, engine, runtime: flaky, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger,
      agentLoopOptions: { batchWindowMs: 0 },
    })

    engine.ingest(makeTrigger())
    service = build()
    await service.runOnce()
    const ticket = store.listTickets()[0]!

    // 用户在两次尝试之间回复过：这条输入会随下一次失败一起被记为「已经试过」
    engine.deliverInput(ticket.id, { kind: 'followup', text: '？' })
    await service.runOnce()
    expect(flaky.failures).toBe(2)
    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')

    // 模拟重启：内存里的失败记录清空，水位必须从 cursors 恢复，旧输入不能再触发派工
    service = build()
    await service.runOnce()
    await service.runOnce()
    expect(flaky.failures).toBe(2)

    // 只有真正新到的输入才能再触发一次派工；尝试次数也应跨重启累计
    engine.deliverInput(ticket.id, { kind: 'followup', text: '分支修好了，再试一次' })
    await service.runOnce()
    expect(flaky.failures).toBe(3)
    const lastFailure = logs.filter(entry => entry.message === 'launch:failed').at(-1)
    expect(lastFailure?.extra?.attempt).toBe(3)
  })

  it('worker 上报 ready 时进入 review 并安排 PR 跟踪', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    service.onWorkerState({
      ticketId: ticket.id,
      assignmentId: assignment.id,
      turn: 1,
      state: 'ready',
      summary: 'PR 已开',
      prNumber: 12,
      prUrl: 'https://github.com/o/r/pull/12',
      ackedInputs: [],
      updatedAt: '2026-11-06T10:01:00.000Z',
    })
    expect(store.getTicket(ticket.id)?.stage).toBe('review')
    expect(store.getTicket(ticket.id)?.prNumber).toBe(12)
  })

  it('state.json 时间戳比库里最新报告旧时，仍按 turn 判断要不要接收', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    // 第一轮已经入库。
    service.onWorkerState({
      ticketId: ticket.id,
      assignmentId: assignment.id,
      turn: 1,
      state: 'progress',
      summary: '第一轮',
      prNumber: 0,
      prUrl: '',
      ackedInputs: [],
      updatedAt: '2026-11-06T09:00:00.000Z',
    })

    // 第二轮通过 HTTP 通道先入库，但 state.json 里仍是第一轮的时间戳。
    // 用时间戳去重会误杀这条真实上报（tk-85 评审 S-05）。
    service.onWorkerState({
      ticketId: ticket.id,
      assignmentId: assignment.id,
      turn: 2,
      state: 'ready',
      summary: '第二轮完成',
      prNumber: 0,
      prUrl: '',
      ackedInputs: [],
      updatedAt: '2026-11-06T09:00:00.000Z',
    })

    expect(store.listReports(ticket.id).map(item => item.turn)).toEqual([2, 1])
    expect(logs.some(log => log.message === 'report:stale-ignored')).toBe(false)
  })

  it('PR 合并后工单保持开放，worker 继续跑', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    prTracker.states.set(12, 'merged')
    await service.trackPullRequests()

    expect(store.getTicket(ticket.id)?.stage).toBe('review')
    expect(store.getTicket(ticket.id)?.prState).toBe('merged')
    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 10)
    expect(outbox.some(item => item.text.includes('已合并'))).toBe(true)

    // PR 合并只结束 PR，不结束会话：worker 不停，目录也不回收。
    await service.runOnce()
    expect(runtime.stopped).toHaveLength(0)
    expect(runtime.removed).toHaveLength(0)
  })

  it('PR 合并后用户追问仍然能派给 worker', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    prTracker.states.set(12, 'merged')
    await service.trackPullRequests()

    const input = engine.deliverInput(ticket.id, { kind: 'followup', text: '合并后再帮我确认下日志' })
    expect(input.ticketId).toBe(ticket.id)
  })

  it('PR 合并后不再重复查询 PR 状态', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    prTracker.states.set(12, 'merged')
    await service.trackPullRequests()
    const queried = prTracker.calls.length

    await service.trackPullRequests()
    expect(prTracker.calls.length).toBe(queried)
  })

  it('PR 被关闭后工单同样保持开放', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 14, prUrl: 'https://github.com/o/r/pull/14', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    prTracker.states.set(14, 'closed')
    await service.trackPullRequests()

    expect(store.getTicket(ticket.id)?.stage).toBe('review')
    expect(store.getTicket(ticket.id)?.prState).toBe('closed')
    await service.runOnce()
    expect(runtime.stopped).toHaveLength(0)
  })

  it('PR 仍开时不关闭工单', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 13, prUrl: 'u13', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })
    prTracker.states.set(13, 'open')
    await service.trackPullRequests()
    expect(store.getTicket(ticket.id)?.stage).toBe('review')
  })

  it('PR 有新进展时解除陈旧的待答问题，工单不再停在已阻塞', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 15, prUrl: 'u15', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })
    // worker 失联后留下待答问题：工单被钉在 blocked。
    engine.setAttention(ticket.id, 'worker 无响应：长时间没有新的 state.json 上报')
    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')

    prTracker.states.set(15, 'merged')
    await service.trackPullRequests()

    expect(store.getAttention(ticket.id)).toBeNull()
    expect(store.getTicket(ticket.id)?.stage).toBe('review')
  })

  it('PR 跟踪带上 PR 链接与 workdir，避免项目名无法映射成 owner/name', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 12, prUrl: 'https://github.com/o/r/pull/12', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    await service.trackPullRequests()

    const call = prTracker.calls.at(-1)!
    expect(call.repo).toBe('acme/web')
    expect(call.number).toBe(12)
    expect(call.hint).toEqual({ url: 'https://github.com/o/r/pull/12', cwd: `/tmp/${ticket.id}` })
  })

  it('PR 状态查询无结果时只记一次 pr:track-failed', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready', summary: 'PR 已开',
      prNumber: 99, prUrl: 'u99', ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    await service.trackPullRequests()
    await service.trackPullRequests()

    const misses = logs.filter(log => log.message === 'pr:track-failed')
    expect(misses).toHaveLength(1)
    expect(misses[0]?.extra).toMatchObject({ ticketId: ticket.id, prNumber: 99, repo: 'acme/web' })
    const notices = store.listOutbox(50).filter(item => item.text.includes('PR #99 状态查询没有结果'))
    expect(notices).toHaveLength(1)
  })

  it('worker 上报 blocked 时通知发起人并登记待答问题', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'blocked',
      summary: '缺测试账号', humanAction: '请提供测试账号', prNumber: 0, prUrl: '',
      ackedInputs: [], updatedAt: '2026-11-06T10:01:00.000Z',
    })

    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')
    expect(store.getAttention(ticket.id)?.question).toBe('请提供测试账号')
    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 10)
    expect(outbox.some(item => item.text.includes('测试账号'))).toBe(true)
  })

  it('重启对账：终端还在则复用，终端被删则转人工并通知，不重开', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const first = store.latestAssignment(ticket.id)!

    // handle 仍然在线：不重开
    runtime.handles.set(first.handle, true)
    await service.recover()
    expect(runtime.starts).toHaveLength(1)

    // handle 丢失：不偷偷重开新会话，直接转人工
    runtime.handles.delete(first.handle)
    await service.recover()
    expect(runtime.starts).toHaveLength(1)
    expect(store.latestAssignment(ticket.id)?.status).toBe('ended')
    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')

    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    expect(outbox.filter(item => item.text.includes('执行会话已不存在'))).toHaveLength(1)
  })

  it('worker 会话被删后，追加输入不再每秒重试，只通知一次', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    engine.deliverInput(ticket.id, { kind: 'followup', text: '继续补充一下' })
    runtime.handles.delete(assignment.handle)
    await service.runOnce()

    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')
    expect(store.latestAssignment(ticket.id)?.status).toBe('ended')
    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    expect(outbox.filter(item => item.text.includes('执行会话已不存在'))).toHaveLength(1)

    // 下一轮不再尝试投递，也不会重复通知
    const before = runtime.delivered.length
    await service.runOnce()
    expect(runtime.delivered.length).toBe(before)
    expect(store.claimOutbox('2026-11-06T10:11:00.000Z', 20).filter(item => item.text.includes('执行会话已不存在'))).toHaveLength(0)
  })

  it('重启恢复时把研判途中中断的 Trigger 放回队列，消息不会被永久吞掉', async () => {
    store.insertTrigger(makeTrigger({ id: 't_eval', externalId: 'om_eval' }))
    store.claimPendingTriggers('2026-11-06T10:00:10.000Z')
    expect(store.getTrigger('t_eval')?.disposition).toBe('evaluating')

    await service.recover()

    expect(store.getTrigger('t_eval')?.disposition).toBe('pending')
    expect(logs.find(entry => entry.message === 'recover:trigger-released')).toMatchObject({
      level: 'warn',
      extra: { released: 1 },
    })
  })

  it('stop() 等在途周期收尾后再返回，避免在途周期撞上已关闭的 DB', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const runCycle = (service as unknown as { runCycle: () => Promise<void> }).runCycle.bind(service)
    ;(service as unknown as { runCycle: () => Promise<void> }).runCycle = async () => {
      await gate
      await runCycle()
    }

    const running = service.runOnce()
    const stopping = service.stop()
    let stopped = false
    void stopping.then(() => { stopped = true })
    await Promise.resolve()
    await Promise.resolve()
    expect(stopped).toBe(false)

    release()
    await running
    await stopping
    expect(stopped).toBe(true)
  })

  it('worker 被删后不会因为未 ack 的旧输入反复重建（tk-51）', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    // 输入已投递但 worker 还没 ack，此时终端被意外删除
    engine.deliverInput(ticket.id, { kind: 'followup', text: '合并' })
    await service.runOnce()
    expect(runtime.delivered.some(d => d.text.includes('合并'))).toBe(true)
    expect(store.unackedInputs(ticket.id)).toHaveLength(1)

    runtime.handles.delete(assignment.handle)
    await service.checkIdle()
    expect(store.getTicket(ticket.id)?.stage).toBe('blocked')
    // 旧输入标记 expired，不再挂成「待确认」
    expect(store.unackedInputs(ticket.id)).toHaveLength(0)
    expect(store.listInputs(ticket.id).at(-1)?.status).toBe('expired')
    expect(runtime.starts).toHaveLength(1)

    // 连续多轮巡检都不能再建 worker（原来这里每秒新建一个）
    const before = runtime.starts.length
    for (let i = 0; i < 5; i++) await service.runOnce()
    expect(runtime.starts).toHaveLength(before)
    expect(logs.filter(entry => entry.message === 'worker:lost')).toHaveLength(1)

    // 用户在该话题里发新消息 = 明确要继续，才允许重新派工
    engine.deliverInput(ticket.id, { kind: 'followup', text: '继续' })
    await service.runOnce()
    expect(runtime.starts).toHaveLength(before + 1)
    expect(store.getTicket(ticket.id)?.stage).toBe('running')
  })

  it('新派工消费旧派工下创建的输入时也能落成 acked，不会无限重投（tk-51）', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const first = store.latestAssignment(ticket.id)!

    const input = engine.deliverInput(ticket.id, { kind: 'followup', text: '合并' })
    await service.runOnce()
    expect(input.assignmentId).toBe(first.id)

    // worker 被删 → 用户发新消息拉起新派工
    runtime.handles.delete(first.handle)
    // 下一轮投递会打到已删除的终端：确认丢失后把旧输入标 expired，不再拿它重建
    await service.runOnce()
    engine.deliverInput(ticket.id, { kind: 'followup', text: '继续' })
    await service.runOnce()
    // 这一轮才根据 pending 的新消息重新派工
    await service.runOnce()
    const second = store.latestAssignment(ticket.id)!
    expect(second.id).not.toBe(first.id)

    // 新 worker 上报时一并 ack 旧输入（input 仍挂在 first 上）
    service.onWorkerState({
      ticketId: ticket.id,
      assignmentId: second.id,
      turn: 2,
      state: 'progress',
      summary: '已处理',
      prNumber: 0,
      prUrl: '',
      ackedInputs: [input.id],
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    })
    expect(store.listInputs(ticket.id).find(item => item.id === input.id)?.status).toBe('acked')

    // 之后不应该再有重投这一条旧消息
    const deliveredBefore = runtime.delivered.length
    await service.runOnce()
    expect(runtime.delivered.slice(deliveredBefore).some(d => d.text.includes('合并'))).toBe(false)
  })

  it('停止工单会停止 worker 并回收 workspace', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    service.stopTicket(ticket.id, '人工停止')
    await service.runOnce()
    expect(runtime.stopped).toContain(assignment.handle)
    expect(store.getTicket(ticket.id)?.stage).toBe('done')
    expect(runtime.removed).toContain(`path:/tmp/${ticket.id}`)
  })

  it('待投递的 follow-up 会在下一轮投给 worker', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!

    service.engine.deliverInput(ticket.id, { kind: 'followup', text: '顺便补个测试' })
    await service.runOnce()
    expect(runtime.delivered.some(d => d.text.includes('补个测试'))).toBe(true)
    expect(store.pendingInputs(ticket.id)).toHaveLength(0)
  })

  it('ready 携带 reply 时，把完整正文回复到原话题', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const sender = new FakeSender()
    const svc = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      sender,
    })

    svc.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready',
      summary: '完成可优化点梳理', prNumber: 0, prUrl: '', ackedInputs: [],
      reply: '## 可优化点\n1. 先修 A\n2. 再修 B',
      updatedAt: '2026-11-06T10:01:00.000Z',
    })

    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    const text = outbox.map(item => item.text).join('\n')
    expect(text).toContain('先修 A')
    expect(text).toContain('再修 B')
    expect(outbox.every(item => item.threadId === 'om_root')).toBe(true)
  })

  it('长 reply 由 worker 决定形态，Router 不会自动转文档，只按卡片分块回复', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const sender = new FakeSender()
    const svc = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      sender,
    })
    const content = Array.from({ length: 200 }, (_, i) => `第 ${i + 1} 条：这是一行用于测试分块的建议内容`).join('\n')
    svc.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready',
      summary: '长清单', prNumber: 0, prUrl: '', ackedInputs: [],
      reply: content,
      updatedAt: '2026-11-06T10:01:00.000Z',
    })

    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 50)
    const text = outbox.map(item => item.text).join('')
    expect(outbox.length).toBeGreaterThan(1)
    expect(text).toContain('第 1 条')
    expect(text).toContain('第 200 条')
  })

  it('ready 只有 summary 时明确提示回复不完整', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready',
      summary: '完成了梳理', prNumber: 0, prUrl: '', ackedInputs: [],
      updatedAt: '2026-11-06T10:01:00.000Z',
    })

    const outbox = store.claimOutbox('2026-11-06T10:10:00.000Z', 20)
    const text = outbox.map(item => item.text).join('\n')
    expect(text).toContain('完成了梳理')
    expect(text).toContain('未提供完整回复')
  })

  it('同一 turn 的多次追问回答都会被投递，不被幂等 key 吞掉', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const sender = new FakeSender()
    const svc = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      sender,
    })
    const base = { ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready' as const, prNumber: 0, prUrl: '', ackedInputs: [] }

    svc.onWorkerState({ ...base, summary: '第一次回答', reply: '回答一', updatedAt: '2026-11-06T10:01:00.000Z' })
    const firstText = store.claimOutbox('2026-11-06T10:10:00.000Z', 50).map(item => item.text).join('\n')

    svc.onWorkerState({ ...base, summary: '第二次回答', reply: '回答二', updatedAt: '2026-11-06T10:02:00.000Z' })
    const secondText = store.claimOutbox('2026-11-06T10:10:00.000Z', 50).map(item => item.text).join('\n')

    expect(firstText).toContain('回答一')
    expect(secondText).toContain('回答二')
  })

  it('重启后重读的旧 state.json 不会重复入库与投递', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const base = { ticketId: ticket.id, assignmentId: assignment.id, turn: 2, state: 'progress' as const, prNumber: 0, prUrl: '', ackedInputs: [] }

    service.onWorkerState({ ...base, summary: '新进展', updatedAt: '2026-11-06T10:01:00.000Z' })
    const count = store.listReports(ticket.id).length

    service.onWorkerState({
      ...base, state: 'ready', summary: '旧内容',
      reply: '旧回答',
      updatedAt: '2026-11-06T09:00:00.000Z',
    })

    expect(store.listReports(ticket.id)).toHaveLength(count)
  })

  it('追问的回答即使以 progress 上报，也会同步给用户', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const sender = new FakeSender()
    const svc = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      sender,
    })
    svc.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 2, state: 'progress',
      summary: '先回答追问', prNumber: 0, prUrl: '', ackedInputs: ['in_1'],
      reply: '先改 A，因为 A 影响面最大。',
      updatedAt: '2026-11-06T10:03:00.000Z',
    })
    // 追问的回答用户正在等：progress 也立即发送，且后续轮询不会再重复发送。
    svc.syncProgress()

    const text = store.claimOutbox('2026-11-06T10:10:00.000Z', 20).map(item => item.text).join('\n')
    expect(text.match(/先改 A/g)).toHaveLength(1)
  })

  it('progress 上报不逐条发送，轮询时合并成一条进展消息', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const base = { ticketId: ticket.id, assignmentId: assignment.id, state: 'progress' as const, prNumber: 0, prUrl: '', ackedInputs: [] }

    service.onWorkerState({ ...base, turn: 1, summary: '已定位配置入口', updatedAt: '2026-11-06T10:01:00.000Z' })
    service.onWorkerState({ ...base, turn: 2, summary: '正在改超时逻辑', updatedAt: '2026-11-06T10:02:00.000Z' })

    // 上报本身不发消息
    expect(store.listOutbox(20).some(item => item.text.includes('已定位配置入口'))).toBe(false)

    service.syncProgress()

    const digests = store.claimOutbox('2026-11-06T10:10:00.000Z', 50).filter(item => item.text.includes('工单「测试工单」进展'))
    expect(digests).toHaveLength(1)
    expect(digests[0]?.text).toContain('已定位配置入口')
    expect(digests[0]?.text).toContain('正在改超时逻辑')
    expect(digests[0]?.threadId).toBe('om_root')
  })

  it('progress 携带非文本块时立即发送结构化载荷，摘要不重复同一段正文', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const sender = new FakeSender()
    const svc = new RouterService({
      config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
      clock: { now: () => '2026-11-06T10:00:10.000Z' },
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      sender,
    })

    svc.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 2, state: 'progress',
      summary: '已截到对比图', prNumber: 0, prUrl: '', ackedInputs: [],
      replyPayload: {
        blocks: [{ type: 'image', image: { url: 'https://example.com/shot.png' }, caption: 'After' }],
        fallbackText: '进展截图',
      },
      updatedAt: '2026-11-06T10:02:00.000Z',
    })
    svc.syncProgress()

    const items = store.claimOutbox('2026-11-06T10:10:00.000Z', 50)
    const rich = items.find(item => item.key.startsWith('reply:') && item.blocks?.length)
    expect(rich?.text).toBe('进展截图')
    const digests = items.filter(item => item.text.includes('工单「测试工单」进展'))
    expect(digests).toHaveLength(1)
    expect(digests[0]?.text).toContain('已截到对比图')
    expect(digests[0]?.text).not.toContain('进展截图')
  })

  it('内容相同的进展不会重复同步', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!
    const base = { ticketId: ticket.id, assignmentId: assignment.id, state: 'progress' as const, prNumber: 0, prUrl: '', ackedInputs: [] }

    service.onWorkerState({ ...base, turn: 1, summary: '仍在改', updatedAt: '2026-11-06T10:01:00.000Z' })
    service.syncProgress()
    expect(store.claimOutbox('2026-11-06T10:10:00.000Z', 50).filter(item => item.text.includes('仍在改'))).toHaveLength(1)

    service.onWorkerState({ ...base, turn: 2, summary: '仍在改', updatedAt: '2026-11-06T10:02:00.000Z' })
    service.syncProgress()
    expect(store.claimOutbox('2026-11-06T10:10:00.000Z', 50).filter(item => item.text.includes('仍在改'))).toHaveLength(0)
  })

  it('ready 回复不进进展摘要，仍立即发送', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    const assignment = store.latestAssignment(ticket.id)!

    service.onWorkerState({
      ticketId: ticket.id, assignmentId: assignment.id, turn: 1, state: 'ready',
      summary: '完成', prNumber: 0, prUrl: '', ackedInputs: [], reply: '最终交付内容',
      updatedAt: '2026-11-06T10:05:00.000Z',
    })
    service.syncProgress()

    const texts = store.claimOutbox('2026-11-06T10:10:00.000Z', 50).map(item => item.text)
    expect(texts.some(text => text.includes('最终交付内容'))).toBe(true)
    expect(texts.some(text => text.includes('工单「测试工单」进展'))).toBe(false)
  })

  describe('闲置工单治理', () => {
    let seq = 0
    const T0 = Date.parse('2026-11-06T10:00:00.000Z')
    const HOUR = 3_600_000

    function seed(opts: { state?: 'progress' | 'ready'; prState?: 'none' | 'open' } = {}): string {
      seq += 1
      const triggerId = `rt${seq}`
      engine.ingest(makeTrigger({ id: triggerId, externalId: `om_rt_${seq}` }))
      const outcome = engine.decide({
        triggerId,
        decision: 'accept',
        strength: 'explicit',
        reason: 'test',
        title: `闲置工单${seq}`,
        scope: '测试',
        repo: 'acme/web',
        branch: 'main',
      })
      const ticket = outcome.ticket!
      const assignment = engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'term-1', workdir: '/tmp/tk-1' })
      if (opts.prState === 'open') {
        engine.updatePr(ticket.id, { number: 1, url: 'https://github.com/o/r/pull/1', state: 'open' })
      }
      engine.report(assignment.id, {
        ticketId: ticket.id,
        turn: 1,
        state: opts.state ?? 'ready',
        summary: '完成',
        ackedInputs: [],
      })
      return ticket.id
    }

    it('24 小时无进展先提醒，6 小时未回复后自动关闭；关单只停 worker，不删 workspace', async () => {
      const ticketId = seed()

      await service.sweepRetention(T0 + 24 * HOUR + 1000)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')

      // 让提醒真正发出去（Effects 消费 outbox），之后才会进入关闭倒计时
      await service.runOnce()

      // 宽限期内不关闭
      await service.sweepRetention(T0 + 29 * HOUR)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')

      // 宽限期满自动关闭
      await service.sweepRetention(T0 + 30 * HOUR + 1000)
      expect(store.getTicket(ticketId)?.stage).toBe('done')

      const texts = store.listOutbox(50).map(item => item.text)
      expect(texts.some(text => text.includes('24 小时没有新的进展'))).toBe(true)
      expect(texts.some(text => text.includes('已自动关闭'))).toBe(true)

      // 关闭后只停 worker，目录留给定时任务 / 用户手动回收
      await service.runOnce()
      expect(runtime.stopped).toContain('term-1')
      expect(runtime.removed).toHaveLength(0)
    })

    it('提醒还没发出去时不会自动关闭，避免用户没看到通知就被关单', async () => {
      const ticketId = seed()
      await service.sweepRetention(T0 + 24 * HOUR + 1000)

      // 不跑 Effects：提醒仍停留在 outbox pending，宽限期到了也不能关。
      await service.sweepRetention(T0 + 31 * HOUR)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')
    })

    it('PR 仍开着：只催办一次，不自动关闭', async () => {
      const ticketId = seed({ prState: 'open' })

      await service.sweepRetention(T0 + 24 * HOUR + 1000)
      await service.sweepRetention(T0 + 48 * HOUR)

      expect(store.getTicket(ticketId)?.stage).not.toBe('done')
      const urges = store.claimOutbox('2026-11-07T20:00:00.000Z', 50).filter(item => item.text.includes('PR 已经'))
      expect(urges).toHaveLength(1)
    })

    it('执行中 6 小时无上报且终端无输出：转人工，不自动关闭', async () => {
      const ticketId = seed({ state: 'progress' })
      runtime.handles.set('term-1', true)
      runtime.outputAt = '2026-11-06T10:00:00.000Z'

      await service.sweepRetention(T0 + 6 * HOUR + 1000)
      expect(store.getTicket(ticketId)?.stage).toBe('blocked')
      expect(store.getAttention(ticketId)?.question).toContain('6 小时没有上报')

      // 转人工后不再自动关闭
      await service.sweepRetention(T0 + 30 * HOUR)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')
    })

    it('提醒后出现新进展：取消自动关闭', async () => {
      const ticketId = seed()
      await service.sweepRetention(T0 + 24 * HOUR + 1000)

      const assignment = store.latestAssignment(ticketId)!
      store.insertReport({
        id: 'rp_late_1',
        ticketId,
        assignmentId: assignment.id,
        turn: 2,
        state: 'progress',
        summary: '又有进展',
        ackedInputs: [],
        at: new Date(T0 + 25 * HOUR).toISOString(),
      })

      await service.sweepRetention(T0 + 31 * HOUR)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')
      expect(store.getCursor(`retention:reminder:${ticketId}`)).toBeNull()
    })

    it('关单只停 worker，目录留给定时任务 / 用户手动回收', async () => {
      const ticketId = seed()

      await service.sweepRetention(T0 + 24 * HOUR + 1000)
      await service.runOnce()
      await service.sweepRetention(T0 + 30 * HOUR + 1000)
      expect(store.getTicket(ticketId)?.stage).toBe('done')

      await service.runOnce()
      expect(runtime.stopped).toContain('term-1')
      expect(runtime.removed).toHaveLength(0)
    })

    /** 用可控时钟重建服务，模拟「停机一段时间后重新启动」。 */
    function restartService(at: string): RouterService {
      return new RouterService({
        config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
        clock: { now: () => at },
        logger: {
          info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
          warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
          error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
        },
        agentLoopOptions: { batchWindowMs: 0 },
      })
    }

    it('服务启动后不补发闲置提醒：启动前就闲置的工单从启动时刻重新计时', async () => {
      const ticketId = seed()

      const startedAt = T0 + 24 * HOUR
      const restarted = restartService(new Date(startedAt).toISOString())
      await restarted.start()
      await restarted.stop()

      // 启动后的第一轮巡检：积压的闲置工单不补发提醒。
      await restarted.sweepRetention(startedAt + 5 * 60 * 1000)
      expect(store.getCursor(`retention:reminder:${ticketId}`)).toBeNull()
      expect(store.listOutbox(50).some(item => item.text.includes('24 小时没有新的进展'))).toBe(false)

      // 计时从启动时刻重新开始：满 24 小时后照常提醒。
      await restarted.sweepRetention(startedAt + 24 * HOUR + 1000)
      expect(store.getCursor(`retention:reminder:${ticketId}`)).not.toBeNull()
      expect(store.listOutbox(50).some(item => item.text.includes('24 小时没有新的进展'))).toBe(true)
    })

    it('服务启动前发出的提醒：不再补发，关单时间跟着启动基线重排', async () => {
      const ticketId = seed()

      // 运行期先提醒一次，并让提醒真正发出去。
      await service.sweepRetention(T0 + 24 * HOUR + 1000)
      await service.runOnce()
      expect(store.getCursor(`retention:reminder:${ticketId}`)).not.toBeNull()

      // 停机一天后重新启动：旧的宽限期早就过了。
      const startedAt = T0 + 48 * HOUR
      const restarted = restartService(new Date(startedAt).toISOString())
      await restarted.start()
      await restarted.stop()

      // 启动后的第一轮巡检：不关单，也不补发提醒。
      await restarted.sweepRetention(startedAt + 5 * 60 * 1000)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')
      expect(store.getCursor(`retention:reminder:${ticketId}`)).not.toBeNull()
      expect(store.listOutbox(50).filter(item => item.text.includes('24 小时没有新的进展'))).toHaveLength(1)

      // 启动后满 24 小时仍未关单：宽限期从启动时刻重新起算。
      await restarted.sweepRetention(startedAt + 24 * HOUR + 1000)
      expect(store.getTicket(ticketId)?.stage).not.toBe('done')

      // 启动后 24 小时提醒 + 6 小时宽限到齐：照常自动关闭。
      await restarted.sweepRetention(startedAt + 30 * HOUR + 1000)
      expect(store.getTicket(ticketId)?.stage).toBe('done')
    })

    it('启动时记录闲置治理计时基线，便于排查为什么没有立刻提醒', async () => {
      const restarted = restartService(new Date(T0 + 24 * HOUR).toISOString())
      await restarted.start()
      await restarted.stop()

      const baseline = logs.find(entry => entry.message === 'retention:baseline')
      expect(baseline).toBeTruthy()
      expect(baseline?.extra?.baselineAt).toBe(new Date(T0 + 24 * HOUR).toISOString())
    })
  })

  describe('关单后的工作区回收', () => {
    const T0 = Date.parse('2026-11-06T10:00:00.000Z')
    const HOUR = 3_600_000
    let workdir = ''

    beforeEach(() => {
      workdir = mkdtempSync(join(tmpdir(), 'ra-ws-'))
    })

    /**
     * 建一张「已关闭 + 工作区仍在磁盘上」的工单。
     * closedAt 用 Engine 的 clock（固定在 T0），保留期靠 sweep 的 nowMs 控制。
     */
    function seedClosed(stage: 'done' | 'running' = 'done'): string {
      const triggerId = 'rt-ws'
      engine.ingest(makeTrigger({ id: triggerId, externalId: 'om_ws' }))
      const outcome = engine.decide({
        triggerId,
        decision: 'accept',
        strength: 'explicit',
        reason: 'test',
        title: '回收工单',
        scope: '测试',
        repo: 'acme/web',
        branch: 'main',
      })
      const ticket = outcome.ticket!
      const assignment = engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'term-1', workdir })
      store.updateAssignment({ ...assignment, workdir })
      if (stage === 'done') engine.closeTicket(ticket.id, 'test')
      return ticket.id
    }

    it('关单超过保留期后，定时任务回收 workspace', async () => {
      seedClosed()

      // 还没到保留期不动
      await service.sweepClosedWorkspaces(T0 + 10 * HOUR)
      expect(runtime.removed).toHaveLength(0)

      // 超过保留期（默认 24 小时）才回收
      await service.sweepClosedWorkspaces(T0 + 25 * HOUR)
      expect(runtime.removed).toContain(`path:${workdir}`)
      expect(runtime.stopped).toContain('term-1')
    })

    it('在办工单的工作区不会被定时任务回收', async () => {
      seedClosed('running')

      await service.sweepClosedWorkspaces(T0 + 25 * HOUR)
      expect(runtime.removed).toHaveLength(0)
    })

    it('关掉定时回收开关后不回收目录', async () => {
      seedClosed()
      const offService = new RouterService({
        config: { ...config, workspace: { ...config.workspace, enabled: false } },
        store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
        clock: { now: () => '2026-11-06T10:00:10.000Z' },
        logger: {
          info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
          warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
          error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
        },
        agentLoopOptions: { batchWindowMs: 0 },
      })

      await offService.sweepClosedWorkspaces(T0 + 25 * HOUR)
      expect(runtime.removed).toHaveLength(0)
    })

    it('workspace 有未提交改动时不强删，并通知人工处理', async () => {
      seedClosed()
      runtime.removeError = 'worktree has uncommitted changes'

      await service.sweepClosedWorkspaces(T0 + 25 * HOUR)
      expect(runtime.removed).toHaveLength(0)
      expect(store.listOutbox(50).some(item => item.text.includes('未能自动回收'))).toBe(true)
    })

    it('定时回收记 workspace:sweep 汇总', async () => {
      seedClosed()

      await service.sweepClosedWorkspaces(T0 + 25 * HOUR)
      const entry = logs.find(item => item.message === 'workspace:sweep')
      expect(entry?.level).toBe('info')
      expect(entry?.extra).toMatchObject({ due: 1, removed: 1, skipped: 0, keepHours: 24 })
    })

    it('定时回收异常时记 workspace:sweep-failed，不影响主流程', async () => {
      seedClosed()
      service.cleanupWorkspaces = async () => { throw new Error('disk down') }

      await service.sweepClosedWorkspaces(T0 + 25 * HOUR)
      const entry = logs.find(item => item.message === 'workspace:sweep-failed')
      expect(entry?.level).toBe('warn')
      expect(entry?.extra).toMatchObject({ message: 'disk down' })
    })
  })

  it('运行时活性查询失败时记 worker:status-failed，不阻塞主循环', async () => {
    engine.ingest(makeTrigger())
    await service.runOnce()
    const ticket = store.listTickets()[0]!
    runtime.status = async () => { throw new Error('status down') }

    await service.checkIdle()

    const entry = logs.find(item => item.message === 'worker:status-failed')
    expect(entry?.level).toBe('warn')
    expect(entry?.extra).toMatchObject({ ticketId: ticket.id, runtime: 'orca', message: 'status down' })
  })
})
describe('会话文件清理', () => {
  function serviceWithSession(): { service: RouterService; store: Store; config: AppConfig; home: string } {
    const home = mkdtempSync(join(tmpdir(), 'ra-clean-'))
    const store = new Store(':memory:')
    const config = { ...defaultConfig(), home }
    config.feishu = { ...config.feishu, chats: [chatEntry('oc_dev')], allowed: ['ou_alice'] }
    const engine = new Engine({ store, policy: policyOf(config), clock: { now: () => '2026-11-06T10:00:00.000Z' } })
    const service = new RouterService({
      config,
      store,
      engine,
      runtime: new FakeRuntime(),
      decisionEngine: new AcceptEngine(),
      prTracker: new FakePrTracker(),
      clock: { now: () => '2026-11-20T00:00:00.000Z' },
    })
    return { service, store, config, home }
  }

  it('只删 /new 后超过 7 天、且位于 sessions 根目录下的文件', async () => {
    const { service, store, config, home } = serviceWithSession()
    const { mkdirSync, writeFileSync, existsSync } = await import('node:fs')
    const sessionDir = join(home, 'sessions')
    mkdirSync(sessionDir, { recursive: true })
    const oldFile = join(sessionDir, 'old.jsonl')
    writeFileSync(oldFile, '{}')
    store.upsertChatSession({
      sessionKey: 'chat:oc_dev:user:ou_alice',
      chatId: 'oc_dev',
      actorId: 'ou_alice',
      threadId: '',
      sessionFile: oldFile,
      sessionId: 'sid',
      soulVersion: '',
      policyVersion: '',
      createdAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      status: 'superseded',
      resetAt: '2026-10-01T00:00:00.000Z',
      resetBy: 'ou_alice',
      purgedAt: null,
    })
    expect(config.router.session.retentionDays).toBe(7)

    expect(await service.cleanupChatSessions()).toBe(1)
    expect(existsSync(oldFile)).toBe(false)
    expect(store.getChatSession('chat:oc_dev:user:ou_alice')).toBeNull()
    expect(store.getChatSessionByFile(oldFile)?.status).toBe('purged')
  })

  it('路径不在 sessions 根目录下的记录不会被删除', async () => {
    const { service, store } = serviceWithSession()
    const { writeFileSync, existsSync, mkdtempSync: mk } = await import('node:fs')
    const outside = join(mk(join(tmpdir(), 'ra-outside-')), 'keep.jsonl')
    writeFileSync(outside, '{}')
    store.upsertChatSession({
      sessionKey: 'chat:oc_dev:user:ou_bob',
      chatId: 'oc_dev',
      actorId: 'ou_bob',
      threadId: '',
      sessionFile: outside,
      sessionId: 'sid',
      soulVersion: '',
      policyVersion: '',
      createdAt: '2026-10-01T00:00:00.000Z',
      lastUsedAt: '2026-10-01T00:00:00.000Z',
      status: 'superseded',
      resetAt: '2026-10-01T00:00:00.000Z',
      resetBy: 'ou_bob',
      purgedAt: null,
    })

    expect(await service.cleanupChatSessions()).toBe(0)
    expect(existsSync(outside)).toBe(true)
  })
  })

  describe('Worker 选择题闭环', () => {
    let store: Store
    let engine: Engine
    let runtime: FakeRuntime
    let config: AppConfig
    let logs: { level: string; message: string; extra?: Record<string, unknown> }[]
    let now = '2026-11-06T10:00:10.000Z'

    function reset(): void {
      const home = mkdtempSync(join(tmpdir(), 'ra-question-'))
      logs = []
      store = new Store(':memory:')
      config = { ...defaultConfig(), home }
      config.projects = [{ name: 'acme/web', repo: 'acme/web', defaultBranch: 'main' }]
      config.policy = { acceptMode: 'auto', maxWorkers: 2, interruptedRecovery: 'auto', maxAutoRecover: 1 }
      config.feishu = { ...config.feishu, chats: [chatEntry('oc_dev')], allowed: ['ou_alice'] }
      let n = 0
      engine = new Engine({ store, policy: policyOf(config), clock: { now: () => '2026-11-06T10:00:00.000Z' }, ids: { next: p => `${p}_${++n}` } })
      runtime = new FakeRuntime()
      now = '2026-11-06T10:00:10.000Z'
    }

    function questionService() {
      reset()
      const updates: { selected: string[]; expired?: boolean }[] = []
      const adapter = {
        id: 'feishu',
        kind: 'feishu',
        capabilities: {
          threadReply: true, ack: true, richText: true, documents: true, directory: true,
          attachmentsIn: true, attachmentsOut: true, idempotency: true, maxTextLength: 3500,
          directMessage: true, images: true, cards: true, choices: true,
        },
        normalize: () => ({ dropped: 'not-a-message' }),
        send: async () => ({}),
        updateQuestionCard: async (update: { selected: string[]; expired?: boolean }) => {
          updates.push(update)
        },
      }
      const channels = {
        get: (id: string) => id === 'feishu' ? adapter : undefined,
        list: () => [adapter],
      }
      const prTracker = new FakePrTracker()
      const svc = new RouterService({
        config, store, engine, runtime, decisionEngine: new AcceptEngine(), prTracker,
        clock: { now: () => now },
        channels: channels as never,
        logger: {
          info: (message, extra) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
          warn: (message, extra) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
          error: (message, extra) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
        },
        agentLoopOptions: { batchWindowMs: 0 },
      })
      return { svc, updates, advance: (iso: string) => { now = iso } }
    }

    function ask(
      svc: RouterService,
      turn = 2,
      over: { questionId?: string; multi?: boolean } = {},
    ): { ticketId: string; questionId: string } {
      engine.ingest(makeTrigger())
      const { ticket } = engine.decide({ triggerId: 't1', decision: 'accept', strength: 'explicit', reason: 'ok', scope: '测试' })
      const assignment = engine.startAssignment(ticket!.id, { runtimeId: 'orca', handle: 'term-1', workdir: '/tmp/wt' })
      runtime.handles.set('term-1', true)
      svc.onWorkerState({
        ticketId: ticket!.id,
        assignmentId: assignment.id,
        turn,
        state: 'ready',
        summary: '等待选择',
        prNumber: 0,
        prUrl: '',
        ackedInputs: [],
        replyPayload: {
          blocks: [{
            type: 'choices',
            questionId: over.questionId ?? '',
            prompt: '选哪个方案？',
            options: [{ id: 'A', label: '方案 A' }, { id: 'B', label: '方案 B' }],
            ...(over.multi ? { multi: true } : {}),
          }],
          fallbackText: '选哪个方案？',
        },
        updatedAt: '2026-11-06T10:00:10.000Z',
      })
      return { ticketId: ticket!.id, questionId: over.questionId ?? `q_${ticket!.id}_${turn}` }
    }

    it('ask 生成问题卡片；点选后落成 Input、回写卡片并立即投递', async () => {
      const { svc, updates } = questionService()
      const { ticketId, questionId } = ask(svc)

      const outbox = store.listOutbox(10).find(item => item.key.startsWith('reply:'))
      expect(outbox?.blocks?.[0]).toMatchObject({ type: 'choices', questionId, mode: 'callback' })
      expect(store.getQuestion(questionId)).toMatchObject({ status: 'open', prompt: '选哪个方案？' })

      await svc.handleCardAction({
        id: 'ev_1', channelId: 'feishu', chatId: 'oc_dev', messageId: 'om_card', operatorId: 'ou_alice', token: 'tok_1',
        value: { questionId, optionId: 'A' },
      })
      await svc.deliverPendingInputs()

      expect(store.getQuestion(questionId)).toMatchObject({ status: 'answered', answer: 'A', operatorId: 'ou_alice' })
      expect(store.findInputBySourceKey(ticketId, `question:${questionId}`)?.text).toContain('方案 A')
      expect(runtime.delivered.at(-1)?.text).toContain('方案 A')
      expect(updates.at(-1)).toMatchObject({ selected: ['A'] })
      expect(logs.some(entry => entry.message === 'question:answered' && entry.extra?.inputId)).toBe(true)
    })

    it('卡片回调启动失败时 auto 退化为文本序号，不登记 Question', async () => {
      const { svc } = questionService()
      svc.markCardActionsUnavailable('feishu')
      const { ticketId, questionId } = ask(svc)

      const outbox = store.listOutbox(10).find(item => item.key.startsWith('reply:'))
      expect(outbox?.blocks?.[0]).toMatchObject({ type: 'choices', questionId, mode: 'text' })
      expect(store.getQuestion(questionId)).toBeNull()
      expect(ticketId).toBeTruthy()
    })

    it('多选题强制走文本序号，不会生成只能提交一个选项的按钮', async () => {
      const { svc } = questionService()
      const { ticketId, questionId } = ask(svc, 2, { multi: true })

      const outbox = store.listOutbox(10).find(item => item.key.startsWith('reply:'))
      expect(outbox?.blocks?.[0]).toMatchObject({ type: 'choices', questionId, mode: 'text', multi: true })
      expect(store.getQuestion(questionId)).toBeNull()
      expect(ticketId).toBeTruthy()
    })

    it('别的工单已占用的 questionId 不会被复用，降级为文本', async () => {
      const { svc } = questionService()
      const first = ask(svc)
      const shared = first.questionId
      engine.ingest(makeTrigger({ id: 't2', externalId: 'om_2' }))
      const { ticket } = engine.decide({ triggerId: 't2', decision: 'accept', strength: 'explicit', reason: 'ok', scope: '测试' })
      const assignment = engine.startAssignment(ticket!.id, { runtimeId: 'orca', handle: 'term-2', workdir: '/tmp/wt' })
      runtime.handles.set('term-2', true)

      svc.onWorkerState({
        ticketId: ticket!.id,
        assignmentId: assignment.id,
        turn: 2,
        state: 'ready',
        summary: '等待选择',
        prNumber: 0,
        prUrl: '',
        ackedInputs: [],
        replyPayload: {
          blocks: [{
            type: 'choices',
            questionId: shared,
            prompt: '选哪个方案？',
            options: [{ id: 'A', label: '方案 A' }, { id: 'B', label: '方案 B' }],
          }],
          fallbackText: '选哪个方案？',
        },
        updatedAt: '2026-11-06T10:00:12.000Z',
      })

      const outbox = store.listOutbox(20).find(item => item.text === '选哪个方案？' && item.key.includes(ticket!.id))
      expect(outbox?.blocks?.[0]).toMatchObject({ type: 'choices', mode: 'text' })
      expect(store.getQuestion(shared)?.ticketId).toBe(first.ticketId)
      expect(logs.some(entry => entry.message === 'question:rejected' && entry.extra?.reason === 'id-owned-by-other-ticket')).toBe(true)
    })

    it('重复点击不再产生第二条 Input', async () => {
      const { svc } = questionService()
      const { ticketId, questionId } = ask(svc)
      const action = {
        id: 'ev_1', channelId: 'feishu', chatId: 'oc_dev', messageId: 'om_card', operatorId: 'ou_alice', token: 'tok_1',
        value: { questionId, optionId: 'A' },
      }
      await svc.handleCardAction(action)
      await svc.handleCardAction({ ...action, id: 'ev_2' })

      expect(store.listInputs(ticketId).filter(input => input.sourceKey === `question:${questionId}`)).toHaveLength(1)
      expect(logs.some(entry => entry.message === 'question:duplicate')).toBe(true)
    })

    it('requester-only 时名单外点击被拒绝且不投递', async () => {
      const { svc } = questionService()
      config.reply.ask.allow = 'requester'
      const { ticketId, questionId } = ask(svc)

      await svc.handleCardAction({
        id: 'ev_1', channelId: 'feishu', chatId: 'oc_dev', messageId: 'om_card', operatorId: 'ou_bob', token: 'tok_1',
        value: { questionId, optionId: 'A' },
      })

      expect(store.listInputs(ticketId).filter(input => input.sourceKey === `question:${questionId}`)).toHaveLength(0)
      expect(logs.some(entry => entry.message === 'question:rejected' && entry.extra?.reason === 'not-requester')).toBe(true)
    })

    it('到期后标 expired 并提醒一次；之后的点击不再作答', async () => {
      const { svc, advance } = questionService()
      const { ticketId, questionId } = ask(svc)
      advance('2026-11-06T10:31:00.000Z')
      await svc.sweepQuestions()

      expect(store.getQuestion(questionId)?.status).toBe('expired')
      expect(store.listOutbox(20).some(item => item.key === `question:expired:${questionId}`)).toBe(true)
      expect(logs.some(entry => entry.message === 'question:expired' && entry.extra?.questionId === questionId)).toBe(true)

      await svc.handleCardAction({
        id: 'ev_1', channelId: 'feishu', chatId: 'oc_dev', messageId: 'om_card', operatorId: 'ou_alice', token: 'tok_1',
        value: { questionId, optionId: 'A' },
      })
      expect(store.listInputs(ticketId).filter(input => input.sourceKey === `question:${questionId}`)).toHaveLength(0)
    })
  })
