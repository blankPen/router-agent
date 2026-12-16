/**
 * 跨包共享的配置视图。
 *
 * 应用侧 `src/config.ts` 里的 AppConfig 属于装配层，适配器包不应该反向依赖它；
 * 这里只放适配器真正需要的、稳定的字段形状，AppConfig 结构上天然兼容。
 */

import type { Policy } from './policy.js'

/** 项目清单：一个项目 = 一个仓库 + 默认起始分支。 */
export interface ProjectConfig {
  name: string
  /** 源仓库绝对路径；执行者据此建工作副本。 */
  repo: string
  /** 默认起始分支。 */
  baseBranch: string
  /** 优先交给哪个执行者。 */
  executorId?: string
  /** 或者交给带这些标签的执行者（按注册顺序取第一个匹配的）。 */
  executorLabels?: string[]
}

/** 会话绑定：某个会话默认在哪个项目上干活。 */
export interface BindingConfig {
  /** 中立会话（话题）id。 */
  conversationId: string
  project: string
  /** 覆盖项目的默认起始分支。 */
  baseBranch?: string
}

/** 路由规则：项目没指定执行者时的兜底。 */
export interface RoutingConfig {
  defaultExecutorId?: string
  /** 同时在办多少张工单；超出后新工单排队。 */
  maxConcurrency?: number
}

/** 可选的模型接入：用来生成研判结论与给用户的回复。 */
export interface LlmConfig {
  baseUrl: string
  apiKey?: string
  model: string
  /** 单次请求超时（毫秒）。 */
  timeoutMs?: number
}

/** 核心服务的配置视图。 */
export interface ServiceConfig {
  /** 准入与授权策略。 */
  policy: Policy
  routing: RoutingConfig
  projects: ProjectConfig[]
  bindings: BindingConfig[]
  llm?: LlmConfig
}

/** 没有配置时的默认策略：接单但不自动合入，观察模式。 */
export function defaultServiceConfig(): ServiceConfig {
  return {
    policy: { version: 'default', acceptMode: 'auto', maxWorkers: 4, allowed: [], bots: [] },
    routing: {},
    projects: [],
    bindings: [],
  }
}

/** 按名字找项目。 */
export function findProject(config: Pick<ServiceConfig, 'projects'>, name: string): ProjectConfig | undefined {
  return config.projects.find(project => project.name === name)
}

/** 某个会话绑定的项目。 */
export function boundProject(
  projects: ProjectConfig[],
  bindings: BindingConfig[],
  conversationId: string,
): { project: ProjectConfig; baseBranch?: string } | undefined {
  const binding = bindings.find(item => item.conversationId === conversationId)
  if (!binding) return undefined
  const project = findProject({ projects }, binding.project)
  if (!project) return undefined
  return { project, ...(binding.baseBranch ? { baseBranch: binding.baseBranch } : {}) }
}

/** 群级准入配置：适配器只关心「哪些群、消息范围是什么、名单是谁」。 */
export interface ChatAdmissionSettings {
  chat: string
  /**
   * 消息处理范围：
   * - admins：仅接受管理员消息；
   * - mention：接受普通用户 @ 消息；
   * - all：接受所有消息。
   */
  scope: 'admins' | 'mention' | 'all'
  /** 本群的管理员扩充：在全局默认管理员之外再加这些人。 */
  allowed: string[]
  /** 普通成员消息的终审管理员；邮箱或 open_id。 */
  members?: { approvers?: string[] }
}

/** worker 运行时选项：`runtime.options.<runtimeId>.<key>`。 */
export interface RuntimeSettingsView {
  default: string
  options?: Record<string, unknown>
  /** 运行时插件入口：id → npm 包名 / 本地路径 / 目录。 */
  plugins?: Record<string, unknown>
}

/** 运行时装配用到的配置视图；AppConfig 结构上兼容。 */
export interface RuntimeConfigView {
  runtime: RuntimeSettingsView
}

/** 通道装配用到的配置视图；AppConfig 结构上兼容。 */
export interface ChannelConfigView {
  /** 通道插件入口：id → npm 包名 / 本地路径 / 目录。 */
  channels?: Record<string, unknown>
  feishu: {
    appId: string
    allowed: string[]
    chats: ChatAdmissionSettings[]
    directMessages: boolean
    botOpenIds: string[]
    botNames: string[]
  }
}
