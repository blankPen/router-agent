import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Store } from '@router-agent/core-service/store/db.js'
import { Engine } from '@router-agent/core-service/engine.js'
import { AgentLoop, clarifyFallback, isReopenRequest, isSmallTalk } from '../../src/router/agent-loop.js'
import type {
  DecisionEngine,
  DecisionEngineResult,
  DecisionProposal,
  DecisionRequest,
  ReplyRequest,
} from '../../src/router/decision-engine.js'
import { proposalFromJson } from '../../src/router/decision-engine.js'
import { extractJsonObject } from '../../src/router/model-config.js'
import type { Trigger } from '#core/model.js'
import { admitsByScope, effectiveAdmins, scopeOf, type Policy } from '#core/policy.js'
import { chatEntry } from '../../src/config.js'
import { normalizeFeishuEventDetailed, type FeishuConfig, type UnaddressedContext } from '@router-agent/channel-feishu'
import type { ReplyPreferences } from '@router-agent/core-service/memory.js'
import type { DispatchSettings } from '../../src/router/dispatch.js'
import type { SessionKeyParts } from '../../src/router/session-registry.js'

interface FakeResponse {
  content: string | null
  toolCalls: { id: string; name: string; arguments: string }[]
  usage?: { input: number; output: number; total: number }
  /** 研判阶段已经生成好的用户答复（模拟查询 / 清理工具的执行结果）。 */
  reply?: string
}

/** 用确定性响应模拟 Pi 研判与回复两条通道。 */
class FakeEngine implements DecisionEngine {
  requests: { kind: 'assess' | 'reply'; systemPrompt: string; userPrompt: string; canMutate?: boolean; session?: SessionKeyParts; replyPreferences?: ReplyPreferences }[] = []
  sessions = { reset: [] as string[], transcripts: [] as { key: string; text: string }[] }
  constructor(private responses: FakeResponse[]) {}

  async assess(req: DecisionRequest): Promise<DecisionEngineResult> {
    this.requests.push({ kind: 'assess', systemPrompt: req.systemPrompt, userPrompt: req.userPrompt, canMutate: req.canMutate, replyPreferences: req.replyPreferences, ...(req.session ? { session: req.session } : {}) })
    const res = this.responses.shift() ?? { content: '{"decision":"ignore","reason":"no more responses"}', toolCalls: [] }
    const audit = {
      engine: 'pi' as const,
      triggerId: req.trigger.id,
      durationMs: 1,
      toolCalls: [] as { name: string; args: string; ok: boolean }[],
      tokens: res.usage ?? { input: 0, output: 0, total: 0 },
      promptChars: { system: req.systemPrompt.length, user: req.userPrompt.length },
    }
    if (res.toolCalls.length > 0) {
      const decide = res.toolCalls.find(call => call.name === 'router_decide')
      if (!decide) return { unavailableReason: 'no decision', audit }
      let args: Record<string, unknown>
      try {
        args = JSON.parse(decide.arguments) as Record<string, unknown>
      } catch {
        return { unavailableReason: 'invalid-json-arguments', audit }
      }
      const parsed = proposalFromJson(args, req.trigger.id, req.strength)
      if (parsed.kind === 'proposal') {
        audit.toolCalls.push({ name: 'router_decide', args: decide.arguments, ok: true })
        return { proposal: parsed.proposal, ...(res.reply ? { reply: res.reply } : {}), audit }
      }
      return { unavailableReason: parsed.reason, audit }
    }
    const json = extractJsonObject(res.content)
    if (!json) return { unavailableReason: '模型未给出可解析的决定', audit }
    const parsed = proposalFromJson(json, req.trigger.id, req.strength)
    if (parsed.kind === 'proposal') return { proposal: parsed.proposal, ...(res.reply ? { reply: res.reply } : {}), audit }
    return { unavailableReason: parsed.reason, audit }
  }

  async reply(req: ReplyRequest): Promise<string> {
    this.requests.push({ kind: 'reply', systemPrompt: req.systemPrompt, userPrompt: req.userPrompt, replyPreferences: req.replyPreferences })
    return this.responses.shift()?.content ?? ''
  }

  async resetSession(session: SessionKeyParts, by: string): Promise<void> {
    this.sessions.reset.push(`${session.key}@${by}`)
  }

  async recordTranscript(session: SessionKeyParts, text: string): Promise<void> {
    this.sessions.transcripts.push({ key: session.key, text })
  }
}

const policy: Policy = {
  version: 'p1',
  acceptMode: 'auto',
  maxWorkers: 4,
  allowed: ['ou_alice'],
  bots: [],
  
}

const ACCEPT = (title = '延长登录超时到 30 秒'): FakeResponse => ({ content: JSON.stringify({ decision: 'accept', reason: '明确的可执行请求', title, scope: '只调整登录超时配置' }), toolCalls: [] })
const IGNORE = (reason = '闲聊'): FakeResponse => ({ content: JSON.stringify({ decision: 'ignore', reason }), toolCalls: [] })
const SAY = (text: string): FakeResponse => ({ content: text, toolCalls: [] })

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

function setup(
  responses: FakeResponse[] = [],
  dispatch?: DispatchSettings,
  replyAlwaysChats?: string[],
  sessions = false,
  policyOverride?: Policy,
  logger?: { info(message: string, extra?: Record<string, unknown>): void; warn(message: string, extra?: Record<string, unknown>): void; error(message: string, extra?: Record<string, unknown>): void },
) {
  const store = new Store(':memory:')
  const clock = { now: () => '2026-11-06T10:00:10.000Z' }
  let n = 0
  const ids = { next: (p: string) => `${p}_${++n}` }
  const engine = new Engine({ store, policy: policyOverride ?? policy, clock, ids })
  const fake = new FakeEngine(responses)
  const loop = new AgentLoop({
    engine,
    decisionEngine: fake,
    clock,
    batchWindowMs: 5000,
    source: 'feishu',
    ...(dispatch ? { dispatch } : {}),
    ...(replyAlwaysChats ? { replyAlwaysChats } : {}),
    ...(sessions ? { sessionsEnabled: true, sessionKeyScope: 'user' as const } : {}),
    ...(logger ? { logger } : {}),
  })
  return { store, engine, llm: fake, loop }
}

describe('Router 常驻 Agent Loop', () => {
  it('显式请求经 LLM 确认后接单，强度保持 explicit', async () => {
    const { engine, llm, loop } = setup([ACCEPT()])
    engine.ingest(trigger())

    const result = await loop.tick()
    expect(llm.requests).toHaveLength(1)
    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.title).toBe('延长登录超时到 30 秒')
    const decision = engine.store.getDecision(engine.store.listTriggers()[0]!.decisionId!)
    expect(decision?.strength).toBe('explicit')
  })

  it('显式寒暄：用模型生成的礼貌回复，不开单，且是普通消息而非话题', async () => {
    const { engine, loop, store } = setup([SAY('你好呀，需要我帮你改点什么？')])
    engine.ingest(trigger({ text: '你好，在吗' }))

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(0)
    expect(result.replied).toBe(1)
    expect(engine.store.listTickets()).toHaveLength(0)

    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.text).toBe('你好呀，需要我帮你改点什么？')
    expect(outbox[0]?.threadId).toBe('')
  })

  it('写工具授权只看名单：名单内 @ / 私聊允许，名单外即使 @ 也拒绝', async () => {
    const { engine, llm, loop } = setup([])
    engine.ingest(trigger({ id: 't_listed', externalId: 'om_listed', threadId: 'feishu:oc_dev:om_listed', actorId: 'ou_alice', addressed: 'mention' }))
    engine.ingest(trigger({ id: 't_unlisted', externalId: 'om_unlisted', threadId: 'feishu:oc_dev:om_unlisted', actorId: 'ou_mallory', addressed: 'mention' }))
    engine.ingest(trigger({ id: 't_dm', externalId: 'om_dm', threadId: 'feishu:oc_dev:om_dm', actorId: 'ou_alice', addressed: 'direct' }))

    await loop.tick()

    const assessed = llm.requests
      .filter(item => item.kind === 'assess')
      .map(item => {
        const prompt = JSON.parse(item.userPrompt) as { trigger: { actor: string; addressed: string } }
        return { actor: prompt.trigger.actor, addressed: prompt.trigger.addressed, canMutate: item.canMutate }
      })
    expect(assessed).toEqual(expect.arrayContaining([
      { actor: 'ou_alice', addressed: 'mention', canMutate: true },
      { actor: 'ou_mallory', addressed: 'mention', canMutate: false },
      { actor: 'ou_alice', addressed: 'direct', canMutate: true },
    ]))
    expect(assessed).toHaveLength(3)
  })

  it('查询 / 清理工具已经生成答复时直接发送，不再多调一次回复模型', async () => {
    const { engine, llm, loop, store } = setup([{
      content: JSON.stringify({ decision: 'ignore', reason: 'ops:closed-tk-1' }),
      toolCalls: [],
      reply: '已关闭工单 tk-1，workspace 正在回收。',
    }])
    engine.ingest(trigger({ text: '把 tk-1 关掉' }))

    const result = await loop.tick()
    expect(result.replied).toBe(1)
    expect(llm.requests.filter(item => item.kind === 'reply')).toHaveLength(0)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.text).toBe('已关闭工单 tk-1，workspace 正在回收。')
  })

  it('纯附件消息不开单：不调模型，回一句请补充文字', async () => {
    const { engine, llm, loop, store } = setup([])
    engine.ingest(trigger({ id: 't_img', externalId: 'om_img', mediaOnly: true, text: '[图片]' }))

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(0)
    expect(result.replied).toBe(1)
    expect(llm.requests).toHaveLength(0)
    expect(engine.store.listTickets()).toHaveLength(0)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.text).toContain('文字')
  })

  it('群里的纯附件消息（未被 @）完全静默', async () => {
    const { engine, loop, store } = setup([])
    engine.ingest(trigger({ id: 't_img2', externalId: 'om_img2', mediaOnly: true, text: '[图片]', addressed: 'none' }))

    await loop.tick()
    expect(store.claimOutbox('2026-11-06T10:00:20.000Z', 10)).toHaveLength(0)
  })

  it('接单后只发一条话题消息，不再额外发普通 ack', async () => {
    const { engine, loop, store } = setup([ACCEPT('改登录超时')])
    engine.ingest(trigger({ text: '把登录超时改成 30 秒' }))

    await loop.tick()
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox).toHaveLength(1)
    const thread = outbox[0]!
    expect(thread.key).toMatch(/^thread:/)
    expect(thread.threadId).toBe('om_1')
    expect(thread.originMessageId).toBe('om_1')
    expect(thread.text).toContain('已开始执行')
    expect(thread.text).toContain('后续进展会在这个话题里更新')
  })

  it('推断候选通过工具调用接单，强度仍是 inferred', async () => {
    const { engine, llm, loop } = setup([{
      content: null,
      toolCalls: [{
        id: 'call_1',
        name: 'router_decide',
        arguments: JSON.stringify({ trigger_id: 't1', decision: 'accept', reason: '明确请求', title: '延长登录超时', scope: '只调配置', rules: ['bugfix'] }),
      }],
    }])
    engine.ingest(trigger({ addressed: 'none' }))

    const result = await loop.tick()
    expect(llm.requests).toHaveLength(1)
    expect(result.accepted[0]?.title).toBe('延长登录超时')
    const decision = engine.store.getDecision(engine.store.listTriggers()[0]!.decisionId!)
    expect(decision?.strength).toBe('inferred')
    expect(engine.store.getMandate(engine.store.listTickets()[0]!.mandateId)?.rules).toEqual(['bugfix'])
  })

  it('未 @ 的群消息被判闲聊时完全静默，不刷屏', async () => {
    const { engine, loop, store } = setup([IGNORE('闲聊')])
    engine.ingest(trigger({ addressed: 'none', text: '哈哈哈今天天气不错' }))

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(0)
    expect(store.claimOutbox('2026-11-06T10:00:20.000Z', 10)).toHaveLength(0)
  })

  it('mode=all 的群里未 @ 也要回：判闲聊时正常回一句，不开单', async () => {
    const { engine, loop, store } = setup([IGNORE('只是提问'), SAY('这个我看下，先不动代码。')], undefined, ['oc_dev'])
    engine.ingest(trigger({ addressed: 'none', text: 'router agent 有内置什么工具么' }))

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(0)
    expect(result.replied).toBe(1)
    expect(engine.store.listTickets()).toHaveLength(0)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.text).toBe('这个我看下，先不动代码。')
    expect(outbox[0]?.threadId).toBe('')
  })

  it('mode=all 的群里未 @ 但判接单：照常开单，只发一条话题消息', async () => {
    const { engine, loop, store } = setup([ACCEPT('加个重试')], undefined, ['oc_dev'])
    engine.ingest(trigger({ addressed: 'none', text: 'router-agent 加个重试' }))

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(1)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.key).toMatch(/^thread:/)
    expect(outbox[0]?.text).toContain('已开始执行')
    expect(outbox[0]?.threadId).toBe('om_1')
  })

  it('私聊被判闲聊时礼貌回一句（普通消息）', async () => {
    const { engine, loop, store } = setup([IGNORE('只是在问候'), SAY('收到～需要我改哪块？')])
    engine.ingest(trigger({ addressed: 'direct', text: '在吗' }))

    const result = await loop.tick()
    expect(result.replied).toBe(1)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox[0]?.text).toBe('收到～需要我改哪块？')
    expect(outbox[0]?.threadId).toBe('')
  })

  it('模型输出不是合法 JSON 时记为 unavailable，不建单也不打扰未 @ 的群', async () => {
    const { engine, loop, store } = setup([{ content: '我觉得可以看看', toolCalls: [] }])
    engine.ingest(trigger({ addressed: 'none' }))

    const result = await loop.tick()
    expect(result.unavailable).toBe(1)
    const decision = engine.store.getDecision(engine.store.listTriggers()[0]!.decisionId!)
    expect(decision?.decision).toBe('unavailable')
    expect(store.claimOutbox('2026-11-06T10:00:20.000Z', 10)).toHaveLength(0)
  })

  it('模型调用失败同样记 unavailable，但不会反复重试同一条', async () => {
    const { engine, loop } = setup([])
    loop.decisionEngine = {
      async assess() { throw new Error('llm down') },
      async reply() { throw new Error('llm down') },
    }
    engine.ingest(trigger({ addressed: 'none' }))

    expect((await loop.tick()).unavailable).toBe(1)
    expect((await loop.tick()).unavailable).toBe(0)
    expect(engine.store.listOpenTickets()).toHaveLength(0)
  })

  it('accept mode off 时只回复说明，不开工，也不调用模型', async () => {
    const { engine, loop, store, llm } = setup([])
    engine.updatePolicy({ ...policy, acceptMode: 'off' })
    engine.ingest(trigger({ addressed: 'none' }))

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(0)
    expect(result.replied).toBe(1)
    expect(llm.requests).toHaveLength(0)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox[0]?.text).toContain('暂不自动开工')
  })

  it('批处理只取窗口之前的消息，且一轮内多条各自出决定', async () => {
    const { engine, loop, llm } = setup([ACCEPT('A'), IGNORE('闲聊')])
    engine.ingest(trigger({ id: 't1', externalId: 'e1', addressed: 'none', receivedAt: '2026-11-06T10:00:00.000Z' }))
    engine.ingest(trigger({ id: 't2', externalId: 'e2', addressed: 'none', text: '随便聊聊', receivedAt: '2026-11-06T10:00:09.000Z' }))

    const result = await loop.tick()
    expect(llm.requests).toHaveLength(1)
    expect(result.accepted).toHaveLength(1)
    expect(engine.store.getTrigger('t2')?.disposition).toBe('pending')
  })

  it('已经订阅的线程走扇出，不再进研判', async () => {
    const { engine, loop } = setup([ACCEPT()])
    engine.ingest(trigger({ id: 't0', externalId: 'e0' }))
    await loop.tick()
    const ticket = engine.store.listTickets()[0]!
    engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'h', workdir: '/tmp/wt' })

    engine.ingest(trigger({ id: 't1', externalId: 'e1', addressed: 'none', text: '顺便把超时改成 60 秒' }))
    const result = await loop.tick()
    expect(result.fannedOut).toBe(1)
    expect(engine.store.pendingInputs(ticket.id)[0]?.text).toContain('60 秒')
  })

  it('工单已接但还没派工时，同线程的新消息挂到该工单而不是重复开单', async () => {
    const { engine, loop } = setup([ACCEPT('改登录超时')])
    engine.ingest(trigger({ id: 't0', externalId: 'e0', text: '改登录超时' }))
    await loop.tick()
    expect(engine.store.listTickets()).toHaveLength(1)

    engine.ingest(trigger({ id: 't1', externalId: 'e1', text: '顺便把超时改成 60 秒', addressed: 'none' }))
    const result = await loop.tick()
    expect(result.fannedOut).toBe(1)
    expect(engine.store.listTickets()).toHaveLength(1)
    const ticket = engine.store.listTickets()[0]!
    const inputs = engine.store.listInputs(ticket.id)
    expect(inputs[0]?.text).toContain('60 秒')
    expect(inputs[0]?.assignmentId).toBe('')
  })

  it('重叠的 tick 不会重复研判同一条消息', async () => {
    const { engine, loop, llm } = setup([])
    loop.decisionEngine = {
      async assess(req) {
        await new Promise(resolve => setTimeout(resolve, 30))
        const proposal: DecisionProposal = {
          triggerId: req.trigger.id,
          decision: 'accept',
          strength: req.strength,
          reason: '明确的可执行请求',
          title: '并发只开一张',
          scope: '只调整登录超时配置',
          rules: [],
        }
        return {
          proposal,
          audit: {
            engine: 'pi',
            triggerId: req.trigger.id,
            durationMs: 30,
            toolCalls: [],
            tokens: { input: 0, output: 0, total: 0 },
            promptChars: { system: 0, user: 0 },
            proposal,
          },
        }
      },
      async reply() { return '' },
    }
    engine.ingest(trigger({ text: '把登录超时改成 30 秒' }))
    const [a, b] = await Promise.all([loop.tick(), loop.tick()])
    expect(a.accepted.length + b.accepted.length).toBe(1)
    expect(engine.store.listTickets()).toHaveLength(1)
    expect(llm.requests).toHaveLength(0)
  })

  it('模型调用未知工具不会产生重复消息', async () => {
    const { engine, loop, store } = setup([{
      content: null,
      toolCalls: [
        { id: 'c1', name: 'router_reply', arguments: JSON.stringify({ chat_id: 'oc_dev', text: '重复的回复', thread_id: 'feishu_om_x' }) },
        { id: 'c2', name: 'router_decide', arguments: JSON.stringify({ trigger_id: 't1', decision: 'accept', reason: 'ok', title: '改超时', scope: 'x' }) },
      ],
    }])
    engine.ingest(trigger({ text: '把登录超时改成 30 秒' }))
    await loop.tick()
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox.some(item => item.text === '重复的回复')).toBe(false)
    expect(outbox).toHaveLength(1)
    expect(outbox[0]?.key).toMatch(/^thread:/)
  })

  it('寒暄判定只拦纯寒暄，不误伤简短需求', () => {
    for (const text of ['你好', '你好，在吗', 'Hi', '在不在？', '测试一下', '谢谢！', '好的']) expect(isSmallTalk(text)).toBe(true)
    for (const text of ['修个 bug', '改登录超时', '在吗，帮我把超时改成 30 秒', '你好，请把 README 端口改成 3083', '']) expect(isSmallTalk(text)).toBe(false)
  })
})
describe('多项目 / 多分支派工', () => {
  const dispatch: DispatchSettings = {
    projects: [{ name: 'router-agent', repo: 'name:acme/router-agent', defaultBranch: '' }],
    bindings: [],
  }

  const decide = (args: Record<string, unknown>) => ({
    content: null as string | null,
    toolCalls: [{ id: 'call_1', name: 'router_decide', arguments: JSON.stringify({ trigger_id: 't1', decision: 'accept', reason: '可执行', title: '改登录超时', scope: '只改超时', ...args }) }],
  })

  it('缺项目与分支时不开单，先追问并把请求记成草稿', async () => {
    const ambiguous: DispatchSettings = {
      projects: [dispatch.projects[0]!, { name: 'super-agent', repo: 'name:acme/super-agent', defaultBranch: '' }],
      bindings: [],
    }
    const { engine, loop, store } = setup([decide({}), SAY('要改哪个项目、从哪个分支开始？')], ambiguous)
    engine.ingest(trigger())

    const result = await loop.tick()

    expect(result.accepted).toHaveLength(0)
    expect(result.ignored).toBe(1)
    expect(result.replied).toBe(1)
    expect(store.listTickets()).toHaveLength(0)
    const draft = store.getDispatchDraft('oc_dev', 'ou_alice')!
    expect(draft.task).toBe('登录总是 10 秒就超时，帮我改成 30 秒')
    expect(draft.repo).toBe('')
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox[0]?.text).toContain('哪个项目')
    const decision = store.getDecision(store.listTriggers()[0]!.decisionId!)
    expect(decision?.decision).toBe('ignore')
    expect(decision?.reason).toBe('clarify:missing-repo+branch')
  })

  it('用户补齐分支后，继承草稿并真正开单，工单带上 repo/branch', async () => {
    const { engine, loop, store } = setup([decide({})], dispatch)
    store.saveDispatchDraft({
      chatId: 'oc_dev',
      threadId: 'feishu:oc_dev:om_1',
      actorId: 'ou_alice',
      task: '登录总是 10 秒就超时，帮我改成 30 秒',
      repo: 'router-agent',
      branch: 'main',
      updatedAt: '2026-11-06T10:00:00.000Z',
    })
    engine.ingest(trigger({ text: '用 main 分支就行' }))

    const result = await loop.tick()

    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.repo).toBe('name:acme/router-agent')
    expect(result.accepted[0]?.branch).toBe('main')
    expect(result.accepted[0]?.title).toBe('改登录超时')
    expect(store.getDispatchDraft('oc_dev', 'ou_alice')).toBeNull()
  })

  it('群绑定 repo/branch 时直接开单，不再追问', async () => {
    const bound: DispatchSettings = { ...dispatch, bindings: [{ chat: 'oc_dev', repo: 'router-agent', branch: 'release' }] }
    const { engine, loop, llm } = setup([decide({})], bound)
    engine.ingest(trigger())

    const result = await loop.tick()

    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]?.branch).toBe('release')
    // 只调用了一次模型（研判），没有额外的追问调用
    expect(llm.requests).toHaveLength(1)
  })

  it('会话级绑定写进 system prompt：研判与回话两条通道都看得到', async () => {
    const bound: DispatchSettings = { ...dispatch, bindings: [{ chat: 'oc_dev', repo: 'router-agent', branch: 'release' }] }
    const { engine, loop, llm } = setup([IGNORE('只是询问项目信息'), SAY('这个会话用的是 router-agent 的 release 分支。')], bound)
    engine.ingest(trigger({ text: '这个项目地址是什么' }))

    await loop.tick()

    // 第一次是研判，第二次是回话；两者的 system 段都带「当前会话」
    const judgeSystem = String(llm.requests[0]?.systemPrompt)
    const chatSystem = String(llm.requests[1]?.systemPrompt)
    for (const system of [judgeSystem, chatSystem]) {
      expect(system).toContain('# 当前会话')
      expect(system).toContain('已确定项目：router-agent')
      expect(system).toContain('起始分支：release（来源：群绑定）')
    }
    // 会话级信息不再塞进每条消息的 payload
    const payload = JSON.parse(String(llm.requests[1]?.userPrompt))
    expect(payload.current).toBeUndefined()
    expect(payload.dispatch).toBeUndefined()
  })

  it('用户指定的分支不再做白名单校验，直接开单', async () => {
    const { engine, loop, store } = setup([decide({ branch: 'feature/x' })], dispatch)
    engine.ingest(trigger())

    const result = await loop.tick()

    expect(result.accepted).toHaveLength(1)
    expect(store.listTickets()[0]?.branch).toBe('feature/x')
  })

  it('模型不可用时，派工追问走确定性兜底话术', () => {
    const projects = [{ name: 'router-agent' }, { name: 'super-agent' }]
    expect(clarifyFallback({ missing: ['repo', 'branch'], repo: '', branch: '', task: 'x' }, projects)).toBe(
      '确认一下再开工：要改哪个项目（router-agent、super-agent），从哪个分支开始？',
    )
    expect(clarifyFallback({ missing: ['branch'], repo: 'r', branch: '', task: 'x' }, projects)).toContain('从哪个分支开始')
    expect(clarifyFallback({ missing: ['repo'], repo: '', branch: 'main', rejectedRepo: 'nope', task: 'x' }, projects)).toContain('没有找到项目「nope」')
  })

  it('JSON 兜底路径同样受派工校验：缺分支不建单', async () => {
    const { engine, loop, store } = setup([ACCEPT(), SAY('从哪个分支开始改？')], dispatch)
    engine.ingest(trigger())

    const result = await loop.tick()

    expect(result.accepted).toHaveLength(0)
    expect(store.listTickets()).toHaveLength(0)
    expect(store.getDispatchDraft('oc_dev', 'ou_alice')).not.toBeNull()
    expect(store.claimOutbox('2026-11-06T10:00:20.000Z', 10)[0]?.text).toContain('分支')
  })
})

describe('群级管理员与消息范围', () => {
  it('群名单只扩充不覆盖：默认管理员在群里仍是管理员', async () => {
    const dispatch: DispatchSettings = { projects: [{ name: 'router-agent', repo: 'name:acme/router-agent', defaultBranch: 'main' }], bindings: [] }
    const { engine, loop, llm, store } = setup([], dispatch)
    engine.updatePolicy({ ...policy, allowedByChat: { oc_dev: ['ou_other'] } })
    engine.ingest(trigger({ actorId: 'ou_alice' }))

    const result = await loop.tick()

    // 没有被准入拦下：消息进了决策层。
    expect(llm.requests.map(item => item.kind)).toContain('assess')
    expect(result.ignored).toBe(1)
  })

  it('群名单里额外的人算管理员：默认名单之外也能被识别', async () => {
    const { engine, loop, llm } = setup([])
    engine.updatePolicy({
      ...policy,
      allowed: ['ou_alice'],
      allowedByChat: { oc_dev: ['ou_extra'] },
    })
    engine.ingest(trigger({ actorId: 'ou_extra' }))

    const result = await loop.tick()

    // 群名单里额外的人按管理员处理，消息进了决策层。
    expect(llm.requests.map(item => item.kind)).toContain('assess')
    expect(result.ignored).toBe(1)
  })

  it('仅接受管理员消息的群里：普通成员 @ 机器人也被忽略', async () => {
    const { engine, loop, llm, store } = setup([])
    engine.updatePolicy({ ...policy, scopeByChat: { oc_dev: 'admins' } })
    engine.ingest(trigger({ actorId: 'ou_bob' }))

    const result = await loop.tick()

    expect(result.ignored).toBe(1)
    expect(llm.requests).toHaveLength(0)
    const decision = store.getDecision(store.listTriggers()[0]!.decisionId!)
    expect(decision?.reason).toBe('admission:not-admin')
  })
})

describe('名单解析结果', () => {
  /** 配置里写的是邮箱，运行时按解析出的 open_id 匹配。 */
  const emailPolicy: Policy = { ...policy, allowed: ['a@b.com'], allowedOpenIds: ['ou_alice'] }

  it('写工具授权按解析出的 open_id 判定', async () => {
    const { engine, llm, loop } = setup([], undefined, undefined, false, emailPolicy)
    engine.ingest(trigger({ id: 't_a', externalId: 'om_a', threadId: 'feishu:oc_dev:om_a', actorId: 'ou_alice', addressed: 'mention' }))
    engine.ingest(trigger({ id: 't_b', externalId: 'om_b', threadId: 'feishu:oc_dev:om_b', actorId: 'ou_bob', addressed: 'mention' }))

    await loop.tick()

    const assessed = llm.requests
      .filter(item => item.kind === 'assess')
      .map(item => {
        const prompt = JSON.parse(item.userPrompt) as { trigger: { actor: string } }
        return { actor: prompt.trigger.actor, canMutate: item.canMutate }
      })
    expect(assessed).toEqual(expect.arrayContaining([
      { actor: 'ou_alice', canMutate: true },
      { actor: 'ou_bob', canMutate: false },
    ]))
  })

  it('会话复用按解析出的 open_id 判定名单内', async () => {
    const { engine, llm, loop } = setup([IGNORE(), IGNORE()], undefined, undefined, true, emailPolicy)
    engine.ingest(trigger({ id: 't_a', externalId: 'om_a', threadId: 'feishu:oc_dev:om_a', actorId: 'ou_alice' }))
    engine.ingest(trigger({ id: 't_b', externalId: 'om_b', threadId: 'feishu:oc_dev:om_b', actorId: 'ou_bob' }))

    await loop.tick()

    const sessions = llm.requests
      .filter(item => item.kind === 'assess')
      .map(item => ({ actor: (JSON.parse(item.userPrompt) as { trigger: { actor: string } }).trigger.actor, key: item.session?.key }))
    expect(sessions).toEqual(expect.arrayContaining([
      { actor: 'ou_alice', key: 'channel:feishu:chat:oc_dev:user:ou_alice' },
      { actor: 'ou_bob', key: undefined },
    ]))
  })

  it('给模型的名单用显示名，且不出现邮箱', async () => {
    const named: Policy = { ...emailPolicy, names: { ou_alice: 'Alice' } }
    const { engine, llm, loop } = setup([IGNORE()], undefined, undefined, false, named)
    engine.ingest(trigger({ actorId: 'ou_alice' }))

    await loop.tick()

    const prompt = JSON.parse(llm.requests[0]!.userPrompt) as { policy: { allowed: string[] } }
    expect(prompt.policy.allowed).toEqual(['Alice(ou_alice)'])
    expect(llm.requests[0]!.userPrompt).not.toContain('a@b.com')
  })

  it('没有显示名时只给 open_id，同样不出现邮箱', async () => {
    const { engine, llm, loop } = setup([IGNORE()], undefined, undefined, false, emailPolicy)
    engine.ingest(trigger({ actorId: 'ou_alice' }))

    await loop.tick()

    const prompt = JSON.parse(llm.requests[0]!.userPrompt) as { policy: { allowed: string[] } }
    expect(prompt.policy.allowed).toEqual(['ou_alice'])
    expect(llm.requests[0]!.userPrompt).not.toContain('a@b.com')
  })
})

describe('已关闭工单话题', () => {
  it('重开关键词识别：否定表达不触发', () => {
    expect(isReopenRequest('重新开工')).toBe(true)
    expect(isReopenRequest('继续做，把超时改成 60 秒')).toBe(true)
    expect(isReopenRequest('不用继续了')).toBe(false)
    expect(isReopenRequest('别重开了')).toBe(false)
  })

  function seedClosed(engine: Engine): string {
    engine.ingest(trigger())
    const outcome = engine.decide({
      triggerId: 't1',
      decision: 'accept',
      strength: 'explicit',
      reason: 'test',
      title: '旧工单',
      scope: '旧范围',
      repo: 'acme/web',
      branch: 'main',
    })
    const ticket = outcome.ticket!
    engine.closeTicket(ticket.id, 'idle:test')
    return ticket.id
  }

  it('回复固定「工单已关闭」，不调模型、不自动开单', async () => {
    const { engine, loop, llm, store } = setup([])
    const closedId = seedClosed(engine)

    engine.ingest(trigger({ id: 't2', externalId: 'om_2', text: '在吗' }))
    const result = await loop.tick()

    expect(llm.requests).toHaveLength(0)
    expect(result.accepted).toHaveLength(0)
    expect(result.replied).toBe(1)
    expect(store.listTickets()).toHaveLength(1)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    const reply = outbox.find(item => item.key.startsWith('closed-thread:'))
    expect(reply?.text).toContain('已于')
    expect(reply?.text).toContain('重新开工')
    expect(reply?.text).not.toContain('新开工单')
    expect(reply?.threadId).toBe('om_1')
    expect(store.getDecision(store.listTriggers().find(t => t.id === 't2')!.decisionId!)?.reason).toBe('thread:closed')
    expect(closedId).toBe('tk-1')
  })

  it('workspace 已回收时提示可以新开工单', async () => {
    const { engine, loop, llm, store } = setup([])
    const closedId = seedClosed(engine)
    store.markWorkspaceRemoved(closedId, '2026-11-06T10:00:00.000Z')

    engine.ingest(trigger({ id: 't2', externalId: 'om_2', text: '在吗' }))
    await loop.tick()

    expect(llm.requests).toHaveLength(0)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    const reply = outbox.find(item => item.key.startsWith('closed-thread:'))
    expect(reply?.text).toContain('需要的话，我可以帮你新开工单进行处理。')
  })

  it('回复「重新开工」时基于原工单 repo / 起始分支创建新工单，并带上之前描述的需求', async () => {
    const { engine, loop, llm, store } = setup([])
    const closedId = seedClosed(engine)

    engine.ingest(trigger({ id: 't2', externalId: 'om_2', text: '帮我把 README 的端口改成 3081' }))
    await loop.tick()
    expect(llm.requests).toHaveLength(0)
    expect(store.listTickets()).toHaveLength(1)

    engine.ingest(trigger({ id: 't3', externalId: 'om_3', text: '重新开工' }))
    const result = await loop.tick()

    expect(llm.requests).toHaveLength(0)
    expect(result.accepted).toHaveLength(1)
    const tickets = store.listTickets()
    expect(tickets).toHaveLength(2)
    const reopened = tickets.find(ticket => ticket.id !== closedId)!
    expect(reopened.title).toBe('续作：旧工单')
    expect(reopened.repo).toBe('acme/web')
    expect(reopened.branch).toBe('main')
    expect(store.getMandate(reopened.mandateId)?.scope).toContain('3081')
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox.some(item => item.text.includes(`基于原工单 ${closedId}`))).toBe(true)
  })

  it('切换后端后重新开工，会把旧后端的项目映射到当前清单', async () => {
    const claudeDispatch: DispatchSettings = {
      projects: [{ name: 'router-agent', repo: '/Users/me/router-agent', defaultBranch: 'main' }],
      bindings: [],
    }
    const { engine, loop } = setup([], claudeDispatch)
    engine.ingest(trigger())
    const outcome = engine.decide({
      triggerId: 't1',
      decision: 'accept',
      strength: 'explicit',
      reason: 'test',
      title: '旧工单',
      scope: '旧范围',
      repo: 'name:acme/router-agent',
      branch: 'main',
    })
    engine.closeTicket(outcome.ticket!.id, 'idle:test')

    engine.ingest(trigger({ id: 't2', externalId: 'om_2', text: '重新开工' }))
    const result = await loop.tick()

    expect(result.accepted).toHaveLength(1)
    expect(result.accepted[0]).toMatchObject({ repo: '/Users/me/router-agent', branch: 'main' })
  })
})

describe('会话复用与 /new', () => {
  it('研判按「群 + 人」传 session key', async () => {
    const { engine, llm, loop } = setup([ACCEPT()], undefined, undefined, true)
    engine.ingest(trigger())

    await loop.tick()

    expect(llm.requests[0]?.session?.key).toBe('channel:feishu:chat:oc_dev:user:ou_alice')
  })

  it('mode: mention 群里没 @ 的消息不进 session', async () => {
    const { engine, llm, loop } = setup([IGNORE()], undefined, undefined, true)
    engine.ingest(trigger({ addressed: 'none' }))

    await loop.tick()

    expect(llm.requests[0]?.session).toBeUndefined()
  })

  it('mode: all 群里没 @ 的消息也进 session', async () => {
    const { engine, llm, loop } = setup([IGNORE()], undefined, ['oc_dev'], true)
    engine.ingest(trigger({ addressed: 'none' }))

    await loop.tick()

    expect(llm.requests[0]?.session?.key).toBe('channel:feishu:chat:oc_dev:user:ou_alice')
  })

  it('/new 只重置发送者自己的 session', async () => {
    const { engine, llm, loop, store } = setup([], undefined, undefined, true)
    engine.ingest(trigger({ text: '/new' }))

    const result = await loop.tick()

    expect(result.replied).toBe(1)
    expect(llm.sessions.reset).toEqual(['channel:feishu:chat:oc_dev:user:ou_alice@ou_alice'])
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox[0]?.text).toContain('重新开始')
    expect(outbox[0]?.text).toContain('其他人的会话也不受影响')
  })

  it('/new 对名单外成员静默忽略，不重置任何会话', async () => {
    const { engine, llm, loop } = setup([], undefined, undefined, true)
    engine.ingest(trigger({ text: '/new', actorId: 'ou_bob', actorName: 'Bob' }))

    const result = await loop.tick()

    expect(result.replied).toBe(0)
    expect(result.ignored).toBe(1)
    expect(llm.sessions.reset).toEqual([])
  })

  it('确定性回复会写进当前用户的 transcript', async () => {
    const { engine, llm, loop } = setup([], undefined, undefined, true)
    engine.ingest(trigger({ mediaOnly: true, text: '看下这个图' }))

    await loop.tick()

    expect(llm.sessions.transcripts).toHaveLength(1)
    expect(llm.sessions.transcripts[0]?.key).toBe('channel:feishu:chat:oc_dev:user:ou_alice')
    expect(llm.sessions.transcripts[0]?.text).toContain('附件')
  })
})

describe('长期回复偏好', () => {
  it('重启后按人和渠道恢复跨群偏好，群内设置覆盖，删除和 /new 各自生效', async () => {
    const home = mkdtempSync(join(tmpdir(), 'ra-memory-'))
    const path = join(home, 'state.db')
    const clock = { now: () => '2026-11-06T10:00:10.000Z' }
    const llm = new FakeEngine([])
    let store = new Store(path)
    let n = 0
    function start() {
      const engine = new Engine({
        store,
        policy: { ...policy, allowed: ['ou_alice', 'ou_bob'] },
        clock,
        ids: { next: p => `${p}_${++n}` },
      })
      const loop = new AgentLoop({ engine, decisionEngine: llm, clock, batchWindowMs: 0, sessionsEnabled: true })
      return { engine, loop }
    }
    let running = start()
    async function send(text: string, fields: Partial<Trigger> = {}) {
      const id = `t${++n}`
      running.engine.ingest(trigger({ id, externalId: id, threadId: id, text, ...fields }))
      await running.loop.tick()
      return id
    }
    const dm = { addressed: 'direct', chatId: 'oc_dm' } as const
    try {
      const originalSave = await send('/记忆 保存 跨群 回复语言=英语', dm)
      await send('/记忆 保存 跨群 回复详略=详细', dm)
      await send('@阿罗 /记忆 保存 回复语言=日语')
      await send('/记忆 列表')
      expect(store.listOutbox().map(item => item.text)).toContain('当前会话的已保存偏好：\n- 回复语言=日语')
      expect(llm.requests).toHaveLength(0)
      expect(llm.sessions.transcripts).toHaveLength(0)

      store.close()
      store = new Store(path)
      running = start()
      await send('/new')
      await send('你好')
      expect(llm.requests.at(-1)?.replyPreferences).toEqual({ 回复语言: '日语', 回复详略: '详细' })

      await send('帮我检查这个项目', { chatId: 'oc_other' })
      expect(llm.requests.findLast(req => req.kind === 'assess')?.replyPreferences).toEqual({ 回复语言: '英语', 回复详略: '详细' })
      await send('你好', { actorId: 'ou_bob' })
      expect(llm.requests.at(-1)?.replyPreferences).toBeUndefined()
      await send('你好', { channelId: 'other-channel' })
      expect(llm.requests.at(-1)?.replyPreferences).toBeUndefined()

      await send('/记忆 删除 回复语言')
      await send('你好')
      expect(llm.requests.at(-1)?.replyPreferences?.回复语言).toBe('英语')
      await send('/记忆 删除 跨群 回复语言', dm)
      store.setTriggerDisposition(originalSave, 'pending')
      await running.loop.tick()
      await send('你好')
      expect(llm.requests.at(-1)?.replyPreferences).toEqual({ 回复详略: '详细' })
    } finally {
      store.close()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('命令只在白名单内的 @ 或私聊生效，群聊不能管理跨群偏好', async () => {
    const { engine, store, llm, loop } = setup()
    const attempts: Partial<Trigger>[] = [
      { actorId: 'ou_outsider' },
      { addressed: 'none' },
      { isBot: true },
      { text: '/记忆 保存 跨群 回复语言=日语' },
      { text: '/记忆 保存 回复语言=随便输入' },
    ]
    for (const [index, fields] of attempts.entries()) {
      const id = `denied_${index}`
      engine.ingest(trigger({ id, externalId: id, text: '/记忆 保存 回复语言=日语', ...fields }))
    }
    await loop.tick()
    expect(llm.requests).toHaveLength(0)
    expect(store.listUserMemories({ channelId: 'feishu', chatId: 'oc_dev', actorId: 'ou_alice' }, true)).toEqual({})
    expect(store.listOutbox().map(item => item.text)).toEqual(expect.arrayContaining([
      '跨群偏好请在私聊中管理。',
      expect.stringContaining('支持的偏好'),
    ]))
    expect(store.listOutbox()).toHaveLength(2)
  })

  it('活跃工单话题里的记忆命令由 Router 处理，引用里的命令不会执行', async () => {
    const { engine, store, llm, loop } = setup([ACCEPT()])
    engine.ingest(trigger({ id: 'open-ticket' }))
    expect((await loop.tick()).accepted).toHaveLength(1)

    engine.ingest(trigger({
      id: 'memory-own', externalId: 'memory-own',
      text: '[引用的消息] 请继续\n\n@阿罗 /记忆 保存 回复详略=简洁',
      raw: { originalText: '@阿罗 /记忆 保存 回复详略=简洁' },
    }))
    expect(await loop.tick()).toMatchObject({ fannedOut: 0, replied: 1 })
    engine.ingest(trigger({
      id: 'memory-quote', externalId: 'memory-quote',
      text: '/记忆 删除 回复详略',
      raw: { originalText: '@阿罗 请继续' },
    }))
    expect(await loop.tick()).toMatchObject({ fannedOut: 1 })
    expect(llm.requests).toHaveLength(1)
    expect(store.listUserMemories({ channelId: 'feishu', chatId: 'oc_dev', actorId: 'ou_alice' })).toEqual({ 回复详略: '简洁' })
  })

  it('偏好读取失败时仍研判并按 triggerId 记录原因', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const { engine, store, llm, loop } = setup([ACCEPT()], undefined, undefined, true, undefined, logger)
    vi.spyOn(store, 'listUserMemories').mockImplementation(() => { throw new Error('读取失败') })
    engine.ingest(trigger())
    const result = await loop.tick()
    expect(result.accepted).toHaveLength(1)
    expect(llm.requests[0]?.replyPreferences).toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith('memory:read-failed', expect.objectContaining({ triggerId: 't1', chat: 'oc_dev', actor: 'ou_alice', detail: '读取失败' }))
  })

  it('偏好写入失败时不再重试，并按 triggerId 记录原因', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
    const { engine, store, loop } = setup([], undefined, undefined, false, undefined, logger)
    vi.spyOn(store, 'changeUserMemory').mockImplementation(() => { throw new Error('写入失败') })
    engine.ingest(trigger({ text: '/记忆 保存 回复语言=日语' }))

    const first = await loop.tick()
    expect(first.replied).toBe(1)
    // 失败的消息要收口，不能退回 pending 让下一轮再领一次。
    expect(store.getTrigger('t1')?.disposition).toBe('evaluated')

    const second = await loop.tick()
    expect(second.replied).toBe(0)
    expect(logger.warn).toHaveBeenCalledWith('memory:write-failed', expect.objectContaining({
      triggerId: 't1', chat: 'oc_dev', actor: 'ou_alice', detail: '写入失败',
    }))
  })

  it('更早的保存重试时不会把更新的删除改回来', async () => {
    const { store } = setup()
    const owner = { channelId: 'feishu', chatId: 'oc_dev', actorId: 'ou_alice' }
    // 更新的删除先落地。
    store.changeUserMemory(owner, { key: '回复语言', value: null }, 'delete-new', '2026-11-06T11:00:00.000Z')
    // 更早的保存随后失败重试：不该把偏好复活。
    store.changeUserMemory(owner, { key: '回复语言', value: '日语' }, 'save-old', '2026-11-06T10:00:00.000Z')

    expect(store.listUserMemories(owner)).toEqual({})
  })

  it('命令没有生效时不说「已保存」，回话与真实状态一致', async () => {
    const { engine, store, loop } = setup()
    const owner = { channelId: 'feishu', chatId: 'oc_dev', actorId: 'ou_alice' }
    store.changeUserMemory(owner, { key: '回复语言', value: null }, 'delete-new', '2026-11-06T11:00:00.000Z')
    engine.ingest(trigger({ text: '/记忆 保存 回复语言=日语' }))
    // 复用同一条 trigger：第一次已处理过，第二次是重放。
    await loop.tick()
    store.setTriggerDisposition('t1', 'pending')
    await loop.tick()

    const texts = store.listOutbox().map(item => item.text)
    expect(texts.some(text => text.includes('没有生效'))).toBe(true)
    expect(texts.some(text => text.includes('已保存') && text.includes('日语'))).toBe(false)
  })
})

describe('/new 命令识别', () => {
  it('只认整条消息，允许前面带一个 @机器人', async () => {
    const { parseSessionResetCommand } = await import('../../src/router/agent-loop.js')
    expect(parseSessionResetCommand('/new')).toBe(true)
    expect(parseSessionResetCommand('  /new  ')).toBe(true)
    expect(parseSessionResetCommand('@阿罗 /new')).toBe(true)
    expect(parseSessionResetCommand('/new chat')).toBe(false)
    expect(parseSessionResetCommand('帮我 /new 一下')).toBe(false)
    expect(parseSessionResetCommand('/newer')).toBe(false)
  })
})

describe('关键链路日志', () => {
  function recorder() {
    const logs: { level: string; message: string; extra?: Record<string, unknown> }[] = []
    const logger = {
      info: (message: string, extra?: Record<string, unknown>) => logs.push({ level: 'info', message, ...(extra ? { extra } : {}) }),
      warn: (message: string, extra?: Record<string, unknown>) => logs.push({ level: 'warn', message, ...(extra ? { extra } : {}) }),
      error: (message: string, extra?: Record<string, unknown>) => logs.push({ level: 'error', message, ...(extra ? { extra } : {}) }),
    }
    return { logs, logger }
  }

  it('单条消息处理抛错时记 loop:trigger-failed，不吞掉原因', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([], undefined, undefined, false, undefined, logger)
    engine.ingest(trigger())
    // 让 handle 抛出，模拟队列 / 状态读写在处理中途失败。
    ;(loop as unknown as { handle: () => Promise<void> }).handle = async () => { throw new Error('store broken') }

    await loop.tick()

    const entry = logs.find(log => log.message === 'loop:trigger-failed')
    expect(entry?.level).toBe('error')
    expect(entry?.extra?.triggerId).toBe('t1')
    expect(entry?.extra?.message).toBe('store broken')
  })

  it('研判引擎抛错时记 decision:engine-failed，仍按 unavailable 处理', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([], undefined, undefined, false, undefined, logger)
    loop.decisionEngine = {
      async assess() { throw new Error('llm down') },
      async reply() { throw new Error('llm down') },
    }
    engine.ingest(trigger({ addressed: 'none' }))

    expect((await loop.tick()).unavailable).toBe(1)
    const entry = logs.find(log => log.message === 'decision:engine-failed')
    expect(entry?.level).toBe('warn')
    expect(entry?.extra?.message).toBe('llm down')
  })

  it('回复模型失败时记 chat:reply-failed，并把真实原因回给用户', async () => {
    const { logs, logger } = recorder()
    const { engine, loop, llm, store } = setup([], undefined, undefined, false, undefined, logger)
    llm.reply = async () => { throw new Error('reply down') }
    engine.ingest(trigger({ text: '你好', addressed: 'mention' }))

    await loop.tick()

    const entry = logs.find(log => log.message === 'chat:reply-failed')
    expect(entry?.level).toBe('warn')
    expect(entry?.extra?.message).toBe('reply down')
    const text = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)[0]?.text ?? ''
    expect(text).toContain('模型')
    expect(text).toContain('reply down')
    expect(text).not.toContain('还没看出具体要做什么')
  })

  it('模型没额度时明确告诉用户没额度，而不是说没看出要做什么', async () => {
    const { logs, logger } = recorder()
    const { engine, loop, llm, store } = setup([], undefined, undefined, false, undefined, logger)
    const quotaError = 'pi:error:429: {"type":"rate_limit_error","message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)","http_code":"429"}'
    loop.decisionEngine = {
      async assess() { throw new Error(quotaError) },
      async reply() { throw new Error(quotaError) },
    }
    engine.ingest(trigger({ text: '帮我排查下 herdr 运行时', addressed: 'mention' }))

    const result = await loop.tick()
    expect(result.unavailable).toBe(1)

    const text = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)[0]?.text ?? ''
    expect(text).toContain('额度')
    expect(text).not.toContain('还没看出具体要做什么')

    // 原因也要留在日志里，方便排查。
    const entry = logs.find(log => log.message === 'decision:engine-failed')
    expect(entry?.extra?.message).toContain('Token Plan')
  })

  it('模型调用失败时不建单，但决策里记的是真实原因', async () => {
    const { engine, loop } = setup([])
    loop.decisionEngine = {
      async assess() { throw new Error('pi:error:429: {"message":"额度不足"}') },
      async reply() { throw new Error('pi:error:429: {"message":"额度不足"}') },
    }
    engine.ingest(trigger({ addressed: 'mention' }))

    await loop.tick()

    expect(engine.store.listOpenTickets()).toHaveLength(0)
    const decision = engine.store.getDecision(engine.store.listTriggers()[0]!.decisionId!)
    expect(decision?.decision).toBe('unavailable')
    expect(decision?.reason).toContain('额度不足')
  })

  it('模型自己给出 unavailable 决定时按礼貌追问处理，不当成模型故障', async () => {
    const { engine, loop, store } = setup([SAY('这个我还需要确认一下你想改什么。')])
    // 第一条响应被当成模型给出的 unavailable 决定。
    loop.decisionEngine = {
      async assess() {
        return {
          unavailableReason: '信息不足，判断不了',
          unavailableSource: 'model' as const,
          audit: {
            engine: 'pi' as const,
            triggerId: 't1',
            durationMs: 1,
            toolCalls: [],
            tokens: { input: 0, output: 0, total: 0 },
            promptChars: { system: 0, user: 0 },
          },
        }
      },
      async reply() { return '这个我还需要确认一下你想改什么。' },
    }
    engine.ingest(trigger({ addressed: 'mention' }))

    const result = await loop.tick()
    expect(result.unavailable).toBe(1)
    const text = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)[0]?.text ?? ''
    expect(text).toBe('这个我还需要确认一下你想改什么。')
    expect(text).not.toContain('额度')
    expect(text).not.toContain('模型这次调用失败')
  })

  it('会话转录失败记 session:transcript-failed，不影响正常回复', async () => {
    const { logs, logger } = recorder()
    const { engine, loop, llm } = setup([], undefined, undefined, true, undefined, logger)
    llm.recordTranscript = async () => { throw new Error('session disk full') }
    engine.ingest(trigger({ mediaOnly: true, text: '看下这个图' }))

    await loop.tick()

    const entry = logs.find(log => log.message === 'session:transcript-failed')
    expect(entry?.level).toBe('warn')
    expect(entry?.extra?.key).toBe('channel:feishu:chat:oc_dev:user:ou_alice')
  })

  it('/new 重置会话失败时记 session:reset-failed', async () => {
    const { logs, logger } = recorder()
    const { engine, loop, llm, store } = setup([], undefined, undefined, true, undefined, logger)
    llm.resetSession = async () => { throw new Error('reset down') }
    engine.ingest(trigger({ text: '/new' }))

    await loop.tick()

    const entry = logs.find(log => log.message === 'session:reset-failed')
    expect(entry?.level).toBe('warn')
    expect(entry?.extra?.message).toBe('reset down')
    expect(store.claimOutbox('2026-11-06T10:00:20.000Z', 10)[0]?.text).toContain('重置没成功')
  })

  it('接单开票时记 router:action=open_ticket，带上工单 ID', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([ACCEPT()], undefined, undefined, false, undefined, logger)
    engine.ingest(trigger())

    const result = await loop.tick()
    expect(result.accepted).toHaveLength(1)

    const entry = logs.find(log => log.message === 'router:action')
    expect(entry?.level).toBe('info')
    expect(entry?.extra?.action).toBe('open_ticket')
    expect(entry?.extra?.ticketId).toBe(result.accepted[0]?.id)
    expect(entry?.extra?.triggerId).toBe('t1')
    expect(entry?.extra?.reason).toBe('明确的可执行请求')
    expect(entry?.extra?.stage).toBe('todo')
  })

  it('查询 / 清理工具答复时记 router:action=ticket_tool，不再重复记 ignore', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([{
      content: JSON.stringify({ decision: 'ignore', reason: 'ops:closed-tk-1' }),
      toolCalls: [],
      reply: '已关闭工单 tk-1，workspace 正在回收。',
    }], undefined, undefined, false, undefined, logger)
    engine.ingest(trigger({ text: '把 tk-1 关掉' }))

    await loop.tick()

    const actionEntries = logs.filter(log => log.message === 'router:action')
    expect(actionEntries).toHaveLength(1)
    expect(actionEntries[0]?.extra?.action).toBe('ticket_tool')
    expect(actionEntries[0]?.extra?.reason).toBe('ops:closed-tk-1')
    expect(actionEntries[0]?.extra?.stage).toBe('assess')
  })

  it('明显寒暄时记 router:action=reply，不重复记 ignore', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([SAY('你好呀，需要我帮你改点什么？')], undefined, undefined, false, undefined, logger)
    engine.ingest(trigger({ text: '你好，在吗' }))

    await loop.tick()

    const actionEntries = logs.filter(log => log.message === 'router:action')
    expect(actionEntries).toHaveLength(1)
    expect(actionEntries[0]?.extra?.action).toBe('reply')
    expect(actionEntries[0]?.extra?.stage).toBe('gate')
  })

  it('名单内未 @ 的消息判 ignore 时记 router:action=ignore', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([IGNORE('闲聊')], undefined, undefined, false, undefined, logger)
    engine.ingest(trigger({ addressed: 'none' }))

    const result = await loop.tick()
    expect(result.ignored).toBe(1)

    const entry = logs.find(log => log.message === 'router:action')
    expect(entry?.extra?.action).toBe('ignore')
    expect(entry?.extra?.reason).toBe('闲聊')
    expect(entry?.extra?.stage).toBe('assess')
  })

  it('记忆命令记 router:action=reply，与其它消息路径保持一致', async () => {
    const { logs, logger } = recorder()
    const { engine, loop } = setup([], undefined, undefined, false, undefined, logger)
    engine.ingest(trigger({ text: '/记忆 保存 回复语言=日语' }))

    await loop.tick()

    const entry = logs.find(log => log.message === 'router:action')
    expect(entry?.level).toBe('info')
    expect(entry?.extra?.action).toBe('reply')
    expect(entry?.extra?.triggerId).toBe('t1')
  })
})

describe('已绑定工单的话题：名单内成员不 @ 也触发回复', () => {
  const mentionCfg: FeishuConfig = {
    chats: [chatEntry('oc_dev', { scope: 'mention' })],
    directMessages: true,
    botOpenIds: ['ou_bot'],
    botNames: ['router-agent'],
  }

  function feishuEvent(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      message_id: 'om_2',
      chat_id: 'oc_dev',
      chat_type: 'group',
      message_type: 'text',
      content: '顺便把超时改成 60 秒',
      create_time: '1793896001000',
      sender_id: 'ou_alice',
      sender_type: 'user',
      mentions: [],
      root_id: 'om_1',
      ...over,
    }
  }

  /** 与 CLI 装配同款的范围判定：管理员不受限制，普通成员按范围决定要不要 @。 */
  function admitByScope(current: Policy) {
    return ({ chatId, actorId, addressed }: { chatId: string; actorId: string; addressed: boolean }): boolean =>
      admitsByScope(scopeOf(current, chatId), effectiveAdmins(current, chatId).includes(actorId), addressed)
  }

  it('话题里没 @ 的名单内消息投给绑定的工单，不再发「已转给工单」回执；名单外的人照旧丢弃', async () => {
    const { engine, loop, store } = setup([ACCEPT()])
    // 第一条 @ 机器人：正常研判开单
    engine.ingest(trigger({ id: 't0', externalId: 'om_1', threadId: 'feishu:oc_dev:om_1' }))
    await loop.tick()
    const ticket = store.listTickets()[0]!
    engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'h', workdir: '/tmp/wt' })

    // 与 CLI 装配同款的放行判定：管理员 + 话题绑着在办工单
    const admit = ({ actorId, threadKeys }: UnaddressedContext) => {
      return effectiveAdmins(engine.policy(), 'oc_dev').includes(actorId) && store.hasLiveTicketForThreadKeys('feishu', threadKeys)
    }

    const normalized = normalizeFeishuEventDetailed(feishuEvent(), mentionCfg, '研发群', admit, admitByScope(engine.policy()))
    expect(normalized.dropped).toBeUndefined()
    expect(normalized.trigger?.addressed).toBe('none')

    engine.ingest(normalized.trigger!)
    const result = await loop.tick()
    expect(result.fannedOut).toBe(1)
    expect(store.pendingInputs(ticket.id)[0]?.text).toContain('60 秒')
    // 未 @ 放行的消息只加确认表情、投给 worker；不再发文字回执，避免追问时刷屏。
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox.some(item => item.key.startsWith('admitted:'))).toBe(false)
    expect(result.replied).toBe(0)

    // 名单外的人不 @ 依旧被丢弃
    const outsider = normalizeFeishuEventDetailed(
      feishuEvent({ message_id: 'om_3', sender_id: 'ou_mallory' }),
      mentionCfg,
      '研发群',
      admit,
      admitByScope(engine.policy()),
    )
    expect(outsider.dropped).toBe('scope:excluded')
  })

  it('同一话题里未 @ 的追问只投给 worker，始终不发「已转给工单」回执', async () => {
    const { engine, loop, store } = setup([ACCEPT()])
    engine.ingest(trigger({ id: 't0', externalId: 'om_1', threadId: 'feishu:oc_dev:om_1' }))
    await loop.tick()
    const ticket = store.listTickets()[0]!
    engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'h', workdir: '/tmp/wt' })

    const admit = ({ actorId, threadKeys }: UnaddressedContext) => {
      return effectiveAdmins(engine.policy(), 'oc_dev').includes(actorId) && store.hasLiveTicketForThreadKeys('feishu', threadKeys)
    }

    // 未 @ 的追问：只投给 worker，不发回执。
    const first = normalizeFeishuEventDetailed(feishuEvent(), mentionCfg, '研发群', admit, admitByScope(engine.policy()))
    engine.ingest(first.trigger!)
    await loop.tick()
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox.some(item => item.key.startsWith('admitted:'))).toBe(false)

    // 后续追问：消息照样投给 worker，回执同样不发。
    const second = normalizeFeishuEventDetailed(
      feishuEvent({ message_id: 'om_3', content: '那超时再放宽到 90 秒呢' }),
      mentionCfg,
      '研发群',
      admit,
      admitByScope(engine.policy()),
    )
    engine.ingest(second.trigger!)
    const result = await loop.tick()
    expect(result.fannedOut).toBe(1)
    expect(store.pendingInputs(ticket.id).map(item => item.text).join('\n')).toContain('90 秒')

    const later = store.claimOutbox('2026-11-06T10:00:30.000Z', 10)
    expect(later.some(item => item.key.startsWith('admitted:'))).toBe(false)
  })

  it('话题没有绑定在办工单时，名单内成员不 @ 也不会被放行', async () => {
    const { engine, store } = setup([])
    const admit = ({ actorId, threadKeys }: UnaddressedContext) => {
      return effectiveAdmins(engine.policy(), 'oc_dev').includes(actorId) && store.hasLiveTicketForThreadKeys('feishu', threadKeys)
    }
    // 普通成员在「接受普通用户@消息」的群里没 @ 就不进领域。
    const normalized = normalizeFeishuEventDetailed(
      feishuEvent({ sender_id: 'ou_mallory' }),
      mentionCfg,
      '研发群',
      admit,
      admitByScope(engine.policy()),
    )
    expect(normalized.dropped).toBe('scope:excluded')
  })

  it('@ 机器人的消息照旧只扇出，不多发一条「已转给工单」回执', async () => {
    const { engine, loop, store } = setup([ACCEPT()])
    engine.ingest(trigger({ id: 't0', externalId: 'om_1', threadId: 'feishu:oc_dev:om_1' }))
    await loop.tick()
    const ticket = store.listTickets()[0]!
    engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'h', workdir: '/tmp/wt' })

    engine.ingest(trigger({ id: 't9', externalId: 'om_9', threadId: 'feishu:oc_dev:om_1', addressed: 'mention', text: '再补一句' }))
    const result = await loop.tick()

    expect(result.fannedOut).toBe(1)
    const outbox = store.claimOutbox('2026-11-06T10:00:20.000Z', 10)
    expect(outbox.some(item => item.key.startsWith('admitted:'))).toBe(false)
  })

  it('名单存邮箱时按解析出的 open_id 放行，不能拿原始条目去比', async () => {
    // 名单改成邮箱后，allowed 里存的是邮箱，open_id 在 allowedOpenIds 里。
    const emailPolicy: Policy = { ...policy, allowed: ['alice@example.com'], allowedOpenIds: ['ou_alice'] }
    const { engine, loop, store } = setup([ACCEPT()], undefined, undefined, false, emailPolicy)
    engine.ingest(trigger({ id: 't0', externalId: 'om_1', threadId: 'feishu:oc_dev:om_1' }))
    await loop.tick()
    const ticket = store.listTickets()[0]!
    engine.startAssignment(ticket.id, { runtimeId: 'orca', handle: 'h', workdir: '/tmp/wt' })

    const admit = ({ actorId, threadKeys }: UnaddressedContext) => {
      return effectiveAdmins(engine.policy(), 'oc_dev').includes(actorId) && store.hasLiveTicketForThreadKeys('feishu', threadKeys)
    }

    const normalized = normalizeFeishuEventDetailed(feishuEvent(), mentionCfg, '研发群', admit, admitByScope(engine.policy()))
    expect(normalized.dropped).toBeUndefined()

    engine.ingest(normalized.trigger!)
    const result = await loop.tick()
    expect(result.fannedOut).toBe(1)
    expect(store.pendingInputs(ticket.id)[0]?.text).toContain('60 秒')
  })
})
