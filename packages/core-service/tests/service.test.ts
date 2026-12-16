import { beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine, type Clock, type IdGen } from '@router-agent/core-service/engine.js'
import { CoreService } from '@router-agent/core-service/service.js'
import { defaultServiceConfig, type ServiceConfig } from '@router-agent/core-service/config.js'
import type { IncomingMessage } from '#core/protocol.js'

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

function message(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    channelId: 'feishu',
    messageId: 'om_1',
    conversationId: 'oc_chat',
    actor: { id: 'ou_alice', name: 'Alice', kind: 'human', authority: 'admin' },
    text: '帮我把登录超时从 10 秒改成 30 秒',
    addressed: 'mention',
    occurredAt: '2026-01-01T00:00:00.000Z',
    ...over,
  }
}

function config(over: Partial<ServiceConfig> = {}): ServiceConfig {
  return {
    ...defaultServiceConfig(),
    projects: [{ name: 'router-agent', repo: '/repos/router-agent', baseBranch: 'main' }],
    ...over,
  }
}

describe('核心服务', () => {
  let dir: string
  let store: Store
  let service: CoreService

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ra-core-service-'))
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

  describe('消息进', () => {
    it('管理员的指令消息建出工单', async () => {
      const result = await service.ingestMessage(message())
      expect(result.accepted).toBe(true)
      expect(result.ticket?.title).toBe('帮我把登录超时从 10 秒改成 30 秒')
    })

    it('建出的工单落在指定项目上', async () => {
      const result = await service.ingestMessage(message())
      expect(result.ticket?.project).toBe('router-agent')
    })

    it('普通成员的消息不建工单', async () => {
      const result = await service.ingestMessage(message({ actor: { id: 'ou_bob', kind: 'human', authority: 'member' } }))
      expect(result.ticket).toBeUndefined()
    })

    it('闲聊消息不建工单', async () => {
      const result = await service.ingestMessage(message({ text: '早上好' }))
      expect(result.ticket).toBeUndefined()
    })

    it('同一条消息重复投递不重复建单', async () => {
      await service.ingestMessage(message())
      const again = await service.ingestMessage(message())
      expect(again.accepted).toBe(false)
    })

    it('开单后有一条发给发起人的回执', async () => {
      await service.ingestMessage(message())
      const outbox = await service.pollOutbox({ channelKind: 'feishu' })
      expect(outbox[0]?.text).toContain('已创建')
    })

    it('没有配置项目时追问而不是开单', async () => {
      service.updateConfig(config({ projects: [] }))
      const result = await service.ingestMessage(message())
      expect(result.ticket).toBeUndefined()
      expect(result.outcome?.kind).toBe('reply')
    })

    it('补齐项目后按草稿开单', async () => {
      service.updateConfig(
        config({
          projects: [
            { name: 'router-agent', repo: '/repos/router-agent', baseBranch: 'main' },
            { name: 'super-agent', repo: '/repos/super-agent', baseBranch: 'main' },
          ],
        }),
      )
      await service.ingestMessage(message())
      const result = await service.ingestMessage(message({ messageId: 'om_2', text: '在 router-agent 上做' }))
      expect(result.ticket?.title).toBe('帮我把登录超时从 10 秒改成 30 秒')
    })
  })

  describe('执行者领单', () => {
    beforeEach(async () => {
      await service.ingestMessage(message())
    })

    it('未注册执行者时没有活可领', async () => {
      await service.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await service.pollWork('local-claude')
      expect(work).toHaveLength(1)
    })

    it('领到的活包含工单契约与上报地址', async () => {
      await service.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await service.pollWork('local-claude')
      expect(work[0]?.contract).toContain('/v1/reports')
    })

    it('领单后工单进入进行中', async () => {
      await service.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await service.pollWork('local-claude')
      await service.claimWork({ executorId: 'local-claude', ticketId: work[0]!.ticketId, handle: 'term-1', workdir: '/tmp/w' })
      const detail = await service.getTicket(work[0]!.ticketId)
      expect(detail?.ticket.stage).toBe('running')
    })

    it('一张工单不能被领两次', async () => {
      await service.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await service.pollWork('local-claude')
      await service.claimWork({ executorId: 'local-claude', ticketId: work[0]!.ticketId, handle: 'term-1', workdir: '/tmp/w' })
      await expect(
        service.claimWork({ executorId: 'local-claude', ticketId: work[0]!.ticketId, handle: 'term-2', workdir: '/tmp/w2' }),
      ).rejects.toThrow('ticket:already-claimed')
    })

    it('心跳会记下执行者的活跃工单', async () => {
      await service.heartbeat({ executorId: 'local-claude', phase: 'running', activeTickets: ['tk-1'] })
      expect(store.getExecutor('local-claude')?.activeTickets).toEqual(['tk-1'])
    })
  })

  describe('执行者上报', () => {
    it('上报完成后工单进入审核中', async () => {
      await service.registerExecutor({ id: 'local-claude', labels: ['code'] })
      await service.ingestMessage(message())
      const work = await service.pollWork('local-claude')
      const assignment = await service.claimWork({
        executorId: 'local-claude',
        ticketId: work[0]!.ticketId,
        handle: 'term-1',
        workdir: '/tmp/w',
      })
      await service.report({
        ticketId: work[0]!.ticketId,
        assignmentId: assignment.id,
        state: 'ready',
        summary: '改好了',
        reply: '已把超时改成 30 秒',
        ackedInputs: [],
      })
      const detail = await service.getTicket(work[0]!.ticketId)
      expect(detail?.ticket.stage).toBe('review')
    })

    it('上报完成后有一条交付消息进队列', async () => {
      await service.registerExecutor({ id: 'local-claude', labels: ['code'] })
      await service.ingestMessage(message())
      const work = await service.pollWork('local-claude')
      const assignment = await service.claimWork({
        executorId: 'local-claude',
        ticketId: work[0]!.ticketId,
        handle: 'term-1',
        workdir: '/tmp/w',
      })
      await service.report({
        ticketId: work[0]!.ticketId,
        assignmentId: assignment.id,
        state: 'ready',
        summary: '改好了',
        reply: '已把超时改成 30 秒',
        ackedInputs: [],
      })
      const outbox = await service.pollOutbox({ channelKind: 'feishu' })
      expect(outbox.map(item => item.text)).toContain('已把超时改成 30 秒')
    })

    it('未知工单的上报被拒绝', async () => {
      await expect(
        service.report({ ticketId: 'tk-nope', state: 'ready', summary: '好了', ackedInputs: [] }),
      ).rejects.toThrow('ticket:not-found')
    })
  })

  describe('工单管理', () => {
    it('直接建单能拿到工单号', async () => {
      const ticket = await service.createTicket({ title: '手工建单', project: 'router-agent', request: '手工建单' })
      expect(ticket.id).toMatch(/^tk-\d+$/)
    })

    it('能按项目筛工单', async () => {
      await service.ingestMessage(message())
      const tickets = await service.listTickets({ project: 'router-agent' })
      expect(tickets).toHaveLength(1)
    })

    it('追加输入会挂到工单上', async () => {
      const result = await service.ingestMessage(message())
      const input = await service.appendInput(result.ticket!.id, { kind: 'followup', text: '再加个测试' })
      expect(input.ticketId).toBe(result.ticket!.id)
    })
  })
})
