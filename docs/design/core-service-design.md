# 核心服务（工单编排内核）设计方案

> 目标：把 router-agent 里的「工单管理 + root agent 路由」抽成一个**独立进程、纯 HTTP、与 channel / runtime 完全解耦**的核心服务；
> 现有系统不重写，改成三条桥接接进去：Channel 接入、WebUI 配置、Runtime 驱动。
>
> 版本：v0.2（第一轮已实施：内核 + HTTP 出口 + 三条桥接；决策外置与独立发布仍未做）
> 基线：`main` @ `7a00eb8`
> 关联文档：[ARCHITECTURE.md](../ARCHITECTURE.md)、[MONOREPO.md](../MONOREPO.md)、[AGENT-ADAPTER-DESIGN.md](../AGENT-ADAPTER-DESIGN.md)

---

## 0. 结论先行

1. **内核就是三样东西**：工单状态机、路由规则、编排流程（何时接单、派给谁、怎么上报、怎么闭环）。
   通道（飞书 / Slack）、执行环境（Claude Code / Codex / Python Agent / Orca BOT）都是**可插拔的外围**，
   内核一个都不知道它们存在。

2. **把「谁来判断」和「谁去执行」拆成两个角色**，这是解耦的关键：
   - **研判（Decision）**：回答「这条消息要不要接单、派给谁、说什么」。**第一轮做在服务内部**：
     规则研判器（默认，零外部依赖）+ 可选的 LLM 研判器（一次 OpenAI 兼容调用）。
     不引入 Agent SDK，也不做多轮工具调用 —— 更复杂的流程留给日后外置。
   - **Executor**（执行者）：回答「这张工单谁真去干、干得怎么样」。可以是本机 Claude Code、远端 Codex、
     一个 Python Agent 进程，也可以是 Orca 的 BOT —— 内核只发「工单契约」，不管它怎么执行。

3. **服务对外只有一种协议：HTTP + JSON**。宿主（router-agent）内部也只用同一个 `CoreClient` 接口访问工单状态，
   于是「本地进程内」和「远程 HTTP」只差一个实现类。这是让服务能独立部署的唯一前提。

4. **内核中立化三件事**（不做这三件，换个通道/执行器就得改内核）：
   - 入站消息：把 `chatId / actorId / isBot / addressed` 换成中立的 `conversationId / actor.authority / addressed`；
   - 出站消息：保留现有 `ReplyBlock` 中立结构 + `channelKind / channelId / threadId` 定位（已经是中立的，别动）；
   - 工单：新增 `executor`（派工目标）、`project`（归属项目），把 `repo/branch` 的解析权收到服务里。

5. **执行一律走「领单制」**：服务不主动调执行者，执行者轮询领工单（`GET /v1/executors/queue`）。
   这样跨机、跨进程、跨语言都能接，服务也不需要知道执行者的地址。

6. **研判第一轮放在服务内部**：不引入 Agent SDK、不做多轮工具调用。
   默认用规则研判器（任务信号 + 权限判定），需要更聪明的判断时再挂一个 LLM 研判器。
   将来要换成外置决策者（Python Agent / Orca BOT）时，接口（`DecisionProvider`）已经留好。

7. **代码落点建议单仓先行**：新增 `packages/core-service`（包内零 `channel`/`runtime` 依赖），
   把 `src/store` + `src/core/engine.ts` + 路由编排搬进去；宿主退化成「client + 三条桥接」。
   接口稳定后再决定是否拆独立仓 —— 拆仓是纯搬运，不影响设计。

8. **分四期落地，每期可独立发布、可独立回滚**：
   阶段 0 只加接口不改行为 → 阶段 1 服务化但默认仍本地 → 阶段 2 三条桥接 → 阶段 3 决策外置与独立化。

---

## 1. 目标与非目标

### 1.1 目标

- 提供工单管理能力：创建、查询、关联、状态流转、输入投递、上报归档、PR 关联、附件。
- 提供 root agent 的路由能力本身：准入判定 → 研判 → 澄清 → 建单 → 选执行者 → 生成工单契约 → 收进展 → 闭环。
- 完全独立：独立进程、独立存储、独立配置、独立鉴权；不 import `packages/channel`、`packages/runtime`、不 import `src/`。
- 可桥接：Channel 侧能接、WebUI 能配、Runtime 侧能领单驱动。
- 执行者与决策者可插拔：换执行环境不碰内核。

### 1.2 非目标

- 不重写研判能力：Pi 研判（`src/router/pi-decision-engine.ts`）第一期**原样复用**，只把它包成 DecisionWorker。
- 不做多机调度中心：本方案假设「服务在一台机器上，执行者可以在别的机器上」；
  执行者跨机需要共享附件（见 §5.4）与心跳（见 §8.2）。
- 不改工单五阶段语义（`packages/core/src/stage.ts` 的 `computeStage` 原样保留）。
- 不做自动合并 PR、不改审批口径。
- 不在这一期做插件市场：先跑通 HTTP 契约，插件化留给后续。

---

## 2. 现状盘点：哪些是内核，哪些是外围

| 现有模块 | 位置 | 归属 | 处置 |
|---|---|---|---|
| 工单/授权/输入/上报模型 | `packages/core/src/model.ts` | **内核** | 原样保留，补 `executor`/`project` 字段 |
| 阶段机 | `packages/core/src/stage.ts` | **内核** | 原样保留 |
| 准入 Gate | `packages/core/src/policy.ts` | **内核**（中立化） | `chatId` → `conversationId`，`allowed` → 按中立 actor id |
| 决策层规则 | `packages/core/src/decision.ts` | **内核**（规则部分） | 保留 spec 与 `routeVerdict`；模型调用移出 |
| 工单契约渲染 | `packages/runtime/src/spec/index.ts` | **内核**（中立契约） | `buildNeutralContract` 搬进服务；`buildWorkerPrompt`(orca) 留在执行者侧 |
| 结构化回复块 | `packages/core/src/reply.ts` | **内核** | 原样保留 |
| 事件/日志字段 | `packages/core/src/events.ts` | **内核** | 原样保留 |
| SQLite 状态库 | `src/store/db.ts`（2588 行） | **内核** | 搬进服务 |
| 状态写入口 Engine | `src/core/engine.ts` | **内核** | 搬进服务 |
| Outbox / Effects | `src/core/effects.ts` | **内核**（队列）+ 外围（发送） | 队列搬进服务；发送变轮询 |
| 研判循环 AgentLoop | `src/router/agent-loop.ts`（1272 行） | **内核**（编排）+ **外围**（Pi 会话） | 编排搬进服务；Pi 会话留宿主 |
| 需求会话 intake | `src/router/intake-flow.ts` | **内核** | 搬进服务 |
| 派工草案 / 路由解析 | `src/router/dispatch.ts` | **内核** | 搬进服务 |
| RouterService 总装 | `src/service.ts`（3111 行） | **混合** | 按 §7 拆分：领域巡检/闭环进服务，runtime 活性/工作区回收留宿主 |
| WorkerRuntime 端口 | `packages/runtime/src/port.ts` | **外围**（执行者侧） | 不动，改由宿主侧的 ExecutorLoop 驱动 |
| ChannelAdapter 端口 | `packages/channel/src/port.ts` | **外围**（通道侧） | 不动，改由宿主侧的 ChannelBridge 驱动 |
| 飞书 adapter | `packages/channel-feishu/**` | **外围** | 不动 |
| 面板 | `src/web/**` | **外围** | 不动结构，加一条代理路由 |
| 宿主 API | `src/router/api.ts` + `api-routes.ts` | **外围** | 保留，新增 `/api/core/*` 代理 |
| 宿主配置 | `src/config.ts`（2855 行） | **外围** | 拆：通道/运行时/LLM 留宿主；策略/路由/项目/绑定进服务 |

**一句话结论**：现有代码里内核与外围**已经大体分开**（`packages/core` 是内核、`packages/{channel,runtime}` 是外围），
真正没解耦的是三处：

1. 内核的**状态与编排**住在宿主（`src/store`、`src/core`、`src/router`），宿主同时也是通道与运行时的宿主 → 一个进程里三者互相调用；
2. **入站**是闭包直连：`adapter.start(raw => ingress.handleRaw(raw))`（`src/cli/index.ts:2088`），`ChannelIngress` 直接持有 `IngressSink`（`packages/channel/src/ingress.ts:10`）；
3. **派工**是进程内直调：`runtime.start(ctx)`，`ctx.ticket` / `ctx.assignment` 是 ORM 实体对象（`packages/runtime/src/port.ts:19`），不是可序列化的 DTO。

设计的全部工作量，就是把 2 和 3 变成 HTTP，把 1 搬进一个不依赖外围的包里。

---

## 3. 关键抽象：三个角色，一个服务

```text
                    ┌──────────────────────────────┐
   消息进  ────────▶│                              │
   决策  ◀──────────▶│      核心服务（纯 HTTP）      │──────▶ 出站消息 ──▶ 通道
   领单  ◀──────────▶│   工单状态机 + 路由 + 编排    │◀────────── 上报 ──── 执行者
                    └──────────────────────────────┘
```

| 角色 | 职责 | 协议形态 | 现有实现 | 未来实现 |
|---|---|---|---|---|
| **Channel** | 消息进 / 消息出 | 入站 `POST /v1/messages`；出站轮询 `GET /v1/outbox` | 飞书 adapter | Slack / 邮件 / Web |
| **DecisionWorker** | 要不要接单、派给谁、说什么 | 轮询 `GET /v1/decision-workers/queue`；回 `POST /v1/decision-workers/decide` | Pi 研判 | Python Agent / Orca BOT / 纯 LLM |
| **Executor** | 真去执行工单 | 轮询 `GET /v1/executors/queue`；回 `POST /v1/reports` | 本机 runtime adapter | 远端 Codex / Python Agent / Orca BOT |

三者的共同点：**都是服务的客户端，服务不主动连它们**（除了可选的回调）。
这带来三个好处：服务不需要处理「对方在 NAT 后面」；执行者可以是任何语言；
服务重启不丢执行者（执行者拿着 assignment id 重连即可）。

---

## 4. 目标架构

### 4.1 部署视图

```text
┌──────────────────────────────────────────────────────────────────┐
│ 核心服务进程（可独立部署，独立 DB，独立配置）                       │
│   node:http  /v1/*                                               │
│   SQLite <service-home>/state.db                                 │
│   内部：Engine(唯一写入口) / 路由编排 / Outbox / 巡检            │
└───────────┬───────────────────────┬──────────────────────────────┘
            │ HTTP                  │ HTTP
   ┌────────▼────────┐     ┌────────▼─────────┐
   │ router-agent    │     │  外部执行者       │
   │ 宿主（瘦身后）    │     │  Claude/Codex/   │
   │  - ChannelBridge │     │  Python Agent/   │
   │  - ExecutorLoop │     │  Orca BOT        │
   │  - DecisionWorker│    └──────────────────┘
   │  - WebUI + API  │
   └────────┬────────┘
            │
      飞书 / Slack …
```

### 4.2 代码视图

```text
packages/core                 领域模型 + 纯规则（已有，内核的"词汇表"）
  src/model.ts                Ticket / Mandate / Input / Report / Assignment …
  src/stage.ts                五阶段状态机
  src/policy.ts               准入 Gate（中立化后）
  src/decision.ts             决策层 spec 与规则
  src/reply.ts                中立回复块
  src/protocol.ts        ← 新增：中立 DTO + CoreClient 接口 + 错误码

packages/core-service     ← 新增：服务实现（零 channel / runtime 依赖）
  src/store/                  SQLite 状态库（从 src/store 搬）
  src/engine/                 Engine（从 src/core/engine.ts 搬）
  src/routing/                研判编排 / intake / 派工解析 / 执行者路由（从 src/router 搬）
  src/outbox/                 Outbox 队列（从 src/core/effects.ts 搬）
  src/decision/               DecisionPort + DecisionWorker 客户端
  src/executor/               执行者注册表 + 路由规则 + 领单队列
  src/server/                 node:http 路由（沿用 src/router/api.ts 的 exact/pattern 写法）

src/                        宿主：client + 三条桥接
  core/local-client.ts   ← 新增：LocalCoreClient（包住 Engine/Store）
  core/http-client.ts    ← 新增：HttpCoreClient
  router/pi-decision-engine.ts  → DecisionWorker（HTTP 服务端）
  runtime/executor-loop.ts ← 新增：轮询领单 → 调本地 WorkerRuntime
  channel/bridge.ts       ← 新增：入站转发 + 出站轮询
  web/                     面板（加一条 /api/core/* 代理）
```

依赖方向：

```text
core  ←  core-service  ←  src（宿主）
                ↕ HTTP
         DecisionWorker / Executor / ChannelBridge
```

`packages/core-service` 的硬约束（用架构测试兜住，照抄 `tests/architecture/packages.test.ts` 的做法）：

- 不得 import `@router-agent/channel` / `@router-agent/runtime` / `src/**`；
- 不得 import `@earendil-works/pi-coding-agent`（研判是 DecisionPort，不是内置实现）；
- 只允许依赖 `@router-agent/core` + `@router-agent/infra`。

### 4.3 宿主瘦身后剩什么

```text
router-agent = 一个「边缘代理 + 运维面板」
  ├─ 接通道（飞书…）        → 把消息转给服务，把服务的出站消息投回通道
  ├─ 接执行者（本地 runtime） → 领工单、调本地 runtime、回报服务
  ├─ 提供决策者（Pi 研判）   → 领决策任务、回结论
  └─ 提供面板                → 代理服务的 API，展示工单与配置
```

---

## 5. 领域模型中立化

内核要"干净"，就得把通道的味道从模型里拿掉。下面四组是必须做的改动。

### 5.1 入站消息：Trigger → IncomingMessage

现状 `Trigger`（`packages/core/src/model.ts:49`）带 `source`（值是 `'feishu'`）、`chatId`、`actorId`、`isBot`。
中立化后新增一个**桥接 DTO**（`packages/core/src/protocol.ts`），通道侧只填这个：

```ts
export interface IncomingMessage {
  /** 幂等键：(channelId, messageId) 唯一，重复投递不重复建单。 */
  channelId: string
  messageId: string
  /** 中立会话/话题 id（飞书 thread_id / Slack thread_ts）。 */
  conversationId: string
  conversationTitle?: string
  actor: {
    id: string
    name?: string
    /** 通道侧解析好的身份类型；内核不认 open_id、不认 bot 名单。 */
    kind: 'human' | 'bot' | 'service'
    /** 通道侧解析好的授权级别；内核只看这个，不看邮箱白名单。 */
    authority: 'admin' | 'member'
  }
  text: string
  addressed: 'mention' | 'direct' | 'none'
  attachments?: { id: string; mimeType: string; name?: string }[]
  /** 通道私有载荷，存 trigger.raw 用。 */
  raw?: unknown
  occurredAt: string
}
```

`authority` 由通道桥接解析（飞书侧现在就有 `feishu.allowed` / `chatAllow` 这套名单，见 `src/config.ts:113` 附近），
解析不出就退化成 `member`。这样**管理员名单归通道侧管，内核只认 admin/member**。

### 5.2 出站消息：已经是中立的，别动

`OutboxItem`（`src/store/db.ts:72`）现在的形状就是中立的：

```ts
{ id, key, channelKind, channelId, threadId, text, blocks?: ReplyBlock[], originMessageId? }
```

`channelKind` 是**适配器 id**（`packages/channel/src/router.ts:32`），`blocks` 是中立块结构。
只要 `channelKind` 保持「适配器 id」这个约定，通道桥接就能原样投递。**这是现有代码里最好的一块地基。**

### 5.3 策略与准入：按中立 id

现状 `Policy`（`packages/core/src/policy.ts:26`）里 `allowed` 存邮箱/open_id、`scopeByChat` 键是飞书 chat_id。
中立化后：

```ts
export interface Policy {
  version: string
  acceptMode: 'off' | 'observe' | 'auto'
  maxWorkers: number
  /** 中立 actor id 白名单（通道侧把 open_id/email 映射成稳定 id）。 */
  allowed: string[]
  /** 中立会话 → 消息范围。 */
  scopeByConversation?: Record<string, 'admins' | 'mention' | 'all'>
  /** 会话 → 追加管理员。 */
  allowedByConversation?: Record<string, string[]>
}
```

⚠️ **这是最容易出回归的一处**：现在 `effectiveAllowed` 优先用 `allowedOpenIds`，回退 `allowed`（`packages/core/src/policy.ts:44`），
历史数据兼容靠这条。改键名时必须保留同样的两级回退，否则老库里的工单授权会集体失效。

### 5.4 工单：加执行者与项目

```ts
export interface Ticket {
  // …现有字段…
  /** 归属项目（服务配置里的 project id）。 */
  project?: string
  /** 派工目标执行者；服务路由规则写入，执行者凭它领单。 */
  executor?: { id: string; labels?: string[] }
  /** 中立会话 id（取代 chatId + threadId 的组合语义）。 */
  conversationId?: string
}
```

`repo` / `branch` 保留但语义收窄为「派工工作副本的源仓库与起始分支」——归执行者侧解释。
**谁来执行**（executor）与 **在哪个项目上执行**（project）是两个正交维度，这正是当前 `runtime.default` 表达不了的地方
（`packages/runtime/src/registry.ts:13`：一个 runtime id 一个实例，工单级只能靠 `assignment.runtimeId` 回放）。

---

## 6. HTTP 契约

### 6.1 通用约定（沿用仓库既有风格，不另立规矩）

- 前缀 `/v1/`；JSON 进 JSON 出；`Content-Type: application/json`。
- 鉴权：`Authorization: Bearer <token>`，兼容 `x-ra-token`（现有 CLI 与面板都用后者，见 `src/cli/reply.ts:123`、`src/web/client/access-token.ts:47`）。
- 错误：`{ "error": "<code>", "message": "<人类可读>" }`，**不带统一 envelope**（与 `src/router/api.ts:401` 现有风格一致）。
  `error` 取服务内部的错误码，与 `Engine` 现在抛的字符串对齐：`ticket:not-found`、`pr:open`、`ticket:closed`、`assignment:not-found`。
- 幂等：写操作接受 `Idempotency-Key` 头，或请求体里带稳定业务键（消息用 `messageId`，建单用 `externalId`）。
- 分页：`?limit=` + `?after=`（游标），返回 `{ items, next? }`。
- 时间：ISO 字符串。ID：沿用现有前缀（`tk-`、`in_`、`md_`…）。

### 6.2 API 一览

```text
# —— 消息进（Channel 桥接）
POST   /v1/messages                    接入一条外部消息

# —— 执行（Executor 桥接）
POST   /v1/executors/register          注册执行者（含标签与能力）
GET    /v1/executors                   执行者注册表（只读）
GET    /v1/executors/queue             轮询领取工单与待投递输入（?executorId=，可长轮询）
POST   /v1/executors/claim             认领某个工单
POST   /v1/executors/assignments/:id   回填运行时句柄与工作目录
POST   /v1/executors/heartbeat         上报存活与活跃度
POST   /v1/executors/ack               确认输入已读
POST   /v1/reports                     执行者上报（载荷兼容现有 ra report）

# —— 出站（Channel 桥接）
GET    /v1/outbox                      轮询待发消息
POST   /v1/outbox/:id/ack              确认已投递
POST   /v1/outbox/:id/fail             投递失败，写回失败原因待重试

# —— 工单管理
GET    /v1/tickets                     列表（stage / conversationId / executorId / project 过滤）
GET    /v1/tickets/:id                 详情（含 mandate / assignment / inputs / reports）
POST   /v1/tickets                     直接建单（自动化、外部系统）
POST   /v1/tickets/:id/inputs          追加输入（追问）
POST   /v1/tickets/:id/close           关单

# —— 配置
GET    /v1/config                      读服务配置
PUT    /v1/config                      写服务配置
GET    /v1/health
```

尚未实现（设计里列过，第一轮没做）：`/v1/decision-workers/*`（决策外置后才需要）、
`/v1/attachments/*`（附件走服务存储）、`/v1/tickets/:id` 的 PATCH 与订阅接口。

### 6.3 关键 DTO

```ts
/** 执行者领到的活：工单契约 + 待投递输入。 */
export interface WorkItem {
  assignmentId: string
  ticketId: string
  title: string
  /** 授权范围（Mandate.scope）：这份工作允许做什么。 */
  scope: string
  /** 发起人原话：需求的唯一依据。 */
  request?: string
  /** 源仓库与起始分支；执行者自己决定 worktree 怎么建。 */
  repo: string
  baseBranch: string
  workBranch: string
  /** 中立任务契约正文：做什么 + 怎么上报。执行者原样交给 agent。 */
  contract: string
  /** 工具策略；执行者映射到自家 CLI 的开关。 */
  tools: { fileAccess: 'read-only' | 'read-write'; shell: 'deny' | 'allowlist' | 'allow'; shellAllow?: string[]; allowNetwork: boolean }
  /** 上报通道：worker 用它 POST 回服务。 */
  report: { endpoint: string; token?: string; statePath: string }
  inputs: { id: string; kind: 'followup' | 'ci' | 'policy' | 'retry'; text: string }[]
}

/** 执行者上报：与现有 `ra report` 的载荷兼容，服务侧可直接复用现有解析。 */
export interface ReportPayload {
  ticketId: string
  assignmentId?: string
  state: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
  summary: string
  body?: string
  humanAction?: string
  prNumber?: number
  prUrl?: string
  uiChange?: boolean
  ackedInputs?: string[]
  turn?: number
  at?: string
}

/** 决策者拿到的活 + 它要回的东西。 */
export interface DecisionTask {
  taskId: string
  message: IncomingMessage
  /** 决策者可读上下文：当前策略、在办工单摘要、项目清单。 */
  context: { policyVersion: string; openTickets: { id: string; title: string; stage: string }[]; projects: { name: string; baseBranch: string }[] }
  /** 决策者的工具白名单范围（admin 全套 / member 只读）。 */
  toolScope: 'admin' | 'member'
}

export interface DecisionResult {
  taskId: string
  outcome: 'accept' | 'stop' | 'ignore' | 'unavailable' | 'clarify'
  title?: string
  scope?: string
  project?: string
  baseBranch?: string
  executor?: { id: string }
  /** 直接回复用户的文本（闲聊、咨询、追问）。 */
  reply?: string
  reason: string
}
```

### 6.4 一次完整往返

```text
飞书消息
  └─ ChannelBridge: normalize → IncomingMessage
       └─ POST /v1/messages           服务：幂等入库 → Gate → 需要研判？
            └─ 建决策任务
                 └─ DecisionWorker 轮询领走 → 跑 Pi → POST /v1/decision-workers/decide
                      └─ 服务：accept → 建工单 → 路由执行者 → 生成契约 → Outbox(回复)
                           ├─ ChannelBridge 轮询 /v1/outbox → 投回飞书
                           └─ Executor 轮询 /v1/executors/queue → 领到 WorkItem
                                └─ 本地启动 agent → 干活 → POST /v1/reports
                                     └─ 服务：刷新阶段 → Outbox(进展/结论)
```

---

## 7. 服务内部模块

```text
packages/core/src/protocol.ts     跨进程契约：中立 DTO、CoreClient 接口、错误码
packages/core-service/src/
  config.ts         服务配置视图（ServiceConfig / ProjectConfig / BindingConfig）
  store/db.ts       SQLite：tickets / mandates / assignments / inputs / reports / triggers
                    / threads / subscriptions / decisions / outbox / effects / executors / policy
  engine.ts         Engine：唯一状态写入口（decide / report / deliverInput / closeTicket / refreshStage）
  service.ts        CoreService：对外门面（实现 CoreClient，transport = 'local'）
  decision/         研判：port.ts（DecisionProvider 接口）+ heuristic.ts（规则）+ llm.ts（可选 LLM）
  routing/          resolve.ts（项目 / 分支取值优先级）+ contract.ts（中立工单契约渲染）
  executor/queue.ts 执行者路由：工单指定 → 项目指定 → 标签 → 默认执行者
  server/server.ts  node:http 路由表（exact/pattern，照抄 src/router/api-routes.ts 的写法）
  client/http.ts    HttpCoreClient：走 HTTP 访问服务（transport = 'http'）
```

**关键约束**：`engine.ts` 之外的模块都不直接写库，一律经 `Engine`（沿用「Engine 是唯一状态写入口」的既有约定）。

---

## 8. 三条桥接

### 8.1 Channel 接入（消息进 / 消息出）

**进**：`ChannelIngress` 现在直接持有 `IngressSink`（`packages/channel/src/ingress.ts:10`）。
改成实现同一个接口但走 HTTP：

```ts
// packages/channel/src/ingress.ts 保持接口不变，只换实现
export interface IngressSink {
  ingest(trigger: Trigger): boolean
}
```

宿主侧新增 `ChannelBridge implements IngressSink`：
`ingest(trigger)` → 把飞书 Trigger 映射成 `IncomingMessage` → `POST /v1/messages` → 返回是否首次入库（去重结果）。

映射表（飞书 → 中立）：

| 飞书字段 | 中立字段 | 备注 |
|---|---|---|
| `source: 'feishu'` | `channelId: 'feishu'` | 通道实例 id |
| `chatId` | `conversationId` | 话题优先，没有话题用 chatId |
| `actorId`(open_id) | `actor.id` | 通道侧稳定 id |
| `isBot` | `actor.kind` | bot / human |
| `feishu.allowed` 命中 | `actor.authority: 'admin'` | 名单判断留在通道侧 |
| `addressed` | `addressed` | 一致 |
| `threadKeys` | `raw.threadKeys` | 服务侧线程别名解析仍需要，存 raw 即可 |

**出**：宿主起一个轮询循环（1s 或长轮询），`GET /v1/outbox?channelKind=feishu` →
交给现有 `ChannelRouter.send`（`packages/channel/src/router.ts:23`）投递 → `POST /v1/outbox/:id/ack`。
投递失败由服务端退避重试（沿用 `EffectsProcessor` 的 `claimOutbox/failOutbox/succeedOutbox` 语义，`src/core/effects.ts:57`）。

**回执表情**（`adapter.ack` / `onAck`）留在通道侧：它依赖飞书 message_id 与 reaction id，
服务不参与。服务在出站项里带 `originMessageId`（已有，`src/store/db.ts:85`），通道侧据此撤销回执。

### 8.2 Runtime 驱动（执行者）

**这是用户提的「在 runtime 端配置指定获取工单的信息」**。落成两件事：

**(a) 运行时配置新增三个字段**（面板「运行时配置」每个 runtime 实例上）：

```yaml
runtime:
  default: claude-code
  options:
    claude-code:
      executor:
        id: local-claude          # 这个运行时实例作为哪个执行者注册
        labels: [code, default]   # 路由标签
        maxConcurrency: 3
      service:
        baseUrl: http://127.0.0.1:8787   # 核心服务地址
        token: <token>
```

`RuntimeOptionSpec`（`packages/runtime/src/runtimes/options.ts:40`）已经是声明式表单机制，
面板按声明渲染、服务端按声明校验（`src/config.ts:2369`）——加字段不用改前端页面代码。

**(b) 宿主新增 `ExecutorLoop`**（`src/runtime/executor-loop.ts`）：

```text
启动时：POST /v1/executors/register { executorId, labels, capabilities, runtimeId }
循环：
  GET /v1/executors/queue?executorId=…&wait=30   ← 长轮询，服务有事才醒
  对每个 WorkItem：
    runtime.start({ ticket, assignment, brief: { contract }, report, tools })   ← 现有 WorkerRuntime 端口不变
    runtime.deliver(ref, inputs)                                                 ← 现有端口不变
    等执行者回 POST /v1/reports（宿主只是转发，或让执行者直接打服务）
  定期：POST /v1/executors/heartbeat { phase, lastActivityAt, activeTickets[] }
```

**关键点**：`WorkerRuntime` 端口（`packages/runtime/src/port.ts:305`）**一行不改**。
它回答的是「怎么把一个 agent 进程跑起来」，跟「谁该干这个活」是两件事。
服务只发**中立契约文本 + 输入**，执行者自己决定用 Orca、Claude Code、Codex 还是 Python Agent 去跑。

**心跳替代探活**：今天 `RouterService` 靠 `runtime.status/activity/output` 主动探活（`src/service.ts:685`、`src/service.ts:2431`），
服务化后服务看不到 runtime，必须靠执行者心跳。`isZombie` 的判据从「runtime 探活」改成「心跳超时」
（`src/service.ts:1805` 的语义搬进 `routing/probe.ts`）。
⚠️ 现有实现有一条重要教训：**「无 inspect」不等于「僵尸」**（`docs/AGENT-ADAPTER-DESIGN.md:89`）。
心跳缺失只能判 `unknown`，不能判 `blocked` —— 服务化后这条更容易踩。

### 8.3 WebUI 配置

面板是 React + esbuild 单文件（`src/web/client/app.tsx`），页面级 tab 是硬编码常量
（`src/web/client/tabs.ts:9`），**没有动态挂载外部页面的机制**。
所以桥接只做两件事，不做 iframe、不做远程页面：

**(a) 宿主 API 加一条代理**：`/api/core/*` → 服务 `/v1/*`，服务端注入 token。

```ts
// src/router/api-routes.ts 新增一条
pattern(/^\/api\/core\/(.*)$/, 'GET')  → coreProxy(ctx, 'GET')
pattern(/^\/api\/core\/(.*)$/, 'PUT')  → coreProxy(ctx, 'PUT')
```

浏览器永远只跟宿主同源，token 不进前端（沿用现有 `x-ra-token` 由 `access-token.ts` 注入的做法）。

**(b) 配置页加一个「核心服务」分组**（`src/web/client/fields.ts` 的 `CONFIG_GROUPS` 加一项）：

| 字段 | 含义 |
|---|---|
| `core.baseUrl` | 核心服务地址；留空 = 进程内本地模式 |
| `core.token` | 服务 token（写入后只回 `tokenSet`，明文不回落盘回显） |

（实施时省掉了 `core.mode`：地址为空即本地内嵌，非空即远程 HTTP；执行者 id 由宿主按运行时自动取 `local-<runtimeId>`。）

服务自己的配置（策略 / 路由 / 项目 / 绑定）不复制进宿主配置面板：
面板的「核心服务」分组里放**只读摘要 + 跳转链接**（`GET /api/core/config/*` 代理后展示），
编辑仍在服务侧做（服务侧自带一个极简管理页，或先用 `ra core config set` 命令行）。

> 这一条是刻意的取舍：**配置双写会漂**。宿主只保留「怎么连服务」这一组连接参数。

---

## 9. 决策层放哪

「root agent 的路由功能」里，唯一带模型的是**研判**。三种放置：

| 方案 | 做法 | 优点 | 代价 |
|---|---|---|---|
| A. 服务内置 Pi | `core-service` 直接依赖 Pi SDK | 服务开箱即用，零外部依赖 | 服务绑死一个 agent SDK，违反「内核纯粹」 |
| B. 决策者独立（**推荐**） | DecisionWorker 轮询服务领任务 | 服务零模型依赖；决策者可插拔（Python Agent / Orca BOT / LLM） | 决策与执行之间多一跳；决策者要能被服务看见 |
| C. 决策者回调服务 | 服务 POST 决策者的 `/decide` | 同步、直观 | 要求决策者有稳定地址（内网/本机才方便） |

**第一轮落地：方案 A 的轻量版**（服务内置研判，但不带 Agent SDK）。

1. `DecisionProvider` 是一个接口（`packages/core-service/src/decision/port.ts`），两个实现：
   - `HeuristicDecisionProvider`（默认）：任务信号 + 权限判定，纯规则、零外部依赖、零延迟；
   - `LlmDecisionProvider`：一次 OpenAI 兼容的 `/chat/completions` 调用，返回 JSON 结论；失败即 `unavailable`。
2. **不做**多轮工具调用、不做 Agent SDK 编排、不引入 JEV 之类的外部闭环流程 ——
   这类流程的复杂度换不来「内核干净」的收益，先用规则 + 一次模型调用覆盖主要场景。
3. 将来要换成外置决策者（Python Agent / Orca BOT），只需再实现一个 `DecisionProvider` 客户端，
   服务的其余部分不动 —— 决定「要不要接单、说什么」这件事始终留在服务里。

**两阶段决策流程**（服务内）：

```text
Gate（确定性，packages/core/src/policy.ts）
  ├─ ignore        → 丢弃，记 trigger:dropped
  ├─ reply-only    → 不开单，只回话
  └─ explicit/infer → 进研判
        └─ DecisionProvider.decide() → 结论
              ├─ accept     → 建工单 + 路由执行者 + 生成契约 + Outbox(开单回执)
              ├─ reply      → 只回话
              ├─ ignore     → 丢弃
              └─ unavailable→ 记 warn，按真实原因回话
```

项目或分支没定时不硬开单：服务先追问（`dispatch:awaiting-target`），
并把草稿存下来；下一条消息补齐项目后按草稿开单（`dispatch:draft-resolved`）。

**注意**：现在的普通成员决策层（`packages/core/src/decision.ts`）是**规则 + 模型答案**分离的：
spec 与 `routeVerdict` 是纯函数（留服务），模型给的概率答案是外部输入（走 DecisionWorker 或直接 provider）。
所以决策层可以有两种实现并存，不必二选一。

---

## 10. 分阶段落地

> 状态（第二轮实施后）：阶段 0、1、2 已落地；阶段 3 完成了「独立发布」的一半 ——
> `packages/core-service` 自带可执行入口 `ra-core`，可以脱离 router-agent 单独安装运行；
> 研判外置（DecisionWorker）与附件走服务存储仍未做。
> 落点：`packages/core-service`（含 Store / Engine / 研判 / 路由 / HTTP 出口 / HTTP 客户端）、
> `packages/core/src/protocol.ts`（契约）、`src/core-bridge/*`（三条桥接）、
> `src/cli/core-serve.ts`（`ra core serve`）、`src/web/client/fields.ts`（「核心服务」配置组）、
> `src/router/api-routes.ts`（`/api/core/*` 代理）。
> 决策外置、独立发布与附件走服务存储都还没做。

### 阶段 0 · 契约先行（不改行为）

- 新增 `packages/core/src/protocol.ts`：中立 DTO + `CoreClient` 接口（拆成 `MessageClient` / `TicketClient` /
  `OutboxClient` / `ExecutionClient` / `DecisionClient` / `ConfigClient`）+ 错误码。
- 新增 `packages/core/src/local-client.ts`：`LocalCoreClient` 包住现有 `Engine` + `Store`。
- 宿主内所有直接摸 `Engine` / `Store` 的地方改走 `CoreClient`：
  面板 API（`src/router/api-routes.ts`）、`ChannelIngress` 的 sink、`RouterService` 的读写、`ra` CLI。
- **验收**：`pnpm check` 全绿；对外行为零变化（用现有测试兜）。
- **价值**：从此「工单状态的唯一入口」= `CoreClient`。后面搬进服务只是换实现。

### 阶段 1 · 服务化（默认仍本地）

- 新增 `packages/core-service`：把 `src/store`、`src/core/engine.ts`、`src/core/effects.ts`、
  `src/router/{agent-loop,intake-flow,dispatch,decision-engine}.ts` 的**领域部分**搬进去（`git mv` 保历史）。
- 服务实现 `node:http` 路由；提供 `HttpCoreClient`。
- 宿主装配支持 `core.baseUrl`：空 = `LocalCoreClient`；非空 = `HttpCoreClient`。
- **验收**：同一份领域契约测试跑两种模式都绿（`LocalCoreClient` 与 `HttpCoreClient` 用同一套用例）。
- **回滚**：把 `core.baseUrl` 清空即回到本地模式。

### 阶段 2 · 三条桥接

- **Channel**：`ChannelBridge`（入站转发 + 出站轮询）。
- **Executor**：`ExecutorLoop` + 运行时配置新增 `executor` / `service` 字段。
- **WebUI**：`/api/core/*` 代理 + 配置页「核心服务」分组 + 工单页改读服务。
- **验收**：飞书消息 → 建单 → 本机 Claude Code 执行 → 回报 → 飞书收到进展，全链路可跑通；
  关掉宿主、只留服务时，工单状态与日志仍可查。

### 阶段 3 · 决策外置与独立化

- 研判包成 DecisionWorker（HTTP）；服务加决策队列。
- 服务独立发布（独立仓 / 独立 npm 包 / 容器），宿主只留 client + 桥接。
  **已做一半**：`@router-agent/core-service` 带 `bin: ra-core`，装上就能 `ra-core serve`；
  配置读服务自己的 `<home>/core.yaml`，与宿主的 `AppConfig` 无关（落点：
  `packages/core-service/src/{cli,serve,file-logger}.ts`）。
- 附件改走服务存储 + `GET /v1/attachments/:id`，支持跨机执行者。

---

## 11. 风险与对策

| 风险 | 影响 | 对策 |
|---|---|---|
| **准入中立化改错** | 老工单授权失效、消息被静默丢弃 | 保留 `allowedOpenIds → allowed` 同款两级回退；迁移期同时保留旧键并写迁移测试 |
| **服务看不到 runtime 活性** | 僵尸误判、工单卡在「进行中」 | 心跳协议 + 「未知 ≠ 僵尸」；心跳缺失只降级不阻塞 |
| **附件跨机不可达** | 图片/日志类工单无法执行 | 附件入库服务侧，`GET /v1/attachments/:id` 下载；执行者契约里给 URL 而非本机路径 |
| **双写状态漂移** | 面板与服务数据不一致 | 单一真相源：状态只在服务；宿主不落工单库 |
| **决策外置后时序变复杂** | 消息处理延迟、回复乱序 | 决策任务带幂等键与超时；超时按 `unavailable` 兜底并回真实原因 |
| **契约文本随服务版本漂** | 执行者拿到旧契约 | 契约带 `contractVersion`，执行者按版本兼容；服务侧保留旧版本渲染 |
| **迁移期双引擎并存** | 状态写两处 | 阶段 1 用 `core.baseUrl` 开关切换，二选一，不允许同时启用 |

---

## 12. 明确不做的事

- 不做「服务内置一个 Python Agent」——执行者是客户端，服务不内置任何执行实现。
- 不做「服务内置 Agent SDK 编排」——研判只用规则 + 一次模型调用（§9）。
- 不做跨机的工单锁/分布式事务——执行者用领单制 + 幂等键即可。
- 不做面板的远程页面嵌入——面板只做代理与只读摘要，编辑留在服务侧。
- 不改工单五阶段语义、不改 `ra report` 载荷格式（向后兼容即契约）。
- 不在这一期引入新的 HTTP 框架——沿用 `node:http` + 自研路由表，与现有代码一致。
