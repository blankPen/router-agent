/**
 * 中立工单简报：服务交给执行者的那份「做什么 + 怎么上报」。
 *
 * 只讲事实与协议，不讲任何 agent CLI 怎么启动 —— 那是执行者自己的事。
 * 内置 runtime 仍然可以渲染自己的完整手册，这份简报给通用执行者直接用。
 */

export interface ContractInput {
  ticketId: string
  title: string
  /** 授权范围：这份工作允许做什么。 */
  scope: string
  /** 发起人原话：需求的唯一依据。 */
  request?: string
  /** 源仓库与起始分支。 */
  repo: string
  baseBranch: string
  /** 建议的工作分支名。 */
  workBranch: string
  /** 上报地址：执行者把进展发到这里。 */
  reportEndpoint: string
  /** 上报令牌；服务要求鉴权时带上。 */
  reportToken?: string
  /** 执行者把离线状态写到这个文件。 */
  statePath: string
}

export function renderNeutralBrief(input: ContractInput): string {
  const lines = [
    '# 工单',
    '',
    `- 工单 ID：\`${input.ticketId}\``,
    `- 标题：${input.title}`,
    `- 授权范围：${input.scope}`,
    `- 仓库：${input.repo}`,
    `- 起始分支：${input.baseBranch}`,
    `- 工作分支：${input.workBranch}`,
  ]
  if (input.request) {
    lines.push('', '## 发起人原话', '', input.request)
  }
  lines.push(
    '',
    '## 上报（唯一对外通道）',
    '',
    '每轮结束前必须上报一次，否则发起人看不到任何进展：',
    '',
    '```bash',
    `curl -sS -X POST ${input.reportEndpoint} \\`,
    `  -H 'Content-Type: application/json'${input.reportToken ? ` \\\n  -H 'Authorization: Bearer ${input.reportToken}'` : ''} \\`,
    `  -d '{"ticketId":"${input.ticketId}","state":"progress|waiting|ready|blocked|failed|dropped","summary":"一句话说明这一轮做了什么","ackedInputs":[]}'`,
    '```',
    '',
    `- state=ready 表示这一轮交付完成；blocked 要写清需要人做什么。`,
    `- 服务不可达时把同样的内容落盘到 \`${input.statePath}\`，服务会捡起来。`,
    '',
    '## 硬约束',
    '',
    '- 只做授权范围内的事；要越界先上报 blocked 说明原因。',
    '- 不要直接联系发起人，所有对外表达都走上报。',
  )
  return lines.join('\n')
}
