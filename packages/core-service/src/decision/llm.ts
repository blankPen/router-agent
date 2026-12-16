import type { DecisionOutcome } from '@router-agent/core/protocol.js'
import { errorMessage } from '@router-agent/infra/logger.js'
import type { LlmConfig } from '../config.js'
import type { DecisionContext, DecisionProvider } from './port.js'

/**
 * 模型研判器：服务直连一个 OpenAI 兼容的对话接口。
 *
 * 只用一次 HTTP 请求换一句结论 —— 没有 agent 循环、没有工具调用、没有多轮会话。
 * 拿不准的时候宁可回「不可用」，由服务按真实原因回话。
 */

const SYSTEM_PROMPT = [
  '你是工单编排助手，判断这条群消息要不要变成一张工单。',
  '只回答 JSON，不要任何解释文字：',
  '{"kind":"accept|reply|ignore","reason":"一句话依据","title":"工单标题","scope":"授权范围","project":"项目名","baseBranch":"起始分支","reply":"给用户的一句话"}',
  '规则：',
  '- kind=accept 表示要动手改东西；必须给出 title 与 scope。',
  '- kind=reply 表示直接回答用户；把答案写进 reply。',
  '- kind=ignore 表示闲聊或无需跟进。',
  '- 只有明确要求动手时才 accept；不确定时选 ignore 或 reply。',
].join('\n')

function parseVerdict(text: string): DecisionOutcome | null {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const body = (fenced ? fenced[1]! : text).trim()
  const start = body.indexOf('{')
  const end = body.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let doc: Record<string, unknown>
  try {
    doc = JSON.parse(body.slice(start, end + 1)) as Record<string, unknown>
  } catch {
    return null
  }
  const kind = doc.kind
  if (kind !== 'accept' && kind !== 'reply' && kind !== 'ignore') return null
  const reason = typeof doc.reason === 'string' && doc.reason.trim() ? doc.reason.trim() : 'decision:model'
  if (kind === 'accept') {
    const title = typeof doc.title === 'string' && doc.title.trim() ? doc.title.trim() : '未命名工单'
    return {
      kind,
      reason,
      title,
      scope: typeof doc.scope === 'string' && doc.scope.trim() ? doc.scope.trim() : `完成：${title}`,
      ...(typeof doc.project === 'string' && doc.project.trim() ? { project: doc.project.trim() } : {}),
      ...(typeof doc.baseBranch === 'string' && doc.baseBranch.trim() ? { baseBranch: doc.baseBranch.trim() } : {}),
    }
  }
  if (kind === 'reply') {
    return { kind, reason, reply: typeof doc.reply === 'string' ? doc.reply : '' }
  }
  return { kind, reason }
}

export interface LlmDecisionProviderOptions {
  config: LlmConfig
  fetchImpl?: typeof fetch
}

export class LlmDecisionProvider implements DecisionProvider {
  readonly id = 'llm'
  private config: LlmConfig
  private fetchImpl: typeof fetch

  constructor(options: LlmDecisionProviderOptions) {
    this.config = options.config
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async decide(context: DecisionContext): Promise<DecisionOutcome> {
    const projects = context.projects.map(project => `${project.name}（分支 ${project.baseBranch}）`).join('、') || '（没有配置项目）'
    const tickets = context.openTickets.map(ticket => `${ticket.id} ${ticket.title}`).join('、') || '（没有在办工单）'
    const user = [
      `项目清单：${projects}`,
      `在办工单：${tickets}`,
      `发言人权限：${context.message.actor.authority}`,
      `消息：${context.message.text}`,
    ].join('\n')
    try {
      const response = await this.fetchImpl(`${this.config.baseUrl.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.apiKey ? { Authorization: `Bearer ${this.config.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: this.config.model,
          temperature: 0,
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 20_000),
      })
      if (!response.ok) {
        return { kind: 'unavailable', reason: `decision:model-http-${response.status}` }
      }
      const doc = (await response.json()) as { choices?: { message?: { content?: string } }[] }
      const content = doc.choices?.[0]?.message?.content ?? ''
      const verdict = parseVerdict(content)
      return verdict ?? { kind: 'unavailable', reason: 'decision:model-unparsable' }
    } catch (error) {
      return { kind: 'unavailable', reason: `decision:model-failed:${errorMessage(error)}`.slice(0, 200) }
    }
  }
}
