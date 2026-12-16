import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { SessionManager, type AgentSession } from '@earendil-works/pi-coding-agent'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine } from '@router-agent/core-service/engine.js'
import { type Policy } from '#core/policy.js'
import type { Trigger } from '#core/model.js'
import type { Logger } from '#infra/logger.js'
import type { PiModelConfig } from '../../src/router/model-config.js'
import { RouterToolbox } from '../../src/router/tools.js'
import { DECISION_TOOL_NAMES, ROUTER_TOOL_SPECS } from '../../src/router/tool-spec.js'
import {
  PiDecisionEngine,
  createDefaultPiSession,
  type PiSessionEvent,
  type PiSessionLike,
  type PiSessionOptions,
} from '../../src/router/pi-decision-engine.js'
import { SqliteSessionPersistence } from '../../src/router/session-persistence.js'
import type { SessionKeyParts } from '../../src/router/session-registry.js'

const policy: Policy = {
  version: 'p1',
  acceptMode: 'auto',
  maxWorkers: 4,
  allowed: ['ou_alice'],
  bots: [],
}

const model: PiModelConfig = { baseUrl: 'https://example.invalid/v1', apiKey: 'sk-test', model: 'test-model' }

/** 取出请求里发给模型的用户正文（wire 上是 JSON 转义过的，解码后才是模型看到的文本）。 */
function userTextsOf(body: string): string {
  const parsed = JSON.parse(body) as { messages?: { role: string; content?: unknown }[] }
  return (parsed.messages ?? [])
    .filter(message => message.role === 'user')
    .map(message => typeof message.content === 'string'
      ? message.content
      : (message.content as { type: string; text?: string }[] | undefined)?.map(part => part.text ?? '').join('') ?? '')
    .join('\n')
}

function trigger(over: Partial<Trigger> = {}): Trigger {
  return {
    id: 't1',
    source: 'feishu',
    externalId: 'om_1',
    threadId: 'feishu:oc_dev:om_1',
    chatId: 'oc_dev',
    chatName: '研发群',
    actorId: 'ou_alice',
    actorName: 'Alice',
    isBot: false,
    text: '登录总是 10 秒就超时，帮我改成 30 秒',
    addressed: 'mention',
    receivedAt: '2026-11-06T10:00:00.000Z',
    disposition: 'pending',
    ...over,
  }
}

function request(over: Partial<Trigger> = {}, canMutate = true) {
  return {
    trigger: trigger(over),
    strength: 'explicit' as const,
    systemPrompt: 'SYSTEM PROMPT',
    userPrompt: '{"trigger":{"id":"t1"}}',
    canMutate,
  }
}

function memberRequest() {
  return { ...request(), toolScope: 'member-analysis-read' as const }
}

function sessionKey(actorId = 'ou_member'): SessionKeyParts {
  return { key: `chat:oc_dev:user:${actorId}`, chatId: 'oc_dev', actorId, threadId: 'feishu:oc_dev:om_1' }
}

class FakeSession implements PiSessionLike {
  messages: unknown[] = []
  promptText = ''
  aborted = false
  disposed = false
  private listeners: Array<(event: PiSessionEvent) => void> = []
  private release: (error?: Error) => void = () => {}
  private readonly deferred = new Promise<void>((resolve, reject) => {
    this.release = error => (error ? reject(error) : resolve())
  })

  constructor(
    readonly opts: PiSessionOptions,
    private readonly behavior: (session: FakeSession) => Promise<void> | void,
  ) {}

  subscribe(listener: (event: PiSessionEvent) => void): () => void {
    this.listeners.push(listener)
    return () => {
      this.listeners = this.listeners.filter(item => item !== listener)
    }
  }

  emit(event: PiSessionEvent): void {
    for (const listener of this.listeners) listener(event)
  }

  async prompt(text: string): Promise<void> {
    this.promptText = text
    await this.behavior(this)
    await this.deferred
  }

  async abort(): Promise<void> {
    this.aborted = true
    this.release(new Error('aborted'))
  }

  finish(): void {
    this.release()
  }

  dispose(): void {
    this.disposed = true
  }
}

function setup(
  behavior: (session: FakeSession) => Promise<void> | void,
  over: {
    timeoutMs?: number
    tokenBudget?: number
    updater?: { check(force?: boolean): Promise<any>; upgrade(options?: { force?: boolean }): Promise<any> }
    scheduleRestart?: () => void
    model?: PiModelConfig
  } = {},
) {
  const store = new Store(':memory:')
  const engine = new Engine({ store, policy })
  const toolbox = new RouterToolbox({
    store,
    engine,
    ...(over.updater ? { updater: over.updater } : {}),
    ...(over.scheduleRestart ? { scheduleRestart: over.scheduleRestart } : {}),
  })
  engine.ingest(trigger())
  const state: { captured: PiSessionOptions | null; session: FakeSession | null } = { captured: null, session: null }
  const enginePi = new PiDecisionEngine({
    model: over.model ?? model,
    toolbox,
    agentDir: '/tmp/ra-pi-test',
    timeoutMs: over.timeoutMs ?? 2_000,
    tokenBudget: over.tokenBudget ?? 1_000,
    sessionFactory: async opts => {
      state.captured = opts
      state.session = new FakeSession(opts, behavior)
      return state.session
    },
  })
  return { store, engine, toolbox, enginePi, state }
}

describe('PiDecisionEngine', () => {
  it('每个 router 工具都声明了角色要求，注册表与白名单一致', () => {
    expect(ROUTER_TOOL_SPECS.every(spec => ['admin', 'member', 'all'].includes(spec.requires))).toBe(true)
    expect(ROUTER_TOOL_SPECS.map(spec => spec.name).sort()).toEqual([...DECISION_TOOL_NAMES].sort())
  })

  it('普通成员 scope 只拿到只读上下文工具：没有任何工单工具', async () => {
    const { enginePi, state } = setup(s => s.finish())
    await enginePi.assess(memberRequest())

    expect(state.captured?.toolNames).toEqual(['router_context'])
    expect(state.captured?.tools.map(tool => tool.name)).toEqual(['router_context'])
    expect(state.captured?.toolNames.some(name => name.includes('ticket'))).toBe(false)
    expect(state.captured?.toolNames).not.toContain('router_decide')
  })

  it('越权调用工单工具被执行时校验拒绝并记 tool:denied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ra-scope-'))
    try {
      const store = new Store(':memory:')
      const engine = new Engine({ store, policy })
      const toolbox = new RouterToolbox({ store, engine })
      engine.ingest(trigger())
      const warnings: Array<{ message: string; extra?: Record<string, unknown> }> = []
      const logger: Logger = {
        info: () => {},
        warn: (message, extra) => warnings.push({ message, extra }),
        error: () => {},
      }
      const enginePi = new PiDecisionEngine({
        model,
        toolbox,
        agentDir: dir,
        sessionPersistence: new SqliteSessionPersistence(store),
        sessionDir: dir,
        logger,
        sessionFactory: async opts => new FakeSession(opts, async s => {
          // 持久会话在创建时绑定全量工具，这里模拟「提示词强行调用」的绕过路径。
          const ticket = s.opts.tools.find(tool => tool.name === 'router_ticket')!
          const outcome = await ticket.execute('call-1', {})
          expect(outcome.content[0]?.text).toContain('permission:tool-denied')
          s.messages = [{ role: 'assistant', content: '我没有权限查看工单。' }]
          s.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 5, output: 5, totalTokens: 10 } } })
          s.finish()
        }),
      })

      const result = await enginePi.assess({ ...memberRequest(), session: sessionKey() })

      expect(result.audit.toolCalls).toEqual([
        { name: 'router_ticket', args: expect.any(String), ok: false, error: 'permission:tool-denied' },
      ])
      expect(warnings).toContainEqual(expect.objectContaining({
        message: 'tool:denied',
        extra: expect.objectContaining({ tool: 'router_ticket', toolScope: 'member-analysis-read' }),
      }))
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('放行读 / 查 / 清理 / 决定四类 router_* 工具，并把 Router 的 system prompt 注入 Pi', async () => {
    const { enginePi, state } = setup(session => session.finish())
    await enginePi.assess(request())

    const expected = [
      'router_context',
      'router_decide',
      'router_read',
      'router_ticket',
      'router_ticket_close',
      'router_ticket_list',
      'router_ticket_progress',
      'router_workspace_remove',
    ]
    expect(state.captured?.toolNames.sort()).toEqual(expected)
    expect(state.captured?.tools.map(tool => tool.name).sort()).toEqual(expected)
    expect(state.captured?.systemPrompt).toBe('SYSTEM PROMPT')
    expect(state.captured?.tools.some(tool => /bash|edit|write|shell/i.test(tool.name))).toBe(false)
  })

  it('有更新能力时才暴露 router_update；安装成功后在本轮结束触发重启', async () => {
    let restarts = 0
    const { enginePi, state } = setup(async s => {
      const update = s.opts.tools.find(tool => tool.name === 'router_update')!
      const outcome = await update.execute('call-1', {})
      expect(outcome.content[0]?.text).toContain('"updated":true')
      s.messages = [{ role: 'assistant', content: '已更新到 v0.4.0，服务即将重启。' }]
      s.finish()
    }, {
      updater: {
        check: async () => ({ current: '0.3.0', latest: '0.4.0', installedVersion: null, hasUpdate: true, checkedAt: null, phase: 'idle', error: null, message: null }),
        upgrade: async () => ({ current: '0.3.0', latest: '0.4.0', installedVersion: '0.4.0', hasUpdate: false, checkedAt: null, phase: 'updated', error: null, message: '已更新到 v0.4.0，重启后生效' }),
      },
      scheduleRestart: () => { restarts += 1 },
    })

    const result = await enginePi.assess(request())

    expect(state.captured?.toolNames).toContain('router_update')
    expect(result.reply).toBe('已更新到 v0.4.0，服务即将重启。')
    // 工具执行完成时不立刻重启；assess 结束、回复已产出后才触发。
    expect(restarts).toBe(1)
    expect(result.audit.toolCalls).toEqual([{ name: 'router_update', args: '{}', ok: true }])
  })

  it('router_decide 只记录 proposal，不写库', async () => {    const { store, enginePi, state } = setup(async s => {
      const decide = s.opts.tools.find(tool => tool.name === 'router_decide')!
      const outcome = await decide.execute('call-1', {
        trigger_id: 't1',
        decision: 'accept',
        reason: '可执行',
        title: '改登录超时',
        scope: '只改超时',
        repo: 'router-agent',
        branch: 'main',
      })
      expect(outcome.content[0]?.text).toContain('accepted')
      s.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 10, output: 5, totalTokens: 15 } } })
      s.finish()
    })

    const result = await enginePi.assess(request())

    expect(result.proposal?.decision).toBe('accept')
    expect(result.proposal?.title).toBe('改登录超时')
    expect(result.audit.toolCalls).toEqual([{ name: 'router_decide', args: expect.any(String), ok: true }])
    expect(result.audit.tokens).toEqual({ input: 10, output: 5, total: 15 })
    expect(store.listTickets()).toHaveLength(0)
    expect(state.session?.promptText).toBe('{"trigger":{"id":"t1"}}')
  })

  it('router_ticket_close 通过 Engine 关单，并把最终答复作为 result.reply 返回', async () => {
    const { store, engine, enginePi } = setup(async s => {
      const close = s.opts.tools.find(tool => tool.name === 'router_ticket_close')!
      const outcome = await close.execute('call-1', { ticket_id: 'tk-1', reason: '用户要求关闭' })
      expect(outcome.content[0]?.text).toContain('closed')
      s.messages = [{ role: 'assistant', content: '已关闭工单 tk-1，workspace 正在回收。' }]
      s.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 10, output: 5, totalTokens: 15 } } })
      s.finish()
    })
    engine.decide({ triggerId: 't1', decision: 'accept', strength: 'explicit', reason: 'ok', title: '调整登录超时' })

    const result = await enginePi.assess(request())

    expect(result.proposal?.decision).toBe('ignore')
    expect(result.proposal?.reason).toBe('ops:tool-reply')
    expect(result.reply).toBe('已关闭工单 tk-1，workspace 正在回收。')
    expect(store.getTicket('tk-1')?.stage).toBe('done')
    expect(result.audit.toolCalls).toEqual([{ name: 'router_ticket_close', args: expect.any(String), ok: true }])
  })

  it('推断消息（未 @ / 未私聊）里的写工具被拒绝，不产生副作用', async () => {
    const { store, engine, enginePi } = setup(async s => {
      const close = s.opts.tools.find(tool => tool.name === 'router_ticket_close')!
      const outcome = await close.execute('call-1', { ticket_id: 'tk-1', reason: '顺手清理' })
      expect(outcome.content[0]?.text).toContain('permission:not-authorized')
      s.messages = [{ role: 'assistant', content: '这张工单需要你明确 @ 我才能关闭。' }]
      s.finish()
    })
    engine.decide({ triggerId: 't1', decision: 'accept', strength: 'explicit', reason: 'ok', title: '调整登录超时' })

    const result = await enginePi.assess(request({ addressed: 'none' }, false))

    expect(store.getTicket('tk-1')?.stage).not.toBe('done')
    expect(result.audit.toolCalls).toEqual([
      { name: 'router_ticket_close', args: expect.any(String), ok: false, error: 'permission:not-authorized' },
    ])
    expect(result.reply).toBe('这张工单需要你明确 @ 我才能关闭。')
  })

  it('超时：abort 当前 session，按 pi:timeout 降级为 unavailable', async () => {
    const { enginePi, state } = setup(() => {
      // 永不完成，等待超时触发 abort。
    }, { timeoutMs: 30 })

    const result = await enginePi.assess(request())

    expect(result.proposal).toBeUndefined()
    expect(result.unavailableReason).toContain('pi:timeout')
    expect(state.session?.aborted).toBe(true)
    expect(state.session?.disposed).toBe(true)
  })

  it('token 预算超限：主动 abort 并按 pi:token-budget 降级', async () => {
    const { enginePi, state } = setup(s => {
      s.emit({ type: 'message_end', message: { role: 'assistant', usage: { input: 800, output: 400, totalTokens: 1_200 } } })
    })
    const result = await enginePi.assess(request())
    expect(result.proposal).toBeUndefined()
    expect(result.unavailableReason).toContain('pi:token-budget')
    expect(state.session?.aborted).toBe(true)
  })

  it('Pi 没调用工具时，从最后一条 assistant 文本里兜底解析 JSON', async () => {
    const { enginePi } = setup(s => {
      s.messages = [{ role: 'assistant', content: '```json\n{"decision":"ignore","reason":"闲聊"}\n```' }]
      s.finish()
    })
    const result = await enginePi.assess(request())
    expect(result.proposal?.decision).toBe('ignore')
    expect(result.proposal?.reason).toBe('闲聊')
  })

  it('没有产出决定时按 pi:no-decision 返回，并保证 dispose', async () => {
    const { enginePi, state } = setup(s => {
      s.messages = []
      s.finish()
    })
    const result = await enginePi.assess(request())
    expect(result.proposal).toBeUndefined()
    expect(result.unavailableReason).toBe('pi:no-decision')
    expect(state.session?.disposed).toBe(true)
  })

  it('把 anthropic-messages 协议与 authHeader 透传给 Pi session', async () => {
    const { enginePi, state } = setup(s => s.finish(), {
      model: {
        baseUrl: 'https://gateway.example.com',
        apiKey: 'sk-anthropic',
        model: 'claude-sonnet-demo',
        api: 'anthropic-messages',
        authHeader: true,
      },
    })
    await enginePi.assess(request())
    expect(state.captured).toMatchObject({
      baseUrl: 'https://gateway.example.com',
      model: 'claude-sonnet-demo',
      api: 'anthropic-messages',
      authHeader: true,
    })
  })

  it('reply 走同一个 Pi 通道但不开放任何工具', async () => {
    const { enginePi, state } = setup(s => {
      s.messages = [{ role: 'assistant', content: '收到～需要我改哪块？' }]
      s.finish()
    })
    const text = await enginePi.reply({ systemPrompt: 'CONV SYSTEM', userPrompt: '{"message":"在吗"}' })
    expect(text).toBe('收到～需要我改哪块？')
    expect(state.captured?.toolNames).toEqual([])
    expect(state.captured?.tools).toEqual([])
    expect(state.captured?.systemPrompt).toBe('CONV SYSTEM')
    expect(state.session?.promptText).toBe('{"message":"在吗"}')
  })

  it('reply 超时 / 空回复会抛错，由 AgentLoop 退回固定话术', async () => {
    const timed = setup(() => {}, { timeoutMs: 30 })
    await expect(timed.enginePi.reply({ systemPrompt: 'S', userPrompt: 'U' })).rejects.toThrow('pi:timeout')

    const empty = setup(s => s.finish())
    await expect(empty.enginePi.reply({ systemPrompt: 'S', userPrompt: 'U' })).rejects.toThrow('pi:empty-reply')
  })
})

it('真实 Pi SDK 只在当前模型请求注入偏好，下一轮、压缩和会话文件均不残留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ra-pi-memory-'))
  const requests: string[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(body)
    const reply = {
      id: 'chatcmpl-test',
      object: 'chat.completion.chunk',
      created: 0,
      model: model.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.end(`data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n`)
  })
  let session: PiSessionLike | undefined
  try {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('模型测试服务未启动')
    const manager = SessionManager.create(dir, dir)
    session = await createDefaultPiSession({
      cwd: dir,
      agentDir: join(dir, 'pi'),
      systemPrompt: 'SYSTEM PROMPT',
      toolNames: [],
      tools: [],
      ...model,
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      sessionManager: manager,
      compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 },
    })
    expect(session.promptWithReplyPreferences).toBeDefined()
    await session.promptWithReplyPreferences?.('第一轮', { 回复语言: '日语' })
    await session.promptWithReplyPreferences?.('第二轮')

    expect(requests).toHaveLength(2)
    expect(requests[0]).toContain('已保存的用户回复偏好')
    expect(requests[0]).toContain('日语')
    // 注入给模型的正文不能带 '{'：研判要输出 JSON 决定，注入的 '{' 会顶掉 extractJsonObject 取到的对象。
    const injected = userTextsOf(requests[0]!)
    expect(injected).toContain('已保存的用户回复偏好')
    expect(injected).toContain('日语')
    expect(injected).not.toContain('{')
    expect(requests[1]).toContain('第一轮')
    expect(requests[1]).not.toContain('日语')
    await (session as unknown as AgentSession).compact()
    const summaries = requests.slice(2).join('\n')
    expect(summaries).toContain('第一轮')
    expect(summaries).not.toContain('日语')
    const file = manager.getSessionFile()
    if (!file) throw new Error('Pi 没生成会话文件')
    const transcript = readFileSync(file, 'utf8')
    expect(transcript).toContain('第一轮')
    expect(transcript).toContain('第二轮')
    expect(transcript).toContain('"type":"compaction"')
    expect(transcript).not.toContain('已保存的用户回复偏好')
    expect(transcript).not.toContain('日语')
  } finally {
    session?.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(dir, { recursive: true, force: true })
  }
})
