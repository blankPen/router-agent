import type { DecisionOutcome, IncomingMessage } from '@router-agent/core/protocol.js'
import type { DecisionContext, DecisionProvider } from './port.js'

/**
 * 规则研判器：服务不接任何模型时的默认实现。
 *
 * 只做一件事：认出「这是一条要动手的指令」。
 * 认不出来就不接单 —— 少接一张单可以人工补，接错一张单会有人白干。
 */

/** 动手类指令的信号词。 */
const TASK_SIGNALS = [
  '改成', '修改', '修复', '修一下', '实现', '加上', '增加', '新增', '删除', '去掉',
  '重构', '优化', '支持', '接入', '补一个', '写一个', '写个', '生成', '更新', '升级',
  '迁移', '排查', '解决', '调整', '完善', '加个', '做个',
]

/** 标题取首行，最多 40 字（与服务内既有的 deriveTitle 一致）。 */
function titleOf(text: string): string {
  const line = text.trim().split('\n')[0]?.trim() ?? ''
  if (!line) return '未命名工单'
  return line.length > 40 ? `${line.slice(0, 40)}…` : line
}

/** 这条消息像不像一条要动手的指令。 */
export function looksLikeTask(text: string): boolean {
  return TASK_SIGNALS.some(signal => text.includes(signal))
}

/**
 * 规则研判：
 * - 普通成员的消息一律不自动接单（授权在服务层再兜一次，这里先拦一道）；
 * - 管理员的消息带指令信号才接单；
 * - 其余忽略，不打扰用户。
 */
export function heuristicDecision(message: IncomingMessage): DecisionOutcome {
  const text = message.text.trim()
  if (!text) return { kind: 'ignore', reason: 'decision:empty' }
  if (message.actor.authority !== 'admin') {
    return { kind: 'ignore', reason: 'decision:member-not-auto-accepted' }
  }
  if (!looksLikeTask(text)) {
    return { kind: 'ignore', reason: 'decision:no-task-signal' }
  }
  const title = titleOf(text)
  return { kind: 'accept', title, scope: `完成：${title}`, reason: 'decision:task-signal' }
}

export class HeuristicDecisionProvider implements DecisionProvider {
  readonly id = 'heuristic'

  async decide(context: DecisionContext): Promise<DecisionOutcome> {
    return heuristicDecision(context.message)
  }
}
