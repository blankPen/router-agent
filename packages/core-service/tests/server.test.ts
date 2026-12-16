import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine, type Clock, type IdGen } from '@router-agent/core-service/engine.js'
import { CoreService } from '@router-agent/core-service/service.js'
import { createCoreServer } from '@router-agent/core-service/server/server.js'
import { HttpCoreClient } from '@router-agent/core-service/client/http.js'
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

const TOKEN = 'core-secret'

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

describe('核心服务 HTTP 出口', () => {
  let dir: string
  let service: CoreService
  let port: number
  let client: HttpCoreClient

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'ra-core-http-'))
    const store = new Store(join(dir, 'state.db'))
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
    const server = createCoreServer({ service, token: TOKEN })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    port = (server.address() as AddressInfo).port
    client = new HttpCoreClient({ baseUrl: `http://127.0.0.1:${port}`, token: TOKEN })
  })

  afterEach(() => {
    // 服务只监听回环端口，随测试结束自然释放。
  })

  describe('入站消息', () => {
    it('管理员消息经 HTTP 进服务会建出工单', async () => {
      const result = await client.ingestMessage(message())
      expect(result.accepted).toBe(true)
      expect(result.ticket?.title).toBe('帮我把登录超时从 10 秒改成 30 秒')
    })

    it('普通成员的消息经 HTTP 进来不建工单', async () => {
      const result = await client.ingestMessage(
        message({ actor: { id: 'ou_bob', kind: 'human', authority: 'member' } }),
      )
      expect(result.ticket).toBeUndefined()
    })
  })

  describe('鉴权', () => {
    it('没有令牌时请求被拒', async () => {
      const anon = new HttpCoreClient({ baseUrl: `http://127.0.0.1:${port}` })
      await expect(anon.listTickets()).rejects.toThrow('auth:required')
    })

    it('令牌不对时请求被拒', async () => {
      const wrong = new HttpCoreClient({ baseUrl: `http://127.0.0.1:${port}`, token: 'nope' })
      await expect(wrong.listTickets()).rejects.toThrow('auth:required')
    })
  })

  describe('工单管理', () => {
    it('客户端列出的工单与服务直连一致', async () => {
      await client.ingestMessage(message())
      const overHttp = await client.listTickets()
      const direct = await service.listTickets()
      expect(overHttp.map(ticket => ticket.id)).toEqual(direct.map(ticket => ticket.id))
    })

    it('查不到的工单返回 null', async () => {
      expect(await client.getTicket('tk-nope')).toBeNull()
    })

    it('直接建单能拿到工单号', async () => {
      const ticket = await client.createTicket({ title: '手工建单', project: 'router-agent', request: '手工建单' })
      expect(ticket.id).toMatch(/^tk-\d+$/)
    })

    it('追加输入会挂到工单上', async () => {
      const result = await client.ingestMessage(message())
      const input = await client.appendInput(result.ticket!.id, { kind: 'followup', text: '再加个测试' })
      expect(input.ticketId).toBe(result.ticket!.id)
    })
  })

  describe('执行者', () => {
    it('注册后能领到活', async () => {
      await client.ingestMessage(message())
      await client.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await client.pollWork('local-claude')
      expect(work).toHaveLength(1)
    })

    it('领单后工单进入进行中', async () => {
      await client.ingestMessage(message())
      await client.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await client.pollWork('local-claude')
      await client.claimWork({
        executorId: 'local-claude',
        ticketId: work[0]!.ticketId,
        handle: 'term-1',
        workdir: '/tmp/w',
      })
      const detail = await client.getTicket(work[0]!.ticketId)
      expect(detail?.ticket.stage).toBe('running')
    })

    it('领单后回填的运行时句柄能被查到', async () => {
      await client.ingestMessage(message())
      await client.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await client.pollWork('local-claude')
      const assignment = await client.claimWork({
        executorId: 'local-claude',
        ticketId: work[0]!.ticketId,
        handle: '',
        workdir: '',
      })
      await client.updateAssignment(assignment.id, { handle: 'term-1', workdir: '/tmp/w' })
      const detail = await client.getTicket(work[0]!.ticketId)
      expect(detail?.assignment?.handle).toBe('term-1')
    })

    it('上报完成后工单进入审核中', async () => {
      await client.ingestMessage(message())
      await client.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const work = await client.pollWork('local-claude')
      const assignment = await client.claimWork({
        executorId: 'local-claude',
        ticketId: work[0]!.ticketId,
        handle: 'term-1',
        workdir: '/tmp/w',
      })
      await client.report({
        ticketId: work[0]!.ticketId,
        assignmentId: assignment.id,
        state: 'ready',
        summary: '改好了',
        reply: '已把超时改成 30 秒',
        ackedInputs: [],
      })
      const detail = await client.getTicket(work[0]!.ticketId)
      expect(detail?.ticket.stage).toBe('review')
    })

    it('未知工单的上报被拒绝并带上错误码', async () => {
      await expect(
        client.report({ ticketId: 'tk-nope', state: 'ready', summary: '好了', ackedInputs: [] }),
      ).rejects.toThrow('ticket:not-found')
    })

    it('已登记的执行者能被列出', async () => {
      await client.registerExecutor({ id: 'local-claude', labels: ['code'] })
      const executors = await client.listExecutors()
      expect(executors.map(item => item.id)).toContain('local-claude')
    })
  })

  describe('出站队列', () => {
    it('回执能被取出并确认', async () => {
      await client.ingestMessage(message())
      const items = await client.pollOutbox({ channelKind: 'feishu' })
      expect(items[0]?.text).toContain('已创建')
      await client.ackOutbox(items[0]!.id)
      expect(await client.pollOutbox({ channelKind: 'feishu' })).toHaveLength(0)
    })
  })

  describe('配置', () => {
    it('能读回服务配置', async () => {
      const config = await client.getConfig()
      expect(config.projects[0]?.name).toBe('router-agent')
    })
  })
})
