import { useEffect, useState } from 'react'
import { getJson } from './api.js'

/**
 * 核心服务的只读摘要。
 *
 * 配置页只负责「怎么连服务」；服务自己的项目清单、会话绑定与执行者
 * 由服务持有，这里只把状态读回来给用户看，不做第二份副本。
 */

export interface CoreStatusView {
  transport: 'local' | 'http'
  config: {
    projects?: { name: string; repo?: string; baseBranch?: string }[]
    bindings?: { conversationId: string; project: string }[]
  }
  executors: { id: string; labels?: string[]; activeTickets?: string[] }[]
}

export function CoreServiceSummary(): JSX.Element {
  const [status, setStatus] = useState<CoreStatusView | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    getJson<CoreStatusView>('/api/core/status')
      .then(data => alive && setStatus(data))
      .catch(err => alive && setError(err instanceof Error ? err.message : String(err)))
    return () => {
      alive = false
    }
  }, [])

  if (error) return <p className="editor-empty">读不到核心服务状态：{error}</p>
  if (!status) return <p className="editor-empty">正在读取核心服务状态…</p>

  const projects = status.config?.projects ?? []
  const executors = status.executors ?? []
  const busy = executors.reduce((sum, item) => sum + (item.activeTickets?.length ?? 0), 0)

  return (
    <>
      <p className="editor-hint">
        接入方式：<strong>{status.transport === 'local' ? '本机内嵌' : '远程 HTTP'}</strong>
        {' · '}项目 {projects.length} 个
        {' · '}执行者 {executors.length} 个（在手 {busy} 张）
      </p>
      {projects.length > 0 && (
        <p className="editor-hint">
          项目：{projects.map(project => project.name).join('、')}
        </p>
      )}
      {executors.length > 0 && (
        <p className="editor-hint">
          执行者：{executors.map(item => item.id).join('、')}
        </p>
      )}
    </>
  )
}
