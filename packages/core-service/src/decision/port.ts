import type { DecisionOutcome, IncomingMessage } from '@router-agent/core/protocol.js'
import type { Policy } from '@router-agent/core/policy.js'
import type { Ticket } from '@router-agent/core/model.js'
import type { ProjectConfig } from '../config.js'

/**
 * 研判端口。
 *
 * 服务只回答「要不要接单、派给谁、跟用户说什么」，
 * 至于结论是规则推的还是模型推的，服务不关心 —— 换实现不改内核。
 */
export interface DecisionContext {
  message: IncomingMessage
  policy: Policy
  /** 项目清单：研判要能报出「在哪个项目上干」。 */
  projects: ProjectConfig[]
  /** 当前在办的工单：研判要能判断「这是不是已有工单的追问」。 */
  openTickets: Ticket[]
}

export interface DecisionProvider {
  /** 实现名，写进日志便于排查「这次结论是谁给的」。 */
  readonly id: string
  decide(context: DecisionContext): Promise<DecisionOutcome>
}
