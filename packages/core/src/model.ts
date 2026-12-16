/** 领域内核的实体与取值定义。所有模块共用这里的词汇。 */

import type { ReplyOption } from './reply.js'

/** Router 对一个 Trigger 的四种决定。 */
export type Decision = 'accept' | 'stop' | 'ignore' | 'unavailable'

/** 决定的依据强度：显式（@bot / 直接指派）或推断（LLM 研判）。 */
export type Strength = 'explicit' | 'inferred'

/** 工单阶段（五种）：待办 / 进行中 / 审核中 / 已阻塞 / 已完成。 */
export type Stage = 'todo' | 'running' | 'review' | 'blocked' | 'done'

/** Worker 上报的六种状态。 */
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'

/** Source 种类：内置飞书与 GitHub PR 跟踪；自定义通道可以写自己的来源名。 */
export type SourceKind = string

/** 一条消息的寻址方式。 */
export type AddressMode = 'mention' | 'direct' | 'none'

/**
 * 触发消息的处理状态。
 *
 * - pending：已入库，等待认领；
 * - evaluating：已被认领，正在处理；
 * - evaluated：已给出结论（决策记录在 decisions 表里）；
 * - fanned_out：已扇出给订阅该话题的工单。
 *
 * 只有这四个值：早期版本里的 `filtered` / `owned` 从未被写入过，
 * 已删除，不要按「还有别的处置路径」去猜。
 */
export type TriggerDisposition = 'pending' | 'evaluating' | 'evaluated' | 'fanned_out'

/**
 * Router 落盘到本机的原始附件。
 * 目前只有飞书图片；派工/追问时把本地路径透传给 Worker，让它直接看原图。
 */
export interface Attachment {
  /** Router 本机绝对路径。 */
  path: string
  /** image/png、image/jpeg 等，供 Worker 判断文件类型。 */
  mimeType: string
  /** 是否来自被引用的消息。 */
  quoted?: boolean
}

export interface Trigger {
  id: string
  source: SourceKind
  /**
   * 通道实例 ID（一期固定 feishu）。
   * 历史数据没有该字段时按 DEFAULT_CHANNEL_ID 兜底，见 channels/port.ts。
   */
  channelId?: string
  /** Source 自己的事件 ID，用于幂等。 */
  externalId: string
  threadId: string
  /**
   * 这条消息携带的全部外部线程标识：话题 ID（omt_）、根消息 ID（om_）、消息自身 ID。
   * 飞书在不同客户端入口给不全字段（话题面板直发只有 thread_id），
   * Store 靠这组别名把同一话题的消息解析到同一个 Thread。见 Store.resolveThread。
   */
  threadKeys?: string[]
  /** 飞书 chat_id 或 GitHub owner/repo#number。 */
  chatId: string
  chatName: string
  /** 中立会话（话题）id；跨通道通用，内核按它做扇出与关联。 */
  conversationId?: string
  actorId: string
  actorName: string
  isBot: boolean
  /**
   * 通道侧解析出的授权级别。
   *
   * 内核不再自己查平台用户名册：通道最清楚谁有发言权，直接把结论带过来。
   * 声明了就以它为准；没声明时回退到 Policy 的名单判定。
   */
  authority?: 'admin' | 'member'
  text: string
  addressed: AddressMode
  /**
   * 这条消息没有 @ 机器人，但因「话题已绑定在办工单 + 发送者在允许名单」而被放行（tk-59）。
   *
   * 放行不等于会被回复：准入 Gate 仍然可以把它拦掉。但一旦真的处理了，
   * Router 就要加确认表情并给一句回执，否则用户只看到消息被吞掉。
   */
  unaddressedAdmitted?: boolean
  /** 纯附件消息（图片 / 文件 / 语音等）：正文只是占位文本，不能据此开工。 */
  mediaOnly?: boolean
  receivedAt: string
  disposition: TriggerDisposition
  decisionId?: string
  /** Source 原始载荷，便于审计与回放。 */
  raw?: unknown
}

export interface Thread {
  id: string
  source: SourceKind
  /** 通道实例 ID；历史线程没有该字段时按飞书兜底。 */
  channelId?: string
  rootId: string
  chatId: string
  createdAt: string
}

export interface Mandate {
  id: string
  ticketId: string
  policyVersion: string
  strength: Strength
  /** 授权范围：一句话说明这份工作允许做什么。 */
  scope: string
  /** 研判命中的策略规则名。 */
  rules: string[]
  actorId: string
  actorName: string
  source: SourceKind
  chatId: string
  threadId: string
  createdAt: string
}

export interface Ticket {
  id: string
  title: string
  threadId: string
  source: SourceKind
  /** 通道实例 ID（channels.<id>）；历史工单没有该字段时按飞书兜底。 */
  channelId?: string
  chatId: string
  mandateId: string
  stage: Stage
  /** 派工目标仓库（Orca repo 选择器或项目名）；开单时必须明确。 */
  repo: string
  /** 派工起始分支（worktree 的 base branch）；开单时必须明确。 */
  branch: string
  /** 中立会话（话题）id；跨通道通用。 */
  conversationId?: string
  /** 归属项目；服务配置里的项目清单里的一项。 */
  project?: string
  /**
   * 派工目标执行者。
   *
   * 与「在哪个项目上执行」正交：项目决定代码，执行者决定谁来跑。
   * 服务按路由规则写入，执行者凭它领单。
   */
  executor?: { id: string; labels?: string[] }
  /** 开单消息里随附的原始附件（Router 已落盘），派工时透传给 Worker。 */
  attachments?: Attachment[]
  /**
   * 发起人的原始请求正文。
   *
   * 研判结论（mandate.scope）是结构化后的授权范围，用户原话才是需求的唯一依据；
   * 两者冲突时以原话为准，所以派工时必须把两者都传给 Worker。
   */
  request?: string
  /** 发起人显示名；与 request 一起构成「用户原始请求」段。 */
  requestActorName?: string
  /** 用户原始请求的到达时间（ISO）。 */
  requestAt?: string
  prNumber: number
  prUrl: string
  prState: 'none' | 'open' | 'merged' | 'closed'
  createdAt: string
  updatedAt: string
  closedAt?: string
}

/**
 * 一次尚未凑齐派工信息的对话草稿。
 * Router 判断该开工但缺 repo / branch 时先落这里，等用户补齐后再开单。
 */
export interface DispatchDraft {
  chatId: string
  threadId: string
  actorId: string
  /** 原始工作请求（多轮补齐时保持不变）。 */
  task: string
  repo: string
  branch: string
  updatedAt: string
}

export interface Assignment {
  id: string
  ticketId: string
  runtimeId: string
  /** 执行者 id；服务侧派工与执行者领单都按它走。 */
  executorId?: string
  handle: string
  workdir: string
  status: 'pending' | 'running' | 'ended'
  startedAt: string
  endedAt?: string
}

export type InputKind = 'followup' | 'ci' | 'policy' | 'retry'

export interface Input {
  id: string
  ticketId: string
  assignmentId: string
  seq: number
  kind: InputKind
  text: string
  /**
   * 来源标识：同一条外部消息只入库一次。
   * 空表示没有可去重的来源（例如内部补的 retry 输入）。
   */
  sourceKey?: string
  /** expired：worker 在 ack 前就没了；不再重投，也不代表用户请求被完成。 */
  status: 'pending' | 'delivered' | 'acked' | 'expired'
  createdAt: string
  deliveredAt?: string
  ackedAt?: string
}

export interface Report {
  id: string
  ticketId: string
  assignmentId: string
  turn: number
  state: ReportState
  summary: string
  humanAction?: string
  prNumber?: number
  prUrl?: string
  /** Worker 要发给发起人的完整回复（Markdown）。里面可以有文档链接、PR 链接，Router 原样发送。 */
  reply?: string
  ackedInputs: string[]
  at: string
}

/** Worker 通过 `--ask` 提出的一道选择题。 */
export interface Question {
  /** `q_<ticketId>_<turn>`：同一 turn 重复上报只更新同一道题。 */
  id: string
  ticketId: string
  assignmentId: string
  chatId: string
  threadId: string
  turn: number
  prompt: string
  options: ReplyOption[]
  multi: boolean
  status: 'open' | 'answered' | 'expired'
  /** 答案选项 id；多选用逗号连接。 */
  answer?: string
  operatorId?: string
  messageId?: string
  createdAt: string
  expiresAt: string
  answeredAt?: string
}

export interface Subscription {
  threadId: string
  ticketId: string
  /** 只提供上下文、不授予权限的订阅。 */
  contextOnly: boolean
  createdAt: string
}

export interface DecisionRecord {
  id: string
  triggerId: string
  threadId: string
  decision: Decision
  strength: Strength
  reason: string
  policyVersion: string
  /** observe 模式下「本该接单」的标记。 */
  wouldAccept: boolean
  createdAt: string
}

/**
 * 需求识别（intake）的状态。
 *
 * Router 只负责调度与流程收尾：初筛、追问、结构化整理全部交给 intake 分析引擎，
 * 结构化结果必须经管理员终审（approved / rejected）才可能进入原有派单流程。
 */
export type IntakeStatus = 'clarifying' | 'ready' | 'approved' | 'rejected' | 'dismissed' | 'answered'

/**
 * 初筛模型可产出的结论类型：
 * - chat：闲聊；
 * - question：普通成员的咨询，会话内直接给结论；
 * - issue：普通成员提的需求，澄清后交管理员终审。
 */
export type ScreenedKind = 'chat' | 'question' | 'issue'

/**
 * 需求会话的类型。
 *
 * 比 `ScreenedKind` 多一个 `request`：管理员自己提的需求不经过初筛模型，
 * 由 Router 直接建会话（见 `src/router/intake-flow.ts` 的 startAdminRequest）。
 *
 * - question：普通成员的咨询，会话内直接给结论；
 * - issue：普通成员提的需求，澄清后交管理员终审；
 * - request：管理员自己提的需求，澄清后直接开单。
 */
export type IntakeKind = 'chat' | 'question' | 'issue' | 'request'

/** 一条 intake 会话里的消息；Router 回复也记进来，供下一轮分析看到上下文。 */
export interface IntakeTurn {
  role: 'user' | 'router'
  text: string
  at: string
  actorId?: string
}

/** 分析引擎整理出的结构化需求单。 */
export interface IntakeReport {
  title: string
  /** 问题描述：用户实际遇到了什么。 */
  problem: string
  /** 背景：什么场景下发生、影响谁。 */
  background: string
  /** 复现步骤；收集不到时留空字符串，由 Router 标注「未收集到」。 */
  steps: string
  /** 设备 / 账号 / 环境等信息。 */
  environment: string
  /** 影响范围与严重程度。 */
  impact: string
  /** 用户期望的结果。 */
  expected: string
  /** 分析引擎判断的类型：操作问题 / 已知问题 / 疑似 BUG / 新需求。 */
  assessment: string
}

/**
 * 一次需求识别会话。
 *
 * 与 Ticket 没有直接绑定：只有管理员终审通过后才通过 Engine.decide() 生成正式工单，
 * 原有权限与派单体系保持不变。
 */
export interface Intake {
  id: string
  threadId: string
  chatId: string
  /** 发起人：只有本人和管理员能推进这条 intake。 */
  actorId: string
  actorName: string
  /** 群绑定项目名与仓库选择器；intake 仅读取这个项目的代码。 */
  project: string
  repo: string
  branch: string
  status: IntakeStatus
  kind: IntakeKind
  /** 最初触发识别的原文。 */
  rawText: string
  turns: IntakeTurn[]
  report?: IntakeReport
  /** 已经追问过的轮数，用于防止无限对话。 */
  questions: number
  /** 终审通过后生成的工单号。 */
  ticketId?: string
  createdAt: string
  updatedAt: string
}
