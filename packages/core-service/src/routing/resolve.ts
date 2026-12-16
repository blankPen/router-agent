import type { BindingConfig, ProjectConfig } from '../config.js'
import { boundProject } from '../config.js'

/**
 * 派工目标解析：这张工单要在哪个项目、哪个分支上干。
 *
 * 取值优先级（与既有约定一致）：
 * 本条消息明确说的 > 会话绑定 > 唯一项目的默认分支。
 */

export interface ResolveTargetInput {
  conversationId: string
  /** 本条消息的正文；用来认用户点名的项目。 */
  text: string
  projects: ProjectConfig[]
  bindings: BindingConfig[]
  /** 用户上一条消息里点过的项目（草稿续接时带上）。 */
  mentionedProject?: string
}

export interface ResolvedTarget {
  project?: ProjectConfig
  baseBranch?: string
  /** 还缺什么：缺项目就让用户挑，缺分支就问分支。 */
  missing?: 'project' | 'branch'
  /** 消息里点名的项目名（认出来了但配置里没有）。 */
  unknownProject?: string
}

/** 从消息正文里认出项目名：项目名出现在正文里就算点名。 */
export function mentionedProject(text: string, projects: ProjectConfig[]): string | undefined {
  const hit = projects.find(project => project.name && text.includes(project.name))
  return hit?.name
}

/** 认一个项目名；配置里没有就叫「未知项目」，不猜。 */
export function projectByName(text: string, projects: ProjectConfig[]): { project?: ProjectConfig; unknown?: string } {
  const name = mentionedProject(text, projects)
  if (!name) return {}
  const project = projects.find(item => item.name === name)
  return project ? { project } : { unknown: name }
}

/**
 * 解析派工目标。
 *
 * 项目定不下来时返回 `missing: 'project'`，由服务去追问用户；
 * 项目定下来但没有默认分支时返回 `missing: 'branch'`。
 */
export function resolveTarget(input: ResolveTargetInput): ResolvedTarget {
  const { projects, bindings, conversationId } = input

  // 1) 本条消息明确说的
  const said = projectByName(input.mentionedProject ?? input.text, projects)
  if (said.project) {
    return withBranch(said.project, undefined)
  }
  if (said.unknown) {
    return { unknownProject: said.unknown, missing: 'project' }
  }

  // 2) 会话绑定
  const bound = boundProject(projects, bindings, conversationId)
  if (bound) {
    return withBranch(bound.project, bound.baseBranch)
  }

  // 3) 只有一个项目时直接用它
  if (projects.length === 1) {
    return withBranch(projects[0]!, undefined)
  }

  return { missing: 'project' }
}

function withBranch(project: ProjectConfig, branch: string | undefined): ResolvedTarget {
  const baseBranch = branch ?? project.baseBranch
  if (!baseBranch) return { project, missing: 'branch' }
  return { project, baseBranch }
}
