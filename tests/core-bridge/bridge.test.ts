import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine, type Clock, type IdGen } from '@router-agent/core-service/engine.js'
import { CoreService } from '@router-agent/core-service/service.js'
import { defaultServiceConfig, type ServiceConfig } from '@router-agent/core-service/config.js'
import { ChannelBridge } from '../../src/core-bridge/channel-bridge.js'
import { OutboxRelay } from '../../src/core-bridge/outbox-relay.js'
import { ExecutorLoop } from '../../src/core-bridge/executor-loop.js'
import type { Trigger } from '#core/model.js'
import type { OutboxMessage } from '#core/protocol.js'
import type { AgentStatus, InboundMessage, StartResult, WorkerContext, WorkerRef, WorkerRuntime } from '#runtime/port.js'

class FixedClock implements Clock {
  constructor(private value: string) {}
  now(): string {
    return this.value
  }
  advance(ms: number): void {
    this.value = new Date(new Date(this.value).getTime() + ms).toISOString()
  }
}

class SeqIds implements IdGen {
  private n = 0
  next(prefix: string): string {
    this.n += 1
    return `${prefix}_${this.n}`
  }
}

function config(over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    ...defaultServiceConfig(),
    projects: [{ name: 'router-agent', repo: '/repos/router-agent', baseBranch: 'main' }],
    ...over,
  }
}

function trigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 'trg_1',
    source: 'feishu',
    channelId: 'feishu',
    externalId: 'om_1',
    threadId: 'oc_chat',
    chatId: 'oc_chat',
    chatName: '开发群',
    actorId: 'ou_alice',
    actorName: 'Alice',
    isBot: false,
    authority: 'admin',
    text: '帮我把登录超时从 10 秒改成 30 秒',
    addressed: 'mention',
    receivedAt: '2026-01-01T00:00:00.000Z',
    disposition: 'pending',
    ...over,
  }
}

/** 记录收到的消息的出站发送器；通道是 IO 边界，这里用假实现。 */
class RecordingSender {
  readonly sent: OutboxMessage[] = []
  failWith?: string

  async send(item: OutboxMessage): Promise<void> {
    if (this.failWith) throw new Error(this.failWith)
    this.sent.push(item)
  }
}

/** 记录启动与投递的运行时；运行时是 IO 边界，这里用假实现。 */
class StubRuntime implements WorkerRuntime {
  readonly id = 'stub-runtime'
  readonly capabilities = {
    agent: { liveStatus: false, processExit: true, output: false, activity: false, structuredInput: true, nudge: false },
    workspace: { cleanup: false, prLink: false, discovery: false },
  }
  readonly started: WorkerContext[] = []
  readonly delivered: { ref: WorkerRef; inputs: InboundMessage[] }[] = []
  readonly stopped: { ref: WorkerRef; reason: string }[] = []
  failStart?: string

  async start(ctx: WorkerContext): Promise<StartResult> {
    if (this.failStart) throw new Error(this.failStart)
    this.started.push(ctx)
    return { handle: 'handle-1', workdir: '/tmp/work' }
  }

  async deliver(ref: WorkerRef, inputs: InboundMessage[]): Promise<{ status: 'accepted'; inputIds: string[] }> {
    this.delivered.push({ ref, inputs })
    return { status: 'accepted', inputIds: inputs.map(input => input.id) }
  }

  async stop(ref: WorkerRef, reason: string): Promise<void> {
    this.stopped.push({ ref, reason })
  }

  async status(_ref: WorkerRef): Promise<AgentStatus | null> {
    return null
  }
}

describe('核心服务桥接', () => {
  let dir: string
  let store: Store
  let service: CoreService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ra-bridge-'))
    store = new Store(join(dir, 'state.db'))
    const clock = new FixedClock('2026-01-01T00:00:00.000Z')
    service = new CoreService({
      store,
      engine: new Engine({ store, policy: config().policy, clock, ids: new SeqIds() }),
      config: config(),
      clock,
      ids: new SeqIds(),
      publicBaseUrl: 'http://127.0.0.1:8787',
      workersDir: join(dir, 'workers'),
    })
  })

  describe('通道桥接', () => {
    it('管理员的消息会在服务里建出工单', async () => {
      const bridge = new ChannelBridge({ client: service })
      expect(await bridge.ingest(trigger())).toBe(true)
      expect(await service.listTickets()).toHaveLength(1)
    })

    it('普通成员的消息不会建出工单', async () => {
      const bridge = new ChannelBridge({ client: service })
      await bridge.ingest(trigger({ authority: 'member' }))
      expect(await service.listTickets()).toHaveLength(0)
    })

    it('通道没给权限时按宿主名单判定', async () => {
      const bridge = new ChannelBridge({
        client: service,
        resolveAuthority: () => 'admin',
      })
      await bridge.ingest(trigger({ authority: undefined }))
      expect(await service.listTickets()).toHaveLength(1)
    })

    it('同一条消息重复投递不会建两张单', async () => {
      const bridge = new ChannelBridge({ client: service })
      await bridge.ingest(trigger())
      expect(await bridge.ingest(trigger())).toBe(false)
      expect(await service.listTickets()).toHaveLength(1)
    })
  })

  describe('出站桥接', () => {
    it('服务队列里的消息会被发到通道', async () => {
      const sender = new RecordingSender()
      const relay = new OutboxRelay({ client: service, sender })
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      expect(await relay.relayOnce()).toBe(1)
      expect(sender.sent[0]?.text).toContain('已创建')
    })

    it('发成功的消息会被确认，不再重复发送', async () => {
      const sender = new RecordingSender()
      const relay = new OutboxRelay({ client: service, sender })
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      await relay.relayOnce()
      expect(await relay.relayOnce()).toBe(0)
    })

    it('发送失败时把原因写回服务', async () => {
      const sender = new RecordingSender()
      sender.failWith = '通道不可用'
      const relay = new OutboxRelay({ client: service, sender })
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      expect(await relay.relayOnce()).toBe(0)
      const queued = store.listOutbox(10)
      expect(queued[0]?.lastError).toContain('通道不可用')
    })
  })

  describe('执行者桥接', () => {
    it('登记后能领到活', async () => {
      const runtime = new StubRuntime()
      const loop = new ExecutorLoop({ client: service, runtime, executorId: 'local-stub' })
      await loop.register()
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      expect(await loop.tick()).toBe(1)
    })

    it('领到的活带工单契约交给运行时', async () => {
      const runtime = new StubRuntime()
      const loop = new ExecutorLoop({ client: service, runtime, executorId: 'local-stub' })
      await loop.register()
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      await loop.tick()
      expect(runtime.started[0]?.brief?.contract).toContain('/v1/reports')
    })

    it('领单后工单进入进行中', async () => {
      const runtime = new StubRuntime()
      const loop = new ExecutorLoop({ client: service, runtime, executorId: 'local-stub' })
      await loop.register()
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      await loop.tick()
      const tickets = await service.listTickets()
      expect(tickets[0]?.stage).toBe('running')
    })

    it('心跳会报出正在跑的工单', async () => {
      const runtime = new StubRuntime()
      const loop = new ExecutorLoop({ client: service, runtime, executorId: 'local-stub' })
      await loop.register()
      await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      await loop.tick()
      await loop.heartbeat('running')
      const executors = await service.listExecutors()
      expect(executors[0]?.activeTickets).toHaveLength(1)
    })

    it('工单关单后运行时会被停掉', async () => {
      const runtime = new StubRuntime()
      const loop = new ExecutorLoop({ client: service, runtime, executorId: 'local-stub' })
      await loop.register()
      const result = await service.ingestMessage({
        channelId: 'feishu',
        messageId: 'om_1',
        conversationId: 'oc_chat',
        actor: { id: 'ou_alice', kind: 'human', authority: 'admin' },
        text: '帮我把登录超时从 10 秒改成 30 秒',
        addressed: 'mention',
        occurredAt: '2026-01-01T00:00:00.000Z',
      })
      await loop.tick()
      await service.stopTicket(result.ticket!.id, 'manual')
      await loop.tick()
      expect(runtime.stopped[0]?.reason).toBe('ticket-closed')
    })
  })
})
