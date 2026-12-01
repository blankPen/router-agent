import { DatabaseSync } from 'node:sqlite'
import type {
  Assignment,
  Attachment,
  DecisionRecord,
  DispatchDraft,
  Input,
  Intake,
  IntakeReport,
  IntakeTurn,
  Mandate,
  Question,
  Report,
  SourceKind,
  Stage,
  Subscription,
  Ticket,
  Thread,
  Trigger,
  TriggerDisposition,
} from '@router-agent/core/model.js'
import type {
  EventExecution,
  EventPriority,
  EventRecord,
  EventStatus,
} from '@router-agent/core/event.js'
import { compareEventPriority, normalizeEventPriority, normalizeEventStatus } from '@router-agent/core/event.js'
import type { Policy } from '@router-agent/core/policy.js'
import type { ReplyBlock } from '@router-agent/core/reply.js'
import { normalizeStage, stageAliases } from '@router-agent/core/stage.js'
import type { MemoryChange, MemoryOwner, ReplyPreferences } from '../memory.js'
import type {
  Automation,
  AutomationDraft,
  AutomationRun,
  AutomationRunOutputs,
  AutomationRunPhase,
  AutomationRunStatus,
  AutomationState,
} from '@router-agent/core/automation.js'

/** sessionKey 迁移记录 ID；与手工执行的 SQL 文件保持一致。 */
export const SESSION_KEY_MIGRATION_ID = '2026-11-session-key-channel'

export interface SessionMigrationState {
  totalSessions: number
  totalResets: number
  pendingSessions: number
  pendingResets: number
  migratedSessions: number
  /** 既不是旧格式也不是新格式的 key；脚本不猜，列出来人工处理。 */
  anomalies: { table: 'chat_sessions' | 'chat_session_resets'; id: string; sessionKey: string }[]
  applied: boolean
}

export interface SessionMigrationResult {
  sessions: number
  resets: number
  skipped: boolean
}

export interface SessionMigrationVerifyResult {
  ok: boolean
  applied: boolean
  totalSessions: number
  pendingSessions: number
  pendingResets: number
  anomalies: number
}

export interface OutboxItem {
  id: string
  key: string
  channelKind: string
  channelId: string
  threadId: string
  text: string
  status: string
  attempts: number
  nextAt: string
  createdAt: string
  lastError?: string
  /** 触发这条回复的用户消息，回复成功后用于撤销回执表情。 */
  originMessageId?: string
  /** 结构化回复块；为空时按 `text` 的 Markdown / 纯文本渲染。 */
  blocks?: ReplyBlock[]
}

/** 执行者注册表里的一行：谁在跑活、能接什么标签的活。 */
export interface ExecutorRow {
  id: string
  labels: string[]
  runtimeId?: string
  maxConcurrency: number
  capabilities: Record<string, unknown>
  phase: string
  activeTickets: string[]
  lastActivityAt?: string
  lastSeenAt: string
  createdAt: string
  updatedAt: string
}

export interface EffectItem {

  id: string
  key: string
  kind: string
  payload: Record<string, unknown>
  status: string
  attempts: number
  nextAt: string
  createdAt: string
  lastError?: string
}

/** 一个会话（群/话题 + 人）当前的落盘 session。 */
export interface ChatSessionRecord {
  sessionKey: string
  chatId: string
  actorId: string
  threadId: string
  sessionFile: string
  sessionId: string
  soulVersion: string
  policyVersion: string
  createdAt: string
  lastUsedAt: string
  status: 'active' | 'superseded' | 'purged'
  resetAt: string | null
  resetBy: string | null
  purgedAt: string | null
}

export interface ChatSessionResetRecord {
  id: string
  sessionKey: string
  chatId: string
  actorId: string
  oldFile: string
  newFile: string
  actorName: string
  createdAt: string
}

export interface EnqueueOutbox {
  id: string
  key: string
  channelKind: string
  channelId: string
  threadId: string
  text: string
  now: string
  /** 用户消息 ID（不是话题根），用于回复后撤销回执表情。 */
  originMessageId?: string
  /** 结构化回复块；为空时只发 `text`。 */
  blocks?: ReplyBlock[]
}

export interface EnqueueEffect {
  id: string
  key: string
  kind: string
  payload: Record<string, unknown>
  now: string
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS policy (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  version TEXT NOT NULL,
  body TEXT NOT NULL
);

-- 一次性数据迁移记录；迁移只由人手动执行，不在启动时自动写库。
CREATE TABLE IF NOT EXISTS schema_migrations (
  id         TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  channel_id TEXT,
  external_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  chat_name TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  is_bot INTEGER NOT NULL,
  text TEXT NOT NULL,
  addressed TEXT NOT NULL,
  unaddressed_admitted INTEGER NOT NULL DEFAULT 0,
  media_only INTEGER NOT NULL DEFAULT 0,
  received_at TEXT NOT NULL,
  disposition TEXT NOT NULL,
  decision_id TEXT,
  raw TEXT,
  UNIQUE (source, external_id)
);
CREATE INDEX IF NOT EXISTS idx_triggers_pending ON triggers (disposition, received_at);

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  channel_id TEXT,
  root_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 线程的外部标识别名：话题 ID（omt_）、根消息 ID（om_）、消息自身 ID 都指向同一个 Thread。
-- 飞书不同客户端入口给不全字段，靠这张表把同一话题的消息收敛到同一条线程。
CREATE TABLE IF NOT EXISTS thread_aliases (
  source TEXT NOT NULL,
  alias TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (source, alias)
);
CREATE INDEX IF NOT EXISTS idx_thread_aliases_thread ON thread_aliases (thread_id);

CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY,
  trigger_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  decision TEXT NOT NULL,
  strength TEXT NOT NULL,
  reason TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  would_accept INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decisions_thread ON decisions (thread_id, created_at);

CREATE TABLE IF NOT EXISTS mandates (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  strength TEXT NOT NULL,
  scope TEXT NOT NULL,
  rules TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  source TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  source TEXT NOT NULL,
  channel_id TEXT,
  chat_id TEXT NOT NULL,
  mandate_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  repo TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  attachments TEXT NOT NULL DEFAULT '[]',
  request TEXT NOT NULL DEFAULT '',
  request_actor_name TEXT NOT NULL DEFAULT '',
  request_at TEXT NOT NULL DEFAULT '',
  pr_number INTEGER NOT NULL DEFAULT 0,
  pr_url TEXT NOT NULL DEFAULT '',
  pr_state TEXT NOT NULL DEFAULT 'none',
  conversation_id TEXT,
  project TEXT,
  executor_id TEXT,
  executor_labels TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  closed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_tickets_stage ON tickets (stage, created_at);

CREATE TABLE IF NOT EXISTS dispatch_drafts (
  chat_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  task TEXT NOT NULL,
  repo TEXT NOT NULL,
  branch TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, actor_id)
);

-- 需求识别（intake）：初筛后的疑似问题由分析引擎在这里沉淀多轮对话与结构化报告。
-- 只有管理员终审通过后才会走原有 Engine.decide() 生成正式工单。
CREATE TABLE IF NOT EXISTS intakes (
  id           TEXT PRIMARY KEY,
  thread_id    TEXT NOT NULL,
  chat_id      TEXT NOT NULL,
  actor_id     TEXT NOT NULL,
  actor_name   TEXT NOT NULL DEFAULT '',
  project      TEXT NOT NULL DEFAULT '',
  repo         TEXT NOT NULL DEFAULT '',
  branch       TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL,
  kind         TEXT NOT NULL,
  raw_text     TEXT NOT NULL,
  turns        TEXT NOT NULL DEFAULT '[]',
  report       TEXT,
  questions    INTEGER NOT NULL DEFAULT 0,
  ticket_id    TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_intakes_thread ON intakes (thread_id, actor_id, status);
CREATE INDEX IF NOT EXISTS idx_intakes_status ON intakes (status, updated_at);

CREATE TABLE IF NOT EXISTS user_memories (
  channel_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, actor_id, chat_id, key)
);

CREATE TABLE IF NOT EXISTS user_memory_changes (
  trigger_id TEXT PRIMARY KEY
);

-- 每次变更的顺序记录：重试一条旧命令时，靠它判断这条命令是否比当前值更新。
CREATE TABLE IF NOT EXISTS user_memory_revisions (
  channel_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  key TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel_id, actor_id, chat_id, key)
);

-- 会话复用：一个 session_key（群/话题 + 人）对应一个落盘的 Pi session。
-- 一个 key 会随着 /new 留下多行历史：active 是当前，superseded 等清理，purged 是已删文件。
CREATE TABLE IF NOT EXISTS chat_sessions (
  id             TEXT PRIMARY KEY,
  session_key    TEXT NOT NULL,
  chat_id        TEXT NOT NULL,
  actor_id       TEXT NOT NULL,
  thread_id      TEXT NOT NULL DEFAULT '',
  session_file   TEXT NOT NULL,
  session_id     TEXT NOT NULL,
  soul_version   TEXT NOT NULL DEFAULT '',
  policy_version TEXT NOT NULL DEFAULT '',
  created_at     TEXT NOT NULL,
  last_used_at   TEXT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'active',
  reset_at       TEXT,
  reset_by       TEXT,
  purged_at      TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_key ON chat_sessions (session_key, status);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_owner ON chat_sessions (chat_id, actor_id, status);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_status ON chat_sessions (status, reset_at);

CREATE TABLE IF NOT EXISTS chat_session_resets (
  id           TEXT PRIMARY KEY,
  session_key  TEXT NOT NULL,
  chat_id      TEXT NOT NULL,
  actor_id     TEXT NOT NULL,
  old_file     TEXT NOT NULL,
  new_file     TEXT NOT NULL,
  actor_name   TEXT NOT NULL,
  created_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_session_resets_key ON chat_session_resets (session_key, created_at);

CREATE TABLE IF NOT EXISTS assignments (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  runtime_id TEXT NOT NULL,
  executor_id TEXT,
  handle TEXT NOT NULL,
  workdir TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_assignments_ticket ON assignments (ticket_id, started_at);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  state TEXT NOT NULL,
  summary TEXT NOT NULL,
  human_action TEXT,
  pr_number INTEGER,
  pr_url TEXT,
  reply TEXT,
  deliverable TEXT,
  acked_inputs TEXT NOT NULL,
  at TEXT NOT NULL,
  UNIQUE (assignment_id, turn, at)
);
CREATE INDEX IF NOT EXISTS idx_reports_ticket ON reports (ticket_id, at);

CREATE TABLE IF NOT EXISTS inputs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  source_key TEXT,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  acked_at TEXT,
  UNIQUE (ticket_id, seq)
);

CREATE TABLE IF NOT EXISTS subscriptions (
  thread_id TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  context_only INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (thread_id, ticket_id)
);

CREATE TABLE IF NOT EXISTS attention (
  ticket_id TEXT PRIMARY KEY,
  question TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT
);

CREATE TABLE IF NOT EXISTS questions (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  turn INTEGER NOT NULL,
  prompt TEXT NOT NULL,
  options TEXT NOT NULL,
  multi INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  answer TEXT,
  operator_id TEXT,
  message_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  answered_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_questions_open ON questions (status, expires_at);

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  channel_kind TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_error TEXT,
  origin_message_id TEXT,
  blocks TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (status, next_at);

CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT PRIMARY KEY,
  channel_id TEXT,
  reaction_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- 执行者注册表：谁在跑活、能接什么标签的活、上次心跳是什么时候。
-- 服务只认这张表，不认任何具体的 agent CLI。
CREATE TABLE IF NOT EXISTS executors (
  id TEXT PRIMARY KEY,
  labels TEXT NOT NULL DEFAULT '[]',
  runtime_id TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  capabilities TEXT NOT NULL DEFAULT '{}',
  phase TEXT NOT NULL DEFAULT 'unknown',
  active_tickets TEXT NOT NULL DEFAULT '[]',
  last_activity_at TEXT,
  last_seen_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 游标表：一张无类型的 KV 表，承载 9 类结构不同的状态机（进展同步、派工失败、
-- 重新派工、中断恢复、关单提醒、主动巡检、PR 催办、僵尸治理、未 ack 提醒）。
-- 每一类的 key 字符串与 value 格式见 src/store/cursors.ts，业务代码不直接拼 key。
CREATE TABLE IF NOT EXISTS cursors (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS counters (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS effects (
  id TEXT PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_error TEXT
);
CREATE INDEX IF NOT EXISTS idx_effects_due ON effects (status, next_at);

-- 事件队列：多来源事件统一落库，等决策模型判定后再派工。
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  url TEXT,
  raw TEXT,
  context TEXT,
  received_at TEXT NOT NULL,
  status TEXT NOT NULL,
  execution TEXT NOT NULL DEFAULT 'none',
  priority TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT '',
  project TEXT,
  repo TEXT,
  branch TEXT,
  skill TEXT,
  needs_review INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  confidence REAL,
  basis TEXT,
  rule_id TEXT,
  ticket_id TEXT,
  trigger_id TEXT,
  decided_at TEXT,
  updated_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  UNIQUE (source_id, external_id)
);
CREATE INDEX IF NOT EXISTS idx_events_status ON events (status, received_at);
CREATE INDEX IF NOT EXISTS idx_events_priority ON events (priority, received_at);

-- 自动化执行记录：每次触发的耗时、状态、结果摘要与产出。
CREATE TABLE IF NOT EXISTS automation_runs (
  id            TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL,
  scheduled_at  TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  finished_at   TEXT,
  duration_ms   INTEGER,
  status        TEXT NOT NULL,
  summary       TEXT NOT NULL DEFAULT '',
  error         TEXT,
  phase         TEXT,
  outputs       TEXT NOT NULL DEFAULT '{}',
  manual        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_automation_runs_task ON automation_runs (automation_id, started_at);

-- 自动化调度状态：任务定义在配置文件里，运行状态（下次触发 / 上次结果）在这里。
CREATE TABLE IF NOT EXISTS automation_states (
  task_id      TEXT PRIMARY KEY,
  next_run_at  TEXT,
  last_run_at  TEXT,
  last_status  TEXT
);

-- 对话式创建的待确认草稿：面板确认前不写进正式任务配置。
CREATE TABLE IF NOT EXISTS automation_drafts (
  id          TEXT PRIMARY KEY,
  source      TEXT NOT NULL DEFAULT '',
  requester   TEXT NOT NULL DEFAULT '',
  text        TEXT NOT NULL,
  draft       TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pending',
  created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_automation_drafts_status ON automation_drafts (status, created_at);

-- 身份别名缓存：邮箱 / open_id 解析成 open_id 的结果。
-- 键里必须带 app_id：open_id 是「应用 × 用户」维度的，换个应用同一个人的 open_id 就变了，
-- 旧应用的缓存不能被新应用复用。
CREATE TABLE IF NOT EXISTS identity_aliases (
  app_id     TEXT NOT NULL,
  kind       TEXT NOT NULL,
  value      TEXT NOT NULL,
  open_id    TEXT NOT NULL,
  name       TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (app_id, kind, value)
);
`

type Row = Record<string, unknown>

/** SQLite 存储层。只负责读写，不做业务判断。 */
export class Store {
  /** 工单来源上下文缓存：群名与发起人不会变。 */
  private originCache = new Map<string, { chat: string; chatName: string; actor: string; actorName: string; actorType: 'user' | 'bot' } | null>()

  readonly db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec(SCHEMA)
    this.migrate()
  }

  /** 旧库补列：SQLite 的 CREATE TABLE IF NOT EXISTS 不会加新列。 */
  private migrate(): void {
    // 历史列名 backend_id 一次性改名为 runtime_id；迁移后不再引用旧名。
    const assignmentColumns = this.db.prepare('PRAGMA table_info(assignments)').all() as Row[]
    if (assignmentColumns.some(column => column.name === 'backend_id')
      && !assignmentColumns.some(column => column.name === 'runtime_id')) {
      this.db.exec('ALTER TABLE assignments RENAME COLUMN backend_id TO runtime_id')
    }
    const columns = this.db.prepare('PRAGMA table_info(outbox)').all() as Row[]
    if (!columns.some(column => column.name === 'origin_message_id')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN origin_message_id TEXT')
    }
    // 结构化回复：卡片 / 图片 / PR 对比不能只靠一列 Markdown 表达。
    if (!columns.some(column => column.name === 'blocks')) {
      this.db.exec('ALTER TABLE outbox ADD COLUMN blocks TEXT')
    }
    const reportColumns = this.db.prepare('PRAGMA table_info(reports)').all() as Row[]
    if (!reportColumns.some(column => column.name === 'deliverable')) {
      this.db.exec('ALTER TABLE reports ADD COLUMN deliverable TEXT')
    }
    if (!reportColumns.some(column => column.name === 'reply')) {
      this.db.exec('ALTER TABLE reports ADD COLUMN reply TEXT')
    }
    const reactionColumns = this.db.prepare('PRAGMA table_info(reactions)').all() as Row[]
    if (!reactionColumns.some(column => column.name === 'channel_id')) {
      this.db.exec('ALTER TABLE reactions ADD COLUMN channel_id TEXT')
    }
    const triggerColumns = this.db.prepare('PRAGMA table_info(triggers)').all() as Row[]
    if (!triggerColumns.some(column => column.name === 'media_only')) {
      this.db.exec('ALTER TABLE triggers ADD COLUMN media_only INTEGER NOT NULL DEFAULT 0')
    }
    if (!triggerColumns.some(column => column.name === 'unaddressed_admitted')) {
      this.db.exec('ALTER TABLE triggers ADD COLUMN unaddressed_admitted INTEGER NOT NULL DEFAULT 0')
    }
    if (!triggerColumns.some(column => column.name === 'channel_id')) {
      this.db.exec('ALTER TABLE triggers ADD COLUMN channel_id TEXT')
    }
    // 中立化：会话 id、归属项目与派工目标执行者。
    const ticketCols2 = this.db.prepare('PRAGMA table_info(tickets)').all() as Row[]
    if (!ticketCols2.some(column => column.name === 'conversation_id')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN conversation_id TEXT')
    }
    if (!ticketCols2.some(column => column.name === 'project')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN project TEXT')
    }
    if (!ticketCols2.some(column => column.name === 'executor_id')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN executor_id TEXT')
    }
    if (!ticketCols2.some(column => column.name === 'executor_labels')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN executor_labels TEXT NOT NULL DEFAULT '[]'")
    }
    const assignmentColumns2 = this.db.prepare('PRAGMA table_info(assignments)').all() as Row[]
    if (!assignmentColumns2.some(column => column.name === 'executor_id')) {
      this.db.exec('ALTER TABLE assignments ADD COLUMN executor_id TEXT')
    }
    const eventColumns = this.db.prepare('PRAGMA table_info(events)').all() as Row[]
    if (!eventColumns.some(column => column.name === 'context')) {
      this.db.exec('ALTER TABLE events ADD COLUMN context TEXT')
    }
    if (!eventColumns.some(column => column.name === 'rule_id')) {
      this.db.exec('ALTER TABLE events ADD COLUMN rule_id TEXT')
    }
    if (!eventColumns.some(column => column.name === 'rule_version')) {
      this.db.exec('ALTER TABLE events ADD COLUMN rule_version INTEGER')
    }
    // 旧版全局 prompt 已删除，prompt_version 不再有人写：把这一列从旧库里去掉。
    if (eventColumns.some(column => column.name === 'prompt_version')) {
      this.db.exec(`
        ALTER TABLE events RENAME TO events_legacy;
        CREATE TABLE events (
          id TEXT PRIMARY KEY,
          source_id TEXT NOT NULL,
          source_kind TEXT NOT NULL,
          external_id TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          url TEXT,
          raw TEXT,
          context TEXT,
          received_at TEXT NOT NULL,
          status TEXT NOT NULL,
          execution TEXT NOT NULL DEFAULT 'none',
          priority TEXT NOT NULL,
          event_type TEXT NOT NULL DEFAULT '',
          project TEXT,
          repo TEXT,
          branch TEXT,
          skill TEXT,
          needs_review INTEGER NOT NULL DEFAULT 0,
          reason TEXT,
          confidence REAL,
          basis TEXT,
          rule_id TEXT,
          rule_version INTEGER,
          ticket_id TEXT,
          trigger_id TEXT,
          decided_at TEXT,
          updated_at TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          UNIQUE (source_id, external_id)
        );
        INSERT INTO events
          (id, source_id, source_kind, external_id, title, body, url, raw, context, received_at, status, execution, priority,
           event_type, project, repo, branch, skill, needs_review, reason, confidence, basis, rule_id, rule_version, ticket_id,
           trigger_id, decided_at, updated_at, attempts, last_error)
          SELECT id, source_id, source_kind, external_id, title, body, url, raw, context, received_at, status, execution, priority,
           event_type, project, repo, branch, skill, needs_review, reason, confidence, basis, rule_id, rule_version, ticket_id,
           trigger_id, decided_at, updated_at, attempts, last_error FROM events_legacy;
        DROP TABLE events_legacy;
        CREATE INDEX IF NOT EXISTS idx_events_status ON events (status, received_at);
        CREATE INDEX IF NOT EXISTS idx_events_priority ON events (priority, received_at);
      `)
    }
    const threadColumns = this.db.prepare('PRAGMA table_info(threads)').all() as Row[]
    if (!threadColumns.some(column => column.name === 'channel_id')) {
      this.db.exec('ALTER TABLE threads ADD COLUMN channel_id TEXT')
    }
    // 待答问题加过期时间：过期后不再把工单钉在「已阻塞」，
    // 否则一条陈旧的待答问题能让工单永远停在 blocked（tk-85 评审 S-03）。
    const attentionColumns = this.db.prepare('PRAGMA table_info(attention)').all() as Row[]
    if (!attentionColumns.some(column => column.name === 'expires_at')) {
      this.db.exec('ALTER TABLE attention ADD COLUMN expires_at TEXT')
    }
    const ticketCols3 = this.db.prepare('PRAGMA table_info(tickets)').all() as Row[]
    if (!ticketCols3.some(column => column.name === 'repo')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN repo TEXT NOT NULL DEFAULT ''")
    }
    if (!ticketCols2.some(column => column.name === 'branch')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN branch TEXT NOT NULL DEFAULT ''")
    }
    if (!ticketCols2.some(column => column.name === 'attachments')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]'")
    }
    // 用户原始请求：派工时要把原话一起给 Worker，否则用户写下的口径会丢。
    if (!ticketCols2.some(column => column.name === 'request')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN request TEXT NOT NULL DEFAULT ''")
    }
    if (!ticketCols2.some(column => column.name === 'request_actor_name')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN request_actor_name TEXT NOT NULL DEFAULT ''")
    }
    if (!ticketCols2.some(column => column.name === 'request_at')) {
      this.db.exec("ALTER TABLE tickets ADD COLUMN request_at TEXT NOT NULL DEFAULT ''")
    }
    // 通道实例只在多通道时需要；历史飞书数据按 feishu 兜底，不回填避免写错别家实例。
    if (!ticketCols2.some(column => column.name === 'channel_id')) {
      this.db.exec('ALTER TABLE tickets ADD COLUMN channel_id TEXT')
    }
    const inputColumns = this.db.prepare('PRAGMA table_info(inputs)').all() as Row[]
    if (!inputColumns.some(column => column.name === 'source_key')) {
      this.db.exec('ALTER TABLE inputs ADD COLUMN source_key TEXT')
    }
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_inputs_source_key ON inputs (ticket_id, source_key)')
    // 派工草稿从「一个群一条」改成「一个群 + 一个人一条」：旧库需要重建主键。
    const draftColumns = this.db.prepare('PRAGMA table_info(dispatch_drafts)').all() as Row[]
    const actorPk = Number(draftColumns.find(column => column.name === 'actor_id')?.pk ?? 0)
    if (actorPk === 0) {
      this.db.exec(`
        ALTER TABLE dispatch_drafts RENAME TO dispatch_drafts_legacy;
        CREATE TABLE dispatch_drafts (
          chat_id TEXT NOT NULL,
          actor_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          task TEXT NOT NULL,
          repo TEXT NOT NULL,
          branch TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (chat_id, actor_id)
        );
        INSERT OR REPLACE INTO dispatch_drafts (chat_id, actor_id, thread_id, task, repo, branch, updated_at)
          SELECT chat_id, actor_id, thread_id, task, repo, branch, updated_at FROM dispatch_drafts_legacy;
        DROP TABLE dispatch_drafts_legacy;
      `)
    }
    // chat_sessions 早期版本用 session_key 做主键；改成 id 以保留 /new 后的历史文件。
    const sessionColumns = this.db.prepare('PRAGMA table_info(chat_sessions)').all() as Row[]
    if (sessionColumns.length > 0 && !sessionColumns.some(column => column.name === 'id')) {
      this.db.exec(`
        ALTER TABLE chat_sessions RENAME TO chat_sessions_legacy;
        CREATE TABLE chat_sessions (
          id             TEXT PRIMARY KEY,
          session_key    TEXT NOT NULL,
          chat_id        TEXT NOT NULL,
          actor_id       TEXT NOT NULL,
          thread_id      TEXT NOT NULL DEFAULT '',
          session_file   TEXT NOT NULL,
          session_id     TEXT NOT NULL,
          soul_version   TEXT NOT NULL DEFAULT '',
          policy_version TEXT NOT NULL DEFAULT '',
          created_at     TEXT NOT NULL,
          last_used_at   TEXT NOT NULL,
          status         TEXT NOT NULL DEFAULT 'active',
          reset_at       TEXT,
          reset_by       TEXT,
          purged_at      TEXT
        );
        INSERT INTO chat_sessions
          (id, session_key, chat_id, actor_id, thread_id, session_file, session_id, soul_version, policy_version, created_at, last_used_at, status, reset_at, reset_by, purged_at)
          SELECT session_key || ':' || session_id, session_key, chat_id, actor_id, thread_id, session_file, session_id, soul_version, policy_version, created_at, last_used_at, status, reset_at, reset_by, purged_at
          FROM chat_sessions_legacy;
        DROP TABLE chat_sessions_legacy;
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_key ON chat_sessions (session_key, status);
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_owner ON chat_sessions (chat_id, actor_id, status);
        CREATE INDEX IF NOT EXISTS idx_chat_sessions_status ON chat_sessions (status, reset_at);
      `)
    }
    // 执行记录的阶段列：让人在面板上看出这次执行卡在哪一步。
    const runColumns = this.db.prepare('PRAGMA table_info(automation_runs)').all() as Row[]
    if (runColumns.length > 0 && !runColumns.some(column => column.name === 'phase')) {
      this.db.exec('ALTER TABLE automation_runs ADD COLUMN phase TEXT')
    }
  }

  close(): void {
    this.db.close()
  }

  listUserMemories(owner: MemoryOwner, includeCrossChat = false): ReplyPreferences {
    const rows = this.db.prepare(`
      SELECT key, value FROM user_memories
      WHERE channel_id = ? AND actor_id = ? AND chat_id IN (?, ?)
      ORDER BY chat_id, key
    `).all(owner.channelId, owner.actorId, owner.chatId, includeCrossChat ? '' : owner.chatId)
    // 跨群记录的 chat_id 为空，排在群内记录前面。同名偏好以群内记录为准。
    return Object.fromEntries(rows.map(row => [String(row.key), String(row.value)])) as ReplyPreferences
  }

  /**
   * 应用一条偏好变更。返回 false 表示这条命令没有生效：
   * 要么已经处理过（同一 trigger 重放），要么比当前记录旧。
   */
  changeUserMemory(owner: MemoryOwner, change: MemoryChange, triggerId: string, now: string): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const receipt = this.db.prepare('INSERT INTO user_memory_changes (trigger_id) VALUES (?) ON CONFLICT(trigger_id) DO NOTHING').run(triggerId)
      let applied = false
      if (receipt.changes > 0) {
        const key = [owner.channelId, owner.actorId, owner.chatId, change.key] as const
        // 只应用比当前记录更新的命令：一条失败后重试的旧保存不能把更新的删除改回来。
        const current = this.db.prepare(`
          SELECT updated_at FROM user_memory_revisions
          WHERE channel_id = ? AND actor_id = ? AND chat_id = ? AND key = ?
        `).get(...key) as { updated_at: string } | undefined
        if (!current || current.updated_at <= now) {
          if (change.value === null) {
            this.db.prepare('DELETE FROM user_memories WHERE channel_id = ? AND actor_id = ? AND chat_id = ? AND key = ?')
              .run(...key)
          } else {
            this.db.prepare(`
              INSERT INTO user_memories (channel_id, actor_id, chat_id, key, value, updated_at) VALUES (?, ?, ?, ?, ?, ?)
              ON CONFLICT (channel_id, actor_id, chat_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
            `).run(...key, change.value, now)
          }
          // 删除也要留下顺序记录，否则更早的保存仍能把它改回来。
          this.db.prepare(`
            INSERT INTO user_memory_revisions (channel_id, actor_id, chat_id, key, updated_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (channel_id, actor_id, chat_id, key) DO UPDATE SET updated_at = excluded.updated_at
          `).run(...key, now)
          applied = true
        }
      }
      this.db.exec('COMMIT')
      return applied
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // SQLite 可能已经自动回滚，回滚失败不能盖掉真正的失败原因。
      }
      throw error
    }
  }

  // ---------- 策略 ----------

  setPolicy(policy: Policy): void {
    this.db.prepare('INSERT INTO policy (id, version, body) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET version = excluded.version, body = excluded.body')
      .run(policy.version, JSON.stringify(policy))
  }

  getPolicy(): Policy | null {
    const row = this.db.prepare('SELECT body FROM policy WHERE id = 1').get() as Row | undefined
    return row ? (JSON.parse(String(row.body)) as Policy) : null
  }

  // ---------- Trigger ----------

  insertTrigger(t: Trigger): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO triggers
      (id, source, channel_id, external_id, thread_id, chat_id, chat_name, actor_id, actor_name, is_bot, text, addressed, unaddressed_admitted, media_only, received_at, disposition, decision_id, raw)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.id, t.source, t.channelId ?? null, t.externalId, t.threadId, t.chatId, t.chatName, t.actorId, t.actorName, t.isBot ? 1 : 0,
        t.text, t.addressed, t.unaddressedAdmitted ? 1 : 0, t.mediaOnly ? 1 : 0, t.receivedAt, t.disposition, t.decisionId ?? null, t.raw === undefined ? null : JSON.stringify(t.raw))
    return Number(result.changes) > 0
  }

  getTrigger(id: string): Trigger | null {
    const row = this.db.prepare('SELECT * FROM triggers WHERE id = ?').get(id) as Row | undefined
    return row ? triggerFromRow(row) : null
  }

  listTriggers(): Trigger[] {
    return (this.db.prepare('SELECT * FROM triggers ORDER BY received_at').all() as Row[]).map(triggerFromRow)
  }

  listPendingTriggers(olderThan: string): Trigger[] {
    return (this.db.prepare("SELECT * FROM triggers WHERE disposition = 'pending' AND received_at <= ? ORDER BY received_at").all(olderThan) as Row[]).map(triggerFromRow)
  }

  /**
   * 原子领取一批待研判的 Trigger：把 pending 改成 evaluating 再返回，
   * 避免重叠的 tick 重复研判同一条消息。
   */
  claimPendingTriggers(olderThan: string, limit = 50): Trigger[] {
    const rows = this.db.prepare("SELECT * FROM triggers WHERE disposition = 'pending' AND received_at <= ? ORDER BY received_at LIMIT ?")
      .all(olderThan, limit) as Row[]
    const claim = this.db.prepare("UPDATE triggers SET disposition = 'evaluating' WHERE id = ? AND disposition = 'pending'")
    const claimed: Trigger[] = []
    for (const row of rows) {
      if (Number(claim.run(String(row.id)).changes) > 0) claimed.push(triggerFromRow(row))
    }
    return claimed
  }

  /** 进程重启时把中断在 evaluating 的 Trigger 放回队列。 */
  resetEvaluating(): number {
    return Number(this.db.prepare("UPDATE triggers SET disposition = 'pending' WHERE disposition = 'evaluating'").run().changes)
  }

  listTriggersByThread(threadId: string, limit = 50): Trigger[] {
    return (this.db.prepare('SELECT * FROM triggers WHERE thread_id = ? ORDER BY received_at DESC LIMIT ?').all(threadId, limit) as Row[]).map(triggerFromRow)
  }

  setTriggerDisposition(id: string, disposition: TriggerDisposition, decisionId?: string): void {
    this.db.prepare('UPDATE triggers SET disposition = ?, decision_id = ? WHERE id = ?').run(disposition, decisionId ?? null, id)
  }

  upsertThread(thread: { id: string; source: SourceKind; channelId?: string; rootId: string; chatId: string; createdAt: string }): void {
    this.db.prepare('INSERT OR IGNORE INTO threads (id, source, channel_id, root_id, chat_id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(thread.id, thread.source, thread.channelId ?? null, thread.rootId, thread.chatId, thread.createdAt)
  }

  // ---------- 事件队列 ----------

  /** 幂等写入一条事件；同一来源的同一 externalId 不会重复入库。 */
  insertEvent(event: EventRecord): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO events
      (id, source_id, source_kind, external_id, title, body, url, raw, context, received_at, status, execution, priority, event_type,
       project, repo, branch, skill, needs_review, reason, confidence, basis, rule_id, rule_version, ticket_id, trigger_id,
       decided_at, updated_at, attempts, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        event.id,
        event.sourceId,
        event.sourceKind,
        event.externalId,
        event.title,
        event.body,
        event.url ?? null,
        event.raw === undefined ? null : JSON.stringify(event.raw),
        event.context === undefined ? null : JSON.stringify(event.context),
        event.receivedAt,
        event.status,
        event.execution,
        event.priority,
        event.eventType,
        event.project ?? null,
        event.repo ?? null,
        event.branch ?? null,
        event.skill ?? null,
        event.needsReview ? 1 : 0,
        event.reason ?? null,
        event.confidence ?? null,
        event.basis ?? null,
        event.ruleId ?? null,
        event.ruleVersion ?? null,
        event.ticketId ?? null,
        event.triggerId ?? null,
        event.decidedAt ?? null,
        event.updatedAt,
        event.attempts,
        event.lastError ?? null,
      )
    return Number(result.changes) > 0
  }

  getEvent(id: string): EventRecord | null {
    const row = this.db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Row | undefined
    return row ? eventFromRow(row) : null
  }

  /**
   * 按来源与外部 id 查事件。
   *
   * 去重的唯一依据是 `(source_id, external_id)`：来源保证同一事件的 externalId 稳定不变，
   * 宿主据此判定「这条已经入过队」，不靠全表扫描猜。
   */
  getEventByExternalId(sourceId: string, externalId: string): EventRecord | null {
    const row = this.db.prepare('SELECT * FROM events WHERE source_id = ? AND external_id = ?').get(sourceId, externalId) as Row | undefined
    return row ? eventFromRow(row) : null
  }

  listEvents(filter: { status?: EventStatus; priority?: EventPriority; sourceId?: string; limit?: number } = {}): EventRecord[] {
    const clauses: string[] = []
    const params: string[] = []
    if (filter.status) {
      clauses.push('status = ?')
      params.push(filter.status)
    }
    if (filter.priority) {
      clauses.push('priority = ?')
      params.push(filter.priority)
    }
    if (filter.sourceId) {
      clauses.push('source_id = ?')
      params.push(filter.sourceId)
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const limit = filter.limit ?? 200
    const rows = (this.db.prepare(`SELECT * FROM events ${where} ORDER BY received_at DESC LIMIT ?`).all(...params, limit) as Row[])
    // 面板默认按优先级排：P0 在最前；同级按到达时间新的在前。
    return rows.map(eventFromRow).sort((a, b) => compareEventPriority(a.priority, b.priority) || b.receivedAt.localeCompare(a.receivedAt))
  }

  /** 按工单反查触发它的事件；事件开工通知用事件上下文补接收人线索。 */
  getEventByTicketId(ticketId: string): EventRecord | null {
    const row = this.db.prepare('SELECT * FROM events WHERE ticket_id = ? ORDER BY received_at DESC LIMIT 1').get(ticketId) as Row | undefined
    return row ? eventFromRow(row) : null
  }

  updateEvent(event: EventRecord): void {
    this.db.prepare(`UPDATE events SET title = ?, body = ?, url = ?, status = ?, execution = ?, priority = ?, event_type = ?,
      project = ?, repo = ?, branch = ?, skill = ?, needs_review = ?, reason = ?, confidence = ?, basis = ?, rule_id = ?,
      rule_version = ?, context = ?, ticket_id = ?, trigger_id = ?, decided_at = ?, updated_at = ?, attempts = ?, last_error = ? WHERE id = ?`)
      .run(
        event.title,
        event.body,
        event.url ?? null,
        event.status,
        event.execution,
        event.priority,
        event.eventType,
        event.project ?? null,
        event.repo ?? null,
        event.branch ?? null,
        event.skill ?? null,
        event.needsReview ? 1 : 0,
        event.reason ?? null,
        event.confidence ?? null,
        event.basis ?? null,
        event.ruleId ?? null,
        event.ruleVersion ?? null,
        event.context === undefined ? null : JSON.stringify(event.context),
        event.ticketId ?? null,
        event.triggerId ?? null,
        event.decidedAt ?? null,
        event.updatedAt,
        event.attempts,
        event.lastError ?? null,
        event.id,
      )
  }

  /**
   * 原子领取一批待判定事件：把 attempts 往上加并占住，避免重叠的 tick 重复判定。
   *
   * 只领「还没判定过」的（decided_at 为空）。已经判定过的事件在闸门处等窗口，
   * 不重新跑模型 —— 否则每轮 tick 都在为同一条事件付一次判定成本。
   */
  claimPendingEvents(limit = 20): EventRecord[] {
    const rows = (this.db.prepare("SELECT * FROM events WHERE status = 'pending' AND decided_at IS NULL ORDER BY received_at LIMIT ?").all(limit) as Row[])
    const claimed: EventRecord[] = []
    for (const row of rows) {
      const event = eventFromRow(row)
      const result = this.db.prepare("UPDATE events SET attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = 'pending' AND attempts = ?")
        .run(event.updatedAt, event.id, event.attempts)
      // 返回认领后的次数：调用方拿它写回时不能把计数覆盖回去。
      if (Number(result.changes) > 0) claimed.push({ ...event, attempts: event.attempts + 1 })
    }
    return claimed
  }

  /**
   * 统计给定时间之后**自动执行过**的事件条数（配额用）；sourceId 省略时统计全部来源。
   *
   * 配额管的是「每日自动执行条数」，所以只数开出过工单的事件，且按判定时间算，
   * 不按事件在来源侧的发生时间（received_at）——
   * 后者是 GitHub 上的历史时刻，新订阅一开就会把十几天前的存量算进今天，
   * 配额形同虚设。判定成无效或转人工的事件没开过工单，不占配额。
   */
  countDispatchedEventsSince(sourceId: string | null, since: string): number {
    const row = sourceId
      ? this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE source_id = ? AND ticket_id IS NOT NULL AND decided_at >= ?').get(sourceId, since) as Row | undefined
      : this.db.prepare('SELECT COUNT(*) AS n FROM events WHERE ticket_id IS NOT NULL AND decided_at >= ?').get(since) as Row | undefined
    return Number(row?.n ?? 0)
  }

  /** 按业务状态统计事件条数（面板统计卡用；不受列表 limit 影响）。 */
  countEventsByStatus(): Record<string, number> {
    const rows = this.db.prepare('SELECT status, COUNT(*) AS n FROM events GROUP BY status').all() as Row[]
    const out: Record<string, number> = { undecided: 0, pending: 0, review: 0, done: 0, invalid: 0 }
    for (const row of rows) out[String(row.status)] = Number(row.n ?? 0)
    return out
  }

  /** 按命中的规则与状态聚合事件条数；没有 rule_id 的事件不计入。 */
  countEventsByRule(): Record<string, Record<string, number>> {
    const rows = this.db.prepare(
      "SELECT rule_id, status, COUNT(*) AS n FROM events WHERE rule_id IS NOT NULL AND rule_id != '' GROUP BY rule_id, status",
    ).all() as Row[]
    const out: Record<string, Record<string, number>> = {}
    for (const row of rows) {
      const ruleId = String(row.rule_id)
      const stats = out[ruleId] ?? { pending: 0, review: 0, done: 0, invalid: 0 }
      stats[String(row.status)] = Number(row.n ?? 0)
      out[ruleId] = stats
    }
    return out
  }

  /**
   * 规则变更后重新激活未判定事件。
   *
   * eventTypes 为空数组表示没有具体规则可激活。
   */
  activateUndecidedEvents(eventTypes: string[], at = new Date().toISOString()): number {
    if (eventTypes.length === 0) return 0
    const result = this.db.prepare(
      `UPDATE events SET status = 'pending', execution = 'none', decided_at = NULL, updated_at = ?
       WHERE status = 'undecided' AND event_type IN (${eventTypes.map(() => '?').join(', ')})`,
    ).run(at, ...eventTypes)
    return Number(result.changes)
  }

  /**
   * 已判定但还没派出去的事件：等窗口或等配额放行。
   *
   * 只取「判定过、还没工单、没在审核中」的，顺延中的排在前面，先处理等最久的。
   */
  listDecidedUndispatched(limit = 20): EventRecord[] {
    const rows = (this.db.prepare(
      "SELECT * FROM events WHERE status = 'pending' AND decided_at IS NOT NULL AND ticket_id IS NULL ORDER BY received_at LIMIT ?",
    ).all(limit) as Row[])
    return rows.map(eventFromRow)
  }

  // ---------- 自动化 ----------

  /** 写入自动化调度状态。 */
  upsertAutomationState(state: AutomationState): void {
    this.db.prepare(`INSERT INTO automation_states (task_id, next_run_at, last_run_at, last_status)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        next_run_at = excluded.next_run_at, last_run_at = excluded.last_run_at, last_status = excluded.last_status`)
      .run(state.taskId, state.nextRunAt ?? null, state.lastRunAt ?? null, state.lastStatus ?? null)
  }

  getAutomationState(taskId: string): AutomationState | null {
    const row = this.db.prepare('SELECT * FROM automation_states WHERE task_id = ?').get(taskId) as Row | undefined
    if (!row) return null
    return {
      taskId: String(row.task_id),
      ...(row.next_run_at ? { nextRunAt: String(row.next_run_at) } : {}),
      ...(row.last_run_at ? { lastRunAt: String(row.last_run_at) } : {}),
      ...(row.last_status ? { lastStatus: String(row.last_status) as AutomationRunStatus } : {}),
    }
  }

  /** 列出全部自动化调度状态。 */
  listAutomationStates(): AutomationState[] {
    const rows = (this.db.prepare('SELECT * FROM automation_states').all() as Row[])
    return rows.map(row => ({
      taskId: String(row.task_id),
      ...(row.next_run_at ? { nextRunAt: String(row.next_run_at) } : {}),
      ...(row.last_run_at ? { lastRunAt: String(row.last_run_at) } : {}),
      ...(row.last_status ? { lastStatus: String(row.last_status) as AutomationRunStatus } : {}),
    }))
  }

  /** 写入一条执行记录。 */
  insertAutomationRun(run: AutomationRun): void {
    this.db.prepare(`INSERT INTO automation_runs
      (id, automation_id, scheduled_at, started_at, finished_at, duration_ms, status, summary, error, phase, outputs, manual)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        run.id,
        run.automationId,
        run.scheduledAt,
        run.startedAt,
        run.finishedAt ?? null,
        run.durationMs ?? null,
        run.status,
        run.summary,
        run.error ?? null,
        run.phase ?? null,
        JSON.stringify(run.outputs),
        run.manual ? 1 : 0,
      )
  }

  /** 更新执行记录：结束状态或执行中的阶段。 */
  updateAutomationRun(run: AutomationRun): void {
    this.db.prepare(`UPDATE automation_runs SET finished_at = ?, duration_ms = ?, status = ?, summary = ?,
      error = ?, phase = ?, outputs = ? WHERE id = ?`)
      .run(
        run.finishedAt ?? null,
        run.durationMs ?? null,
        run.status,
        run.summary,
        run.error ?? null,
        run.phase ?? null,
        JSON.stringify(run.outputs),
        run.id,
      )
  }

  /** 只更新执行中的阶段；不动摘要与状态（阶段频繁变，别把别的字段覆盖掉）。 */
  updateAutomationRunPhase(id: string, phase: AutomationRunPhase): void {
    this.db.prepare('UPDATE automation_runs SET phase = ? WHERE id = ?').run(phase, id)
  }

  /** 执行记录列表；可按任务过滤，按开始时间倒序。 */
  listAutomationRuns(filter: { automationId?: string; limit?: number } = {}): AutomationRun[] {
    const where = filter.automationId ? 'WHERE automation_id = ?' : ''
    const params = filter.automationId ? [filter.automationId] : []
    const rows = (this.db.prepare(
      `SELECT * FROM automation_runs ${where} ORDER BY started_at DESC LIMIT ?`,
    ).all(...params, filter.limit ?? 200) as Row[])
    return rows.map(automationRunFromRow)
  }

  getAutomationRun(id: string): AutomationRun | null {
    const row = this.db.prepare('SELECT * FROM automation_runs WHERE id = ?').get(id) as Row | undefined
    return row ? automationRunFromRow(row) : null
  }

  /**
   * 把还挂在「执行中」的旧记录收尾。
   *
   * 服务重启后，上一轮正在跑的自动化已经没人接手了：
   * 记录一直挂在「执行中」会让人以为它还在跑。
   */
  closeStaleAutomationRuns(reason: string, summary: string): number {
    const rows = this.db.prepare("SELECT id, started_at FROM automation_runs WHERE status = 'running'").all() as Row[]
    for (const row of rows) {
      const startedAt = String(row.started_at ?? '')
      const durationMs = startedAt ? Math.max(0, Date.now() - Date.parse(startedAt)) : 0
      this.db.prepare(`UPDATE automation_runs SET finished_at = ?, duration_ms = ?, status = ?, summary = ?,
        error = ?, phase = NULL WHERE id = ?`)
        .run(new Date().toISOString(), durationMs, 'failed', summary, reason, String(row.id))
    }
    return rows.length
  }

  /** 写入一条待确认草稿。 */
  insertAutomationDraft(draft: AutomationDraft): void {
    this.db.prepare(`INSERT INTO automation_drafts (id, source, requester, text, draft, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(
        draft.id,
        draft.source,
        draft.requester,
        draft.text,
        JSON.stringify(draft.draft),
        draft.status,
        draft.createdAt,
      )
  }

  /** 列出待确认草稿；默认只给 `pending`。 */
  listAutomationDrafts(status?: AutomationDraft['status']): AutomationDraft[] {
    const rows = (status
      ? this.db.prepare('SELECT * FROM automation_drafts WHERE status = ? ORDER BY created_at DESC').all(status)
      : this.db.prepare('SELECT * FROM automation_drafts ORDER BY created_at DESC').all()) as Row[]
    return rows.map(automationDraftFromRow)
  }

  /** 标记草稿已忽略 / 已转为正式任务。 */
  setAutomationDraftStatus(id: string, status: AutomationDraft['status']): boolean {
    const result = this.db.prepare('UPDATE automation_drafts SET status = ? WHERE id = ?').run(status, id)
    return result.changes > 0
  }

  // ---------- Thread alias ----------

  /** 登记一个外部标识到规范 Thread 的映射。先登记的优先，不覆盖已有映射。 */
  registerThreadAlias(input: { source: SourceKind; alias: string; threadId: string; createdAt: string }): void {
    const alias = input.alias.trim()
    if (!alias) return
    this.db.prepare('INSERT OR IGNORE INTO thread_aliases (source, alias, thread_id, created_at) VALUES (?, ?, ?, ?)')
      .run(input.source, alias, input.threadId, input.createdAt)
  }

  listThreadAliases(source: SourceKind, threadId: string): string[] {
    const rows = this.db
      .prepare('SELECT alias FROM thread_aliases WHERE source = ? AND thread_id = ? ORDER BY created_at, rowid')
      .all(source, threadId) as Row[]
    return rows.map(row => String(row.alias))
  }

  listThreads(source: SourceKind): Thread[] {
    const rows = this.db.prepare('SELECT * FROM threads WHERE source = ? ORDER BY created_at, rowid').all(source) as Row[]
    return rows.map(row => ({
      id: String(row.id),
      source: row.source as SourceKind,
      ...(row.channel_id ? { channelId: String(row.channel_id) } : {}),
      rootId: String(row.root_id),
      chatId: String(row.chat_id),
      createdAt: String(row.created_at),
    }))
  }

  /**
   * 别名回填清单：线程根还是消息 ID（om_）、并且还没登记话题 ID（omt_）别名的线程。
   * 这些线程需要回查一次话题 ID，否则「话题内直接回复」的消息依然匹配不上。
   */
  threadAliasBacklog(source: SourceKind): Thread[] {
    return this.listThreads(source).filter(thread => {
      if (thread.rootId.startsWith('omt_')) return false
      const aliases = this.listThreadAliases(source, thread.id)
      return !aliases.some(alias => alias.startsWith('omt_'))
    })
  }

  /**
   * 把一条消息携带的线程标识解析成规范 Thread ID。
   *
   * 命中已有别名就复用那条线程；否则以 canonicalId 建新线程，并把全部标识登记为别名。
   * 这样「话题 ID / 根消息 ID / 消息自身 ID」任意一个到场，都能落回同一个 Thread。
   */
  resolveThread(input: { source: SourceKind; channelId?: string; chatId: string; keys: string[]; canonicalId: string; createdAt: string }): { threadId: string; created: boolean } {
    const keys = [...new Set(input.keys.map(key => key.trim()).filter(Boolean))]
    // 按传入顺序逐个查：keys 的先后就是权威性顺序（话题 ID > 根消息 ID > 消息自身 ID）。
    // 不能用 ORDER BY created_at——历史误拆的线程会用自己的 message_id 当根，登记得更早，
    // 那样「话题内直发」的消息会被拉回那条孤立的旧线程。
    for (const key of keys) {
      const row = this.db
        .prepare('SELECT thread_id FROM thread_aliases WHERE source = ? AND alias = ?')
        .get(input.source, key) as Row | undefined
      if (row) return { threadId: String(row.thread_id), created: false }
    }
    this.upsertThread({
      id: input.canonicalId,
      source: input.source,
      ...(input.channelId ? { channelId: input.channelId } : {}),
      rootId: keys[0] ?? input.canonicalId.split(':').at(-1) ?? input.canonicalId,
      chatId: input.chatId,
      createdAt: input.createdAt,
    })
    for (const alias of keys) {
      this.registerThreadAlias({ source: input.source, alias, threadId: input.canonicalId, createdAt: input.createdAt })
    }
    return { threadId: input.canonicalId, created: true }
  }

  /**
   * 只读：按外部标识反查规范 Thread ID；没有登记过别名时返回 null。
   *
   * 与 resolveThread 的区别：不创建线程、不写别名表，只做查询。
   */
  findThreadIdByAlias(source: SourceKind, alias: string): string | null {
    const key = alias.trim()
    if (!key) return null
    const row = this.db
      .prepare('SELECT thread_id FROM thread_aliases WHERE source = ? AND alias = ?')
      .get(source, key) as Row | undefined
    return row ? String(row.thread_id) : null
  }

  /**
   * 只读：这些线程标识里，是否有任意一个命中「在办工单」的订阅。
   *
   * 用于判断「这个话题是不是已绑定工单」：工单订阅的是规范 Thread ID，
   * 消息带的是话题 / 根消息 / 消息自身的标识，要靠别名表换算。
   * 已关闭（stage=done）的工单不算绑定。
   */
  hasLiveTicketForThreadKeys(source: SourceKind, keys: string[]): boolean {
    for (const key of keys) {
      const threadId = this.findThreadIdByAlias(source, key)
      if (!threadId) continue
      for (const sub of this.listSubscriptions(threadId)) {
        const ticket = this.getTicket(sub.ticketId)
        if (ticket && ticket.stage !== 'done') return true
      }
    }
    return false
  }

  // ---------- Decision ----------

  insertDecision(d: DecisionRecord): void {
    this.db.prepare(`INSERT INTO decisions (id, trigger_id, thread_id, decision, strength, reason, policy_version, would_accept, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(d.id, d.triggerId, d.threadId, d.decision, d.strength, d.reason, d.policyVersion, d.wouldAccept ? 1 : 0, d.createdAt)
  }

  getDecision(id: string): DecisionRecord | null {
    const row = this.db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Row | undefined
    if (!row) return null
    return {
      id: String(row.id),
      triggerId: String(row.trigger_id),
      threadId: String(row.thread_id),
      decision: row.decision as DecisionRecord['decision'],
      strength: row.strength as DecisionRecord['strength'],
      reason: String(row.reason),
      policyVersion: String(row.policy_version),
      wouldAccept: Number(row.would_accept) === 1,
      createdAt: String(row.created_at),
    }
  }

  // ---------- Ticket / Mandate ----------

  insertTicket(t: Ticket): void {
    this.db.prepare(`INSERT INTO tickets (id, title, thread_id, source, channel_id, chat_id, mandate_id, stage, repo, branch, attachments, request, request_actor_name, request_at, pr_number, pr_url, pr_state, conversation_id, project, executor_id, executor_labels, created_at, updated_at, closed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(t.id, t.title, t.threadId, t.source, t.channelId ?? null, t.chatId, t.mandateId, t.stage, t.repo, t.branch, JSON.stringify(t.attachments ?? []), t.request ?? '', t.requestActorName ?? '', t.requestAt ?? '', t.prNumber, t.prUrl, t.prState, t.conversationId ?? t.chatId, t.project ?? null, t.executor?.id ?? null, JSON.stringify(t.executor?.labels ?? []), t.createdAt, t.updatedAt, t.closedAt ?? null)
  }

  updateTicket(t: Ticket): void {
    this.db.prepare(`UPDATE tickets SET title = ?, stage = ?, repo = ?, branch = ?, attachments = ?, pr_number = ?, pr_url = ?, pr_state = ?, conversation_id = ?, project = ?, executor_id = ?, executor_labels = ?, updated_at = ?, closed_at = ? WHERE id = ?`)
      .run(t.title, t.stage, t.repo, t.branch, JSON.stringify(t.attachments ?? []), t.prNumber, t.prUrl, t.prState, t.conversationId ?? t.chatId, t.project ?? null, t.executor?.id ?? null, JSON.stringify(t.executor?.labels ?? []), t.updatedAt, t.closedAt ?? null, t.id)
  }

  /**
   * 把事件工单从原来的事件线程迁到真实的私聊话题。
   *
   * 工单来源仍是 `event:*`（判定与审计不变），只换会话落点：
   * 话题、群、授权人、线程别名与订阅一起改写，后续出站才不会再回落到通知群。
   */
  bindTicketThread(input: {
    ticketId: string
    threadId: string
    chatId: string
    channelId: string
    threadSource: SourceKind
    actorId: string
    actorName: string
    aliases: string[]
    createdAt: string
  }): void {
    const ticket = this.getTicket(input.ticketId)
    if (!ticket) return
    const rootId = input.threadId.split(':').at(-1) || input.threadId
    this.upsertThread({
      id: input.threadId,
      source: input.threadSource,
      channelId: input.channelId,
      rootId,
      chatId: input.chatId,
      createdAt: input.createdAt,
    })
    for (const alias of input.aliases) {
      this.registerThreadAlias({ source: input.threadSource, alias, threadId: input.threadId, createdAt: input.createdAt })
    }
    this.db.prepare('UPDATE tickets SET thread_id = ?, chat_id = ?, channel_id = ?, updated_at = ? WHERE id = ?')
      .run(input.threadId, input.chatId, input.channelId, input.createdAt, input.ticketId)
    this.db.prepare('UPDATE mandates SET chat_id = ?, thread_id = ?, actor_id = ?, actor_name = ? WHERE ticket_id = ?')
      .run(input.chatId, input.threadId, input.actorId, input.actorName, input.ticketId)
    if (ticket.threadId !== input.threadId) this.unsubscribe(ticket.threadId, input.ticketId)
    this.subscribe({ threadId: input.threadId, ticketId: input.ticketId, contextOnly: false, createdAt: input.createdAt })
    this.originCache.delete(input.ticketId)
  }

  getTicket(id: string): Ticket | null {
    const row = this.db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as Row | undefined
    return row ? ticketFromRow(row) : null
  }

  listTickets(filter: { stage?: Stage; limit?: number; conversationId?: string; executorId?: string; project?: string } = {}): Ticket[] {
    const limit = filter.limit ?? 200
    const conditions: string[] = []
    const params: (string | number | null)[] = []
    if (filter.stage) {
      // 查询参数可能来自旧脚本 / 旧文档（如 --stage accepted），先归一化再加旧别名。
      const normalized = normalizeStage(filter.stage)
      const aliases = normalized ? stageAliases(normalized) : [String(filter.stage)]
      conditions.push(`stage IN (${aliases.map(() => '?').join(', ')})`)
      params.push(...aliases)
    }
    if (filter.conversationId) {
      conditions.push('conversation_id = ?')
      params.push(filter.conversationId)
    }
    if (filter.executorId) {
      conditions.push('executor_id = ?')
      params.push(filter.executorId)
    }
    if (filter.project) {
      conditions.push('project = ?')
      params.push(filter.project)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    params.push(limit)
    return (this.db.prepare(`SELECT * FROM tickets ${where} ORDER BY created_at DESC LIMIT ?`).all(...params) as Row[]).map(ticketFromRow)
  }

  /** 待派工的工单：已接单但还没有任何派工记录。执行者领单只看这一批。 */
  listUnassignedTickets(limit = 50): Ticket[] {
    return (this.db.prepare(`SELECT t.* FROM tickets t
      WHERE t.stage = 'todo' AND NOT EXISTS (SELECT 1 FROM assignments a WHERE a.ticket_id = t.id)
      ORDER BY t.created_at LIMIT ?`).all(limit) as Row[]).map(ticketFromRow)
  }

  listOpenTickets(): Ticket[] {
    // 'closed' 是迁移前的旧终态值；读侧先兼容，避免部署后旧单被当成在办工单。
    return (this.db.prepare("SELECT * FROM tickets WHERE stage NOT IN ('done', 'closed') ORDER BY created_at").all() as Row[]).map(ticketFromRow)
  }

  /** 在办工单数：开单侧闸门用，避免一次批量事件开出过多工单。 */
  countOpenTickets(): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM tickets WHERE stage NOT IN ('done', 'closed')").get() as Row | undefined
    return Number(row?.n ?? 0)
  }

  // ---------- 派工草稿（多项目 / 多分支补齐） ----------

  saveDispatchDraft(draft: DispatchDraft): void {
    this.db.prepare(`INSERT INTO dispatch_drafts (chat_id, actor_id, thread_id, task, repo, branch, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, actor_id) DO UPDATE SET thread_id = excluded.thread_id,
        task = excluded.task, repo = excluded.repo, branch = excluded.branch, updated_at = excluded.updated_at`)
      .run(draft.chatId, draft.actorId, draft.threadId, draft.task, draft.repo, draft.branch, draft.updatedAt)
  }

  getDispatchDraft(chatId: string, actorId: string): DispatchDraft | null {
    const row = this.db.prepare('SELECT * FROM dispatch_drafts WHERE chat_id = ? AND actor_id = ?').get(chatId, actorId) as Row | undefined
    if (!row) return null
    return {
      chatId: String(row.chat_id),
      threadId: String(row.thread_id),
      actorId: String(row.actor_id),
      task: String(row.task),
      repo: String(row.repo),
      branch: String(row.branch),
      updatedAt: String(row.updated_at),
    }
  }

  clearDispatchDraft(chatId: string, actorId: string): void {
    this.db.prepare('DELETE FROM dispatch_drafts WHERE chat_id = ? AND actor_id = ?').run(chatId, actorId)
  }

  // ---------- 需求识别（intake） ----------

  insertIntake(intake: Intake): void {
    this.db.prepare(`INSERT INTO intakes (id, thread_id, chat_id, actor_id, actor_name, project, repo, branch, status, kind, raw_text, turns, report, questions, ticket_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        intake.id,
        intake.threadId,
        intake.chatId,
        intake.actorId,
        intake.actorName,
        intake.project,
        intake.repo,
        intake.branch,
        intake.status,
        intake.kind,
        intake.rawText,
        JSON.stringify(intake.turns),
        intake.report ? JSON.stringify(intake.report) : null,
        intake.questions,
        intake.ticketId ?? null,
        intake.createdAt,
        intake.updatedAt,
      )
  }

  updateIntake(intake: Intake): void {
    this.db.prepare(`UPDATE intakes SET project = ?, repo = ?, branch = ?, status = ?, kind = ?, raw_text = ?, turns = ?, report = ?, questions = ?, ticket_id = ?, updated_at = ? WHERE id = ?`)
      .run(
        intake.project,
        intake.repo,
        intake.branch,
        intake.status,
        intake.kind,
        intake.rawText,
        JSON.stringify(intake.turns),
        intake.report ? JSON.stringify(intake.report) : null,
        intake.questions,
        intake.ticketId ?? null,
        intake.updatedAt,
        intake.id,
      )
  }

  getIntake(id: string): Intake | null {
    const row = this.db.prepare('SELECT * FROM intakes WHERE id = ?').get(id) as Row | undefined
    return row ? intakeFromRow(row) : null
  }

  /** 找一条仍在进行（clarifying / ready）的 intake：同群 + 同人 + 同话题只允许一条。 */
  activeIntake(threadId: string, actorId: string): Intake | null {
    const row = this.db.prepare("SELECT * FROM intakes WHERE thread_id = ? AND actor_id = ? AND status IN ('clarifying', 'ready') ORDER BY updated_at DESC LIMIT 1")
      .get(threadId, actorId) as Row | undefined
    return row ? intakeFromRow(row) : null
  }

  /** 按群 + 人查最近一条 intake，不限制状态；用于「管理员终审通过后查原单」。 */
  latestIntakeByThread(threadId: string, actorId?: string): Intake | null {
    const row = actorId
      ? this.db.prepare('SELECT * FROM intakes WHERE thread_id = ? AND actor_id = ? ORDER BY updated_at DESC LIMIT 1').get(threadId, actorId) as Row | undefined
      : this.db.prepare('SELECT * FROM intakes WHERE thread_id = ? ORDER BY updated_at DESC LIMIT 1').get(threadId) as Row | undefined
    return row ? intakeFromRow(row) : null
  }

  /** 按话题取待终审（ready）的那条 intake；没有就返回 null。 */
  readyIntakeByThread(threadId: string): Intake | null {
    const row = this.db.prepare("SELECT * FROM intakes WHERE thread_id = ? AND status = 'ready' ORDER BY updated_at DESC LIMIT 1")
      .get(threadId) as Row | undefined
    return row ? intakeFromRow(row) : null
  }

  /**
   * 按需求单号反查已生成的工单。
   *
   * 终审流程里「建工单」和「回写需求单」是两步，中间崩溃会留下已建单但没回写的需求单；
   * 重试时按需求单号找到那张工单并复用，避免建出第二张重复工单。
   */
  ticketByIntakeRef(intakeId: string): Ticket | null {
    const marker = `需求单：${intakeId}`
    for (const ticket of this.listTickets()) {
      const mandate = this.getMandate(ticket.mandateId)
      if (mandate?.scope.includes(marker)) return ticket
    }
    return null
  }

  /** 按工单号反查 intake：终审通过后用于把工单与原需求单关联。 */
  intakeByTicket(ticketId: string): Intake | null {
    const row = this.db.prepare('SELECT * FROM intakes WHERE ticket_id = ? ORDER BY updated_at DESC LIMIT 1').get(ticketId) as Row | undefined
    return row ? intakeFromRow(row) : null
  }

  // ---------- 会话 key 迁移（只由 ra migrate sessions 手动触发） ----------

  /** 迁移记录 ID；与 scripts/migrations 下的 SQL 文件保持一致。 */
  static readonly SESSION_KEY_MIGRATION_ID = SESSION_KEY_MIGRATION_ID

  hasSessionKeyMigration(): boolean {
    const row = this.db.prepare('SELECT id FROM schema_migrations WHERE id = ?').get(SESSION_KEY_MIGRATION_ID) as Row | undefined
    return Boolean(row)
  }

  /** 启动检测：存在旧格式 key 且迁移未执行时，返回待迁移数量。 */
  legacySessionKeyCount(): number {
    return this.countWhere('chat_sessions', "session_key LIKE 'chat:%' AND session_key NOT LIKE 'channel:%'")
  }

  /** dry-run 用的只读快照。 */
  sessionMigrationState(): SessionMigrationState {
    const anomalies: SessionMigrationState['anomalies'] = []
    for (const table of ['chat_sessions', 'chat_session_resets'] as const) {
      const rows = this.db.prepare(
        `SELECT id, session_key FROM ${table}
         WHERE session_key NOT LIKE 'chat:%' AND session_key NOT LIKE 'channel:%'
         ORDER BY created_at LIMIT 50`,
      ).all() as Row[]
      for (const row of rows) {
        anomalies.push({ table, id: String(row.id), sessionKey: String(row.session_key) })
      }
    }
    return {
      totalSessions: this.countWhere('chat_sessions'),
      totalResets: this.countWhere('chat_session_resets'),
      pendingSessions: this.legacySessionKeyCount(),
      pendingResets: this.countWhere('chat_session_resets', "session_key LIKE 'chat:%' AND session_key NOT LIKE 'channel:%'"),
      migratedSessions: this.countWhere('chat_sessions', "session_key LIKE 'channel:%'"),
      anomalies,
      applied: this.hasSessionKeyMigration(),
    }
  }

  /**
   * 执行迁移：只给 `session_key LIKE 'chat:%'` 的行加 `channel:feishu:` 前缀。
   *
   * - 幂等：已有迁移记录直接返回 skipped；
   * - 事务：任一步失败整体回滚；
   * - 异常 key 不动，交由人确认。
   */
  applySessionKeyMigration(now: string): SessionMigrationResult {
    if (this.hasSessionKeyMigration()) return { sessions: 0, resets: 0, skipped: true }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const sessions = this.db.prepare(
        `UPDATE chat_sessions
         SET id = 'channel:feishu:' || id,
             session_key = 'channel:feishu:' || session_key
         WHERE session_key LIKE 'chat:%' AND session_key NOT LIKE 'channel:%'`,
      ).run()
      const resets = this.db.prepare(
        `UPDATE chat_session_resets
         SET id = 'channel:feishu:' || id,
             session_key = 'channel:feishu:' || session_key
         WHERE session_key LIKE 'chat:%' AND session_key NOT LIKE 'channel:%'`,
      ).run()
      this.db.prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(SESSION_KEY_MIGRATION_ID, now)
      this.db.exec('COMMIT')
      return { sessions: Number(sessions.changes), resets: Number(resets.changes), skipped: false }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** 迁移后校验；只读。 */
  verifySessionKeyMigration(): SessionMigrationVerifyResult {
    const state = this.sessionMigrationState()
    return {
      ok: state.pendingSessions === 0 && state.pendingResets === 0 && state.anomalies.length === 0,
      applied: state.applied,
      totalSessions: state.totalSessions,
      pendingSessions: state.pendingSessions,
      pendingResets: state.pendingResets,
      anomalies: state.anomalies.length,
    }
  }

  private countWhere(table: 'chat_sessions' | 'chat_session_resets', where = '1 = 1'): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`).get() as Row | undefined
    return Number(row?.n ?? 0)
  }

  // ---------- 会话复用（chat + 人） ----------

  getChatSession(sessionKey: string): ChatSessionRecord | null {
    const row = this.db.prepare("SELECT * FROM chat_sessions WHERE session_key = ? AND status = 'active' ORDER BY created_at DESC LIMIT 1")
      .get(sessionKey) as Row | undefined
    return row ? chatSessionFromRow(row) : null
  }

  getChatSessionByFile(sessionFile: string): ChatSessionRecord | null {
    const row = this.db.prepare('SELECT * FROM chat_sessions WHERE session_file = ? ORDER BY created_at DESC LIMIT 1')
      .get(sessionFile) as Row | undefined
    return row ? chatSessionFromRow(row) : null
  }

  upsertChatSession(record: ChatSessionRecord): void {
    const id = `${record.sessionKey}:${record.sessionId || record.sessionFile}`
    this.db.prepare(`INSERT INTO chat_sessions
      (id, session_key, chat_id, actor_id, thread_id, session_file, session_id, soul_version, policy_version, created_at, last_used_at, status, reset_at, reset_by, purged_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        session_file = excluded.session_file,
        session_id = excluded.session_id,
        soul_version = excluded.soul_version,
        policy_version = excluded.policy_version,
        last_used_at = excluded.last_used_at,
        status = excluded.status,
        reset_at = excluded.reset_at,
        reset_by = excluded.reset_by,
        purged_at = excluded.purged_at`)
      .run(
        id, record.sessionKey, record.chatId, record.actorId, record.threadId, record.sessionFile, record.sessionId,
        record.soulVersion, record.policyVersion, record.createdAt, record.lastUsedAt, record.status,
        record.resetAt, record.resetBy, record.purgedAt,
      )
  }

  touchChatSession(sessionKey: string, at: string): void {
    this.db.prepare("UPDATE chat_sessions SET last_used_at = ? WHERE session_key = ? AND status = 'active'").run(at, sessionKey)
  }

  markChatSessionSuperseded(sessionKey: string, at: string, by: string): void {
    this.db.prepare("UPDATE chat_sessions SET status = 'superseded', reset_at = ?, reset_by = ? WHERE session_key = ? AND status = 'active'")
      .run(at, by, sessionKey)
  }

  listSupersededChatSessions(before: string): ChatSessionRecord[] {
    return (this.db.prepare("SELECT * FROM chat_sessions WHERE status = 'superseded' AND reset_at IS NOT NULL AND reset_at <= ? ORDER BY reset_at")
      .all(before) as Row[]).map(chatSessionFromRow)
  }

  markChatSessionPurged(sessionFile: string, at: string): void {
    this.db.prepare("UPDATE chat_sessions SET status = 'purged', purged_at = ? WHERE session_file = ? AND status = 'superseded'")
      .run(at, sessionFile)
  }

  insertChatSessionReset(reset: ChatSessionResetRecord): void {
    this.db.prepare(`INSERT OR IGNORE INTO chat_session_resets (id, session_key, chat_id, actor_id, old_file, new_file, actor_name, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(reset.id, reset.sessionKey, reset.chatId, reset.actorId, reset.oldFile, reset.newFile, reset.actorName, reset.createdAt)
  }

  insertMandate(m: Mandate): void {
    this.db.prepare(`INSERT INTO mandates (id, ticket_id, policy_version, strength, scope, rules, actor_id, actor_name, source, chat_id, thread_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(m.id, m.ticketId, m.policyVersion, m.strength, m.scope, JSON.stringify(m.rules), m.actorId, m.actorName, m.source, m.chatId, m.threadId, m.createdAt)
  }

  getMandate(id: string): Mandate | null {
    const row = this.db.prepare('SELECT * FROM mandates WHERE id = ?').get(id) as Row | undefined
    if (!row) return null
    return {
      id: String(row.id),
      ticketId: String(row.ticket_id),
      policyVersion: String(row.policy_version),
      strength: row.strength as Mandate['strength'],
      scope: String(row.scope),
      rules: JSON.parse(String(row.rules)) as string[],
      actorId: String(row.actor_id),
      actorName: String(row.actor_name),
      source: row.source as SourceKind,
      chatId: String(row.chat_id),
      threadId: String(row.thread_id),
      createdAt: String(row.created_at),
    }
  }

  /**
   * 工单来源的上下文：群、群名、发起人、发起人类型。
   *
   * 工单表里只有 chat_id，群名与「是用户还是机器人」都在来源消息上；
   * 工单日志要能回答「这是哪个群、谁提的需求」，只能从这里回捞。
   */
  ticketOrigin(ticketId: string): {
    chat: string
    chatName: string
    actor: string
    actorName: string
    actorType: 'user' | 'bot'
  } | null {
    // 群与发起人不会变，查一次就缓存住；日志写得勤，不该每行都回查库。
    const cached = this.originCache.get(ticketId)
    if (cached !== undefined) return cached
    const origin = this.readTicketOrigin(ticketId)
    if (this.originCache.size > 500) this.originCache.clear()
    this.originCache.set(ticketId, origin)
    return origin
  }

  private readTicketOrigin(ticketId: string): {
    chat: string
    chatName: string
    actor: string
    actorName: string
    actorType: 'user' | 'bot'
  } | null {
    const ticket = this.getTicket(ticketId)
    if (!ticket) return null
    const mandate = this.getMandate(ticket.mandateId)
    const source = this.db
      .prepare('SELECT chat_id, chat_name, actor_id, actor_name, is_bot FROM triggers WHERE thread_id = ? ORDER BY received_at ASC LIMIT 1')
      .get(ticket.threadId) as Row | undefined
    const chat = mandate?.chatId || ticket.chatId || String(source?.chat_id ?? '')
    return {
      chat,
      chatName: String(source?.chat_name ?? ''),
      // 授权人优先：工单可能由管理员指派给别人，那个人才是这条链路的负责人。
      actor: mandate?.actorId || String(source?.actor_id ?? ''),
      actorName: mandate?.actorName || String(source?.actor_name ?? ''),
      actorType: source?.is_bot ? 'bot' : 'user',
    }
  }

  /**
   * 工单日志上下文：群、群名、发起人、发起人类型、运行时。
   *
   * 日志行要能直接回答「哪个群、谁提的、哪个运行时在动」，
   * 所以这里把工单能查到的维度一次性拼齐。
   */
  ticketLogContext(ticketId: string): Record<string, unknown> {
    const origin = this.ticketOrigin(ticketId)
    const runtime = this.latestAssignment(ticketId)?.runtimeId ?? ''
    return {
      ...(origin?.chat ? { chat: origin.chat } : {}),
      ...(origin?.chatName ? { chatName: origin.chatName } : {}),
      ...(origin?.actor ? { actor: origin.actor } : {}),
      ...(origin?.actorName ? { actorName: origin.actorName } : {}),
      ...(origin?.actorType ? { actorType: origin.actorType } : {}),
      ...(runtime ? { runtime } : {}),
    }
  }

  // ---------- Assignment / Report / Input ----------

  insertAssignment(a: Assignment): void {
    this.db.prepare(`INSERT INTO assignments (id, ticket_id, runtime_id, executor_id, handle, workdir, status, started_at, ended_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(a.id, a.ticketId, a.runtimeId, a.executorId ?? null, a.handle, a.workdir, a.status, a.startedAt, a.endedAt ?? null)
  }

  updateAssignment(a: Assignment): void {
    this.db.prepare('UPDATE assignments SET handle = ?, workdir = ?, status = ?, ended_at = ?, executor_id = ? WHERE id = ?')
      .run(a.handle, a.workdir, a.status, a.endedAt ?? null, a.executorId ?? null, a.id)
  }

  getAssignment(id: string): Assignment | null {
    const row = this.db.prepare('SELECT * FROM assignments WHERE id = ?').get(id) as Row | undefined
    return row ? assignmentFromRow(row) : null
  }

  latestAssignment(ticketId: string): Assignment | null {
    const row = this.db.prepare('SELECT * FROM assignments WHERE ticket_id = ? ORDER BY started_at DESC LIMIT 1').get(ticketId) as Row | undefined
    return row ? assignmentFromRow(row) : null
  }

  /** 面板批量清理工作区用：按派工时间倒序列出全部 Assignment（每个工单可能有多条历史）。 */
  listAssignments(limit = 5_000): Assignment[] {
    const rows = this.db.prepare('SELECT * FROM assignments ORDER BY started_at DESC LIMIT ?').all(limit) as Row[]
    return rows.map(assignmentFromRow)
  }

  insertReport(r: Report): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO reports (id, ticket_id, assignment_id, turn, state, summary, human_action, pr_number, pr_url, reply, acked_inputs, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(r.id, r.ticketId, r.assignmentId, r.turn, r.state, r.summary, r.humanAction ?? null, r.prNumber ?? null, r.prUrl ?? null, r.reply ?? null, JSON.stringify(r.ackedInputs), r.at)
    return Number(result.changes) > 0
  }

  latestReport(ticketId: string): Report | null {
    const row = this.db.prepare('SELECT * FROM reports WHERE ticket_id = ? ORDER BY at DESC, turn DESC LIMIT 1').get(ticketId) as Row | undefined
    return row ? reportFromRow(row) : null
  }

  listReports(ticketId: string, limit = 50): Report[] {
    return (this.db.prepare('SELECT * FROM reports WHERE ticket_id = ? ORDER BY at DESC, turn DESC LIMIT ?').all(ticketId, limit) as Row[]).map(reportFromRow)
  }

  /**
   * 按入库顺序取某条报告之后的报告，供进展轮询做增量同步。
   * afterId 为空或已不存在时返回该工单的全部报告（配合 '@start' 基线使用）。
   */
  listReportsAfter(ticketId: string, afterId: string): Report[] {
    const marker = afterId
      ? (this.db.prepare('SELECT rowid FROM reports WHERE id = ?').get(afterId) as Row | undefined)
      : undefined
    const after = marker ? Number(marker.rowid) : 0
    return (this.db.prepare('SELECT * FROM reports WHERE ticket_id = ? AND rowid > ? ORDER BY rowid').all(ticketId, after) as Row[]).map(reportFromRow)
  }

  insertInput(i: Input): void {
    this.db.prepare(`INSERT OR IGNORE INTO inputs (id, ticket_id, assignment_id, seq, kind, text, source_key, status, created_at, delivered_at, acked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(i.id, i.ticketId, i.assignmentId, i.seq, i.kind, i.text, i.sourceKey ?? null, i.status, i.createdAt, i.deliveredAt ?? null, i.ackedAt ?? null)
  }

  updateInput(i: Input): void {
    this.db.prepare('UPDATE inputs SET status = ?, delivered_at = ?, acked_at = ? WHERE id = ?')
      .run(i.status, i.deliveredAt ?? null, i.ackedAt ?? null, i.id)
  }

  listInputs(ticketId: string): Input[] {
    return (this.db.prepare('SELECT * FROM inputs WHERE ticket_id = ? ORDER BY seq').all(ticketId) as Row[]).map(inputFromRow)
  }

  /** 按来源标识找已入库的输入；用于「同一条外部消息只入库一次」。 */
  findInputBySourceKey(ticketId: string, sourceKey: string): Input | null {
    const row = this.db.prepare('SELECT * FROM inputs WHERE ticket_id = ? AND source_key = ? ORDER BY seq LIMIT 1')
      .get(ticketId, sourceKey) as Row | undefined
    return row ? inputFromRow(row) : null
  }

  /** 按 id 取输入；用来确认刚插入的行是否真的落库。 */
  getInput(id: string): Input | null {
    const row = this.db.prepare('SELECT * FROM inputs WHERE id = ?').get(id) as Row | undefined
    return row ? inputFromRow(row) : null
  }

  /** 最近一段时间内内容相同的输入；用于跨来源（飞书 / 面板）去重。 */
  findRecentInputByText(ticketId: string, kind: Input['kind'], text: string, since: string): Input | null {
    const row = this.db.prepare(
      "SELECT * FROM inputs WHERE ticket_id = ? AND kind = ? AND text = ? AND created_at >= ? AND status IN ('pending','delivered') ORDER BY seq LIMIT 1",
    ).get(ticketId, kind, text, since) as Row | undefined
    return row ? inputFromRow(row) : null
  }

  pendingInputs(ticketId: string): Input[] {
    return (this.db.prepare("SELECT * FROM inputs WHERE ticket_id = ? AND status = 'pending' ORDER BY seq").all(ticketId) as Row[]).map(inputFromRow)
  }

  /** 已投递但 worker 还没 ack 的输入，用于下次唤醒时重投。 */
  unackedInputs(ticketId: string): Input[] {
    return (this.db.prepare("SELECT * FROM inputs WHERE ticket_id = ? AND status = 'delivered' ORDER BY seq").all(ticketId) as Row[]).map(inputFromRow)
  }

  nextInputSeq(ticketId: string): number {
    const row = this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM inputs WHERE ticket_id = ?').get(ticketId) as Row
    return Number(row.m) + 1
  }

  /**
   * 按输入 id 标记已 ack。
   *
   * 刻意不限定 assignment_id：worker 丢失后 Router 会换一个新的派工接着投递，
   * 而输入是在旧派工下创建的。带上 assignment_id 会让新 worker 的 ack 匹配 0 行，
   * 输入永远停在 delivered，Router 于是无限重投（tk-51）。
   * 返回真正从「未 ack」变成「已 ack」的 id，供调用方清理重投计数。
   */
  ackInputs(ticketId: string, ids: string[], at: string): string[] {
    if (ids.length === 0) return []
    const update = this.db.prepare("UPDATE inputs SET status = 'acked', acked_at = ? WHERE id = ? AND ticket_id = ? AND status != 'acked'")
    const acked: string[] = []
    for (const id of ids) {
      if (Number(update.run(at, id, ticketId).changes) > 0) acked.push(id)
    }
    return acked
  }

  /** 把工单上尚未绑定派工的输入挂到新派工上。 */
  rebindInputs(ticketId: string, assignmentId: string): void {
    this.db.prepare("UPDATE inputs SET assignment_id = ? WHERE ticket_id = ? AND assignment_id = ''").run(assignmentId, ticketId)
  }

  /**
   * 标记这批输入已投递。
   *
   * 只标记真正送出去的那些：没送出的输入不能算送达，否则它会被当成「已投递等 ack」，
   * 既不会再重投，也查不出到底有没有送到 worker 终端。
   */
  markInputsDelivered(ticketId: string, ids: string[], at: string): void {
    if (ids.length === 0) return
    const update = this.db.prepare("UPDATE inputs SET status = 'delivered', delivered_at = ? WHERE id = ? AND ticket_id = ? AND status = 'pending'")
    for (const id of ids) update.run(at, id, ticketId)
  }

  /** 重投到上限仍未送达：标成 expired，不再重投，也不代表用户请求已被完成。 */
  expireInput(ticketId: string, id: string): number {
    return Number(this.db.prepare("UPDATE inputs SET status = 'expired' WHERE id = ? AND ticket_id = ? AND status = 'pending'").run(id, ticketId).changes)
  }

  /**
   * worker 在 ack 之前就丢了：把已投递未确认的输入标记为 expired。
   * 这些输入确实进过旧终端，但任务没完成；保留记录供审计，不再参与重投与派工判断。
   */
  expireUnackedInputs(ticketId: string): number {
    return Number(this.db.prepare("UPDATE inputs SET status = 'expired' WHERE ticket_id = ? AND status = 'delivered'").run(ticketId).changes)
  }

  // ---------- Subscription ----------

  subscribe(s: Subscription): void {
    this.db.prepare('INSERT OR IGNORE INTO subscriptions (thread_id, ticket_id, context_only, created_at) VALUES (?, ?, ?, ?)')
      .run(s.threadId, s.ticketId, s.contextOnly ? 1 : 0, s.createdAt)
  }

  unsubscribe(threadId: string, ticketId: string): void {
    this.db.prepare('DELETE FROM subscriptions WHERE thread_id = ? AND ticket_id = ?').run(threadId, ticketId)
  }

  listSubscriptions(threadId: string): Subscription[] {
    return (this.db.prepare('SELECT * FROM subscriptions WHERE thread_id = ? ORDER BY created_at').all(threadId) as Row[]).map(row => ({
      threadId: String(row.thread_id),
      ticketId: String(row.ticket_id),
      contextOnly: Number(row.context_only) === 1,
      createdAt: String(row.created_at),
    }))
  }

  ticketSubscriptions(ticketId: string): Subscription[] {
    return (this.db.prepare('SELECT * FROM subscriptions WHERE ticket_id = ? ORDER BY created_at').all(ticketId) as Row[]).map(row => ({
      threadId: String(row.thread_id),
      ticketId: String(row.ticket_id),
      contextOnly: Number(row.context_only) === 1,
      createdAt: String(row.created_at),
    }))
  }

  // ---------- Attention ----------

  setAttention(ticketId: string, question: string, at: string, expiresAt?: string): void {
    this.db.prepare('INSERT INTO attention (ticket_id, question, created_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(ticket_id) DO UPDATE SET question = excluded.question, created_at = excluded.created_at, expires_at = excluded.expires_at')
      .run(ticketId, question, at, expiresAt ?? null)
  }

  clearAttention(ticketId: string): void {
    this.db.prepare('DELETE FROM attention WHERE ticket_id = ?').run(ticketId)
  }

  getAttention(ticketId: string): { question: string; createdAt: string; expiresAt: string | null } | null {
    const row = this.db.prepare('SELECT * FROM attention WHERE ticket_id = ?').get(ticketId) as Row | undefined
    return row ? { question: String(row.question), createdAt: String(row.created_at), expiresAt: row.expires_at ? String(row.expires_at) : null } : null
  }

  // ---------- Questions（Worker --ask 的选择题） ----------

  upsertQuestion(q: Question): void {
    this.db.prepare(`INSERT INTO questions (id, ticket_id, assignment_id, chat_id, thread_id, turn, prompt, options, multi, status, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        prompt = excluded.prompt,
        options = excluded.options,
        multi = excluded.multi,
        chat_id = excluded.chat_id,
        thread_id = excluded.thread_id,
        expires_at = excluded.expires_at`).run(
      q.id, q.ticketId, q.assignmentId, q.chatId, q.threadId, q.turn, q.prompt,
      JSON.stringify(q.options), q.multi ? 1 : 0, q.createdAt, q.expiresAt,
    )
  }

  getQuestion(id: string): Question | null {
    const row = this.db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as Row | undefined
    return row ? questionFromRow(row) : null
  }

  /** 只有 open 的题能被作答；重复点击返回 false，由调用方幂等处理。 */
  answerQuestion(id: string, answer: string, operatorId: string, at: string): boolean {
    const result = this.db.prepare("UPDATE questions SET status = 'answered', answer = ?, operator_id = ?, answered_at = ? WHERE id = ? AND status = 'open'")
      .run(answer, operatorId, at, id)
    return Number(result.changes) > 0
  }

  setQuestionMessage(id: string, messageId: string): void {
    this.db.prepare('UPDATE questions SET message_id = ? WHERE id = ?').run(messageId, id)
  }

  expireQuestion(id: string, at: string): boolean {
    const result = this.db.prepare("UPDATE questions SET status = 'expired', answered_at = ? WHERE id = ? AND status = 'open'").run(at, id)
    return Number(result.changes) > 0
  }

  /** 到期未答：标记 expired，返回本轮到期的题，供调用方发一次提醒。 */
  expireQuestions(before: string, at: string): Question[] {
    const rows = this.db.prepare("SELECT * FROM questions WHERE status = 'open' AND expires_at <= ?").all(before) as Row[]
    if (rows.length === 0) return []
    const stmt = this.db.prepare("UPDATE questions SET status = 'expired', answered_at = ? WHERE id = ? AND status = 'open'")
    for (const row of rows) stmt.run(at, String(row.id))
    return rows.map(row => ({ ...questionFromRow(row), status: 'expired' as const, answeredAt: at }))
  }

  // ---------- Outbox ----------

  enqueueOutbox(item: EnqueueOutbox): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO outbox (id, key, channel_kind, channel_id, thread_id, text, blocks, status, attempts, next_at, created_at, origin_message_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`)
      .run(item.id, item.key, item.channelKind, item.channelId, item.threadId, item.text, item.blocks ? JSON.stringify(item.blocks) : null, item.now, item.now, item.originMessageId ?? null)
    return Number(result.changes) > 0
  }

  // ---------- 执行者注册表 ----------

  /** 注册或更新一个执行者；同一个 id 反复注册只更新心跳与能力。 */
  upsertExecutor(row: {
    id: string
    labels?: string[]
    runtimeId?: string
    maxConcurrency?: number
    capabilities?: Record<string, unknown>
    phase?: string
    activeTickets?: string[]
    lastActivityAt?: string
    at: string
  }): void {
    this.db.prepare(`INSERT INTO executors (id, labels, runtime_id, max_concurrency, capabilities, phase, active_tickets, last_activity_at, last_seen_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        labels = excluded.labels,
        runtime_id = excluded.runtime_id,
        max_concurrency = excluded.max_concurrency,
        capabilities = excluded.capabilities,
        phase = excluded.phase,
        active_tickets = excluded.active_tickets,
        last_activity_at = excluded.last_activity_at,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at`)
      .run(row.id, JSON.stringify(row.labels ?? []), row.runtimeId ?? null, row.maxConcurrency ?? 1, JSON.stringify(row.capabilities ?? {}), row.phase ?? 'unknown', JSON.stringify(row.activeTickets ?? []), row.lastActivityAt ?? null, row.at, row.at, row.at)
  }

  getExecutor(id: string): ExecutorRow | null {
    const row = this.db.prepare('SELECT * FROM executors WHERE id = ?').get(id) as Row | undefined
    return row ? executorFromRow(row) : null
  }

  listExecutors(): ExecutorRow[] {
    return (this.db.prepare('SELECT * FROM executors ORDER BY id').all() as Row[]).map(executorFromRow)
  }

  // ---------- 回执表情 ----------

  saveReaction(messageId: string, reactionId: string, at: string, channelId?: string): void {
    this.db.prepare('INSERT INTO reactions (message_id, channel_id, reaction_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(message_id) DO UPDATE SET channel_id = excluded.channel_id, reaction_id = excluded.reaction_id')
      .run(messageId, channelId ?? null, reactionId, at)
  }

  getReaction(messageId: string): { messageId: string; reactionId: string } | null {
    const row = this.db.prepare('SELECT * FROM reactions WHERE message_id = ?').get(messageId) as Row | undefined
    return row ? { messageId: String(row.message_id), reactionId: String(row.reaction_id) } : null
  }

  getReactionChannel(messageId: string): string | null {
    const row = this.db.prepare('SELECT channel_id FROM reactions WHERE message_id = ?').get(messageId) as Row | undefined
    return row?.channel_id ? String(row.channel_id) : null
  }

  clearReaction(messageId: string): void {
    this.db.prepare('DELETE FROM reactions WHERE message_id = ?').run(messageId)
  }

  // ---------- 游标（增量补拉） ----------
  // 业务代码不直接用这三个方法：走 src/store/cursors.ts 的 Cursors，
  // 那里有 9 类水位的 key 字符串与 value 结构。

  getCursor(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM cursors WHERE key = ?').get(key) as Row | undefined
    return row ? String(row.value) : null
  }

  setCursor(key: string, value: string, at: string): void {
    this.db.prepare('INSERT INTO cursors (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at')
      .run(key, value, at)
  }

  deleteCursor(key: string): void {
    this.db.prepare('DELETE FROM cursors WHERE key = ?').run(key)
  }

  // ---------- workspace 回收标记 ----------

  /** 记下「这张工单的 workspace 已被回收」，用于关单后的话题提示。 */
  markWorkspaceRemoved(ticketId: string, at: string): void {
    this.setCursor(`workspace:removed:${ticketId}`, at, at)
  }

  /** workspace 是否已经被回收（目录已删）。 */
  isWorkspaceRemoved(ticketId: string): boolean {
    return this.getCursor(`workspace:removed:${ticketId}`) !== null
  }

  // ---------- 自增计数器 ----------

  /** 原子自增并返回新值；进程重启后从上次的值继续。 */
  nextCounter(key: string): number {
    const row = this.db.prepare('INSERT INTO counters (key, value) VALUES (?, 1) ON CONFLICT(key) DO UPDATE SET value = counters.value + 1 RETURNING value')
      .get(key) as Row
    return Number(row.value)
  }

  /** 工单编号：全局自增，重启后不回退。 */
  nextTicketSeq(): number {
    return this.nextCounter('ticket')
  }

  /**
   * 修复历史脏数据：旧版本可能把内部 id（feishu_om_…）当成话题 id 写进 Outbox，
   * 这些消息永远发不出去，启动时直接标记为已处理。
   */
  repairOutbox(): number {
    return Number(this.db.prepare("UPDATE outbox SET status = 'sent', last_error = 'repaired:invalid-thread-id' WHERE status = 'pending' AND thread_id != '' AND thread_id NOT LIKE 'om_%'").run().changes)
  }

  /** 只读列出最近的外发消息，用于模拟与排障。 */
  listOutbox(limit = 50): OutboxItem[] {
    return (this.db.prepare('SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?').all(limit) as Row[])
      .map(row => outboxFromRow(row, 0))
  }

  /** 按幂等 key 查外发状态：用于「提醒真的发出去了才自动关单」这类前置判断。 */
  getOutboxStatus(key: string): string | null {
    const row = this.db.prepare('SELECT status FROM outbox WHERE key = ?').get(key) as Row | undefined
    return row ? String(row.status) : null
  }

  claimOutbox(now: string, limit: number, channelKind?: string): OutboxItem[] {
    const rows = channelKind
      ? (this.db.prepare("SELECT * FROM outbox WHERE status = 'pending' AND next_at <= ? AND channel_kind = ? ORDER BY next_at LIMIT ?").all(now, channelKind, limit) as Row[])
      : (this.db.prepare("SELECT * FROM outbox WHERE status = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?").all(now, limit) as Row[])
    const stmt = this.db.prepare("UPDATE outbox SET status = 'inflight', attempts = attempts + 1 WHERE id = ?")
    for (const row of rows) stmt.run(String(row.id))
    return rows.map(row => outboxFromRow(row, 1))
  }

  succeedOutbox(id: string, now: string): void {
    this.db.prepare("UPDATE outbox SET status = 'sent', next_at = ?, last_error = NULL WHERE id = ?").run(now, id)
  }

  failOutbox(id: string, error: string, now: string): void {
    const row = this.db.prepare('SELECT attempts FROM outbox WHERE id = ?').get(id) as Row | undefined
    const nextAt = new Date(new Date(now).getTime() + backoffMs(Number(row?.attempts ?? 1))).toISOString()
    this.db.prepare("UPDATE outbox SET status = 'pending', next_at = ?, last_error = ? WHERE id = ?").run(nextAt, error, id)
  }

  // ---------- Effects ----------

  enqueueEffect(item: EnqueueEffect): boolean {
    const result = this.db.prepare(`INSERT OR IGNORE INTO effects (id, key, kind, payload, status, attempts, next_at, created_at)
      VALUES (?, ?, ?, ?, 'pending', 0, ?, ?)`)
      .run(item.id, item.key, item.kind, JSON.stringify(item.payload), item.now, item.now)
    return Number(result.changes) > 0
  }

  claimEffects(now: string, limit: number): EffectItem[] {
    const rows = this.db.prepare("SELECT * FROM effects WHERE status = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?").all(now, limit) as Row[]
    const stmt = this.db.prepare("UPDATE effects SET status = 'inflight', attempts = attempts + 1 WHERE id = ?")
    for (const row of rows) stmt.run(String(row.id))
    return rows.map(row => effectFromRow(row, 1))
  }

  succeedEffect(id: string, now: string): void {
    this.db.prepare("UPDATE effects SET status = 'done', next_at = ?, last_error = NULL WHERE id = ?").run(now, id)
  }

  failEffect(id: string, error: string, now: string): void {
    const row = this.db.prepare('SELECT attempts FROM effects WHERE id = ?').get(id) as Row | undefined
    const nextAt = new Date(new Date(now).getTime() + backoffMs(Number(row?.attempts ?? 1))).toISOString()
    this.db.prepare("UPDATE effects SET status = 'pending', next_at = ?, last_error = ? WHERE id = ?").run(nextAt, error, id)
  }

  // ---------- 身份别名缓存 ----------

  /**
   * 读一条身份解析缓存。
   * 键里带 app_id：open_id 跨应用不通用，旧应用的缓存不能被新应用命中。
   */
  getIdentityAlias(appId: string, kind: 'email' | 'open_id', value: string): { openId: string; name: string } | null {
    const row = this.db.prepare('SELECT open_id, name FROM identity_aliases WHERE app_id = ? AND kind = ? AND value = ?')
      .get(appId, kind, value) as Row | undefined
    if (!row) return null
    return { openId: String(row.open_id), name: String(row.name ?? '') }
  }

  /** 写一条身份解析缓存；同一个键重复写入以最后一次为准。 */
  setIdentityAlias(appId: string, kind: 'email' | 'open_id', value: string, openId: string, name: string): void {
    this.db.prepare(`INSERT OR REPLACE INTO identity_aliases (app_id, kind, value, open_id, name, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)`)
      .run(appId, kind, value, openId, name, new Date().toISOString())
  }
}

/** 首次 2 秒，之后每次翻倍，上限 60 秒。 */
export function backoffMs(attempts: number): number {
  const exp = Math.max(0, attempts - 1)
  return Math.min(2000 * 2 ** exp, 60_000)
}

function triggerFromRow(row: Row): Trigger {
  return {
    id: String(row.id),
    source: row.source as SourceKind,
    ...(row.channel_id ? { channelId: String(row.channel_id) } : {}),
    externalId: String(row.external_id),
    threadId: String(row.thread_id),
    chatId: String(row.chat_id),
    chatName: String(row.chat_name),
    actorId: String(row.actor_id),
    actorName: String(row.actor_name),
    isBot: Number(row.is_bot) === 1,
    text: String(row.text),
    addressed: row.addressed as Trigger['addressed'],
    ...(Number(row.unaddressed_admitted) === 1 ? { unaddressedAdmitted: true } : {}),
    mediaOnly: Number(row.media_only) === 1,
    receivedAt: String(row.received_at),
    disposition: row.disposition as TriggerDisposition,
    ...(row.decision_id ? { decisionId: String(row.decision_id) } : {}),
    ...(row.raw ? { raw: JSON.parse(String(row.raw)) } : {}),
  }
}

function eventFromRow(row: Row): EventRecord {
  return {
    id: String(row.id),
    sourceId: String(row.source_id),
    sourceKind: String(row.source_kind),
    externalId: String(row.external_id),
    title: String(row.title),
    body: String(row.body),
    ...(row.url ? { url: String(row.url) } : {}),
    ...(row.raw ? { raw: JSON.parse(String(row.raw)) } : {}),
    ...(row.context ? { context: JSON.parse(String(row.context)) as Record<string, string> } : {}),
    receivedAt: String(row.received_at),
    status: normalizeEventStatus(row.status),
    execution: (row.execution as EventExecution) ?? 'none',
    priority: normalizeEventPriority(row.priority),
    eventType: String(row.event_type ?? ''),
    ...(row.project ? { project: String(row.project) } : {}),
    ...(row.repo ? { repo: String(row.repo) } : {}),
    ...(row.branch ? { branch: String(row.branch) } : {}),
    ...(row.skill ? { skill: String(row.skill) } : {}),
    needsReview: Number(row.needs_review) === 1,
    ...(row.reason ? { reason: String(row.reason) } : {}),
    ...(row.confidence !== null && row.confidence !== undefined ? { confidence: Number(row.confidence) } : {}),
    ...(row.basis ? { basis: String(row.basis) } : {}),
    ...(row.rule_id ? { ruleId: String(row.rule_id) } : {}),
    ...(row.rule_version !== null && row.rule_version !== undefined ? { ruleVersion: Number(row.rule_version) } : {}),
    ...(row.ticket_id ? { ticketId: String(row.ticket_id) } : {}),
    ...(row.trigger_id ? { triggerId: String(row.trigger_id) } : {}),
    ...(row.decided_at ? { decidedAt: String(row.decided_at) } : {}),
    updatedAt: String(row.updated_at),
    attempts: Number(row.attempts ?? 0),
    ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  }
}

function automationRunFromRow(row: Row): AutomationRun {
  return {
    id: String(row.id),
    automationId: String(row.automation_id),
    scheduledAt: String(row.scheduled_at),
    startedAt: String(row.started_at),
    ...(row.finished_at ? { finishedAt: String(row.finished_at) } : {}),
    ...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
    status: String(row.status) as AutomationRunStatus,
    summary: String(row.summary ?? ''),
    ...(row.error ? { error: String(row.error) } : {}),
    ...(row.phase ? { phase: String(row.phase) as AutomationRunPhase } : {}),
    outputs: row.outputs ? JSON.parse(String(row.outputs)) as AutomationRunOutputs : { ticketIds: [], eventIds: [] },
    manual: Number(row.manual) === 1,
  }
}

function automationDraftFromRow(row: Row): AutomationDraft {
  return {
    id: String(row.id),
    source: String(row.source ?? ''),
    requester: String(row.requester ?? ''),
    text: String(row.text ?? ''),
    draft: JSON.parse(String(row.draft)) as Automation,
    status: String(row.status) as AutomationDraft['status'],
    createdAt: String(row.created_at),
  }
}

function ticketFromRow(row: Row): Ticket {
  const attachments = parseAttachments(row.attachments)
  return {
    id: String(row.id),
    title: String(row.title),
    threadId: String(row.thread_id),
    source: row.source as SourceKind,
    ...(row.channel_id ? { channelId: String(row.channel_id) } : {}),
    chatId: String(row.chat_id),
    mandateId: String(row.mandate_id),
    stage: normalizeStage(row.stage) ?? 'todo',
    repo: String(row.repo ?? ''),
    branch: String(row.branch ?? ''),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(row.request ? { request: String(row.request) } : {}),
    ...(row.request_actor_name ? { requestActorName: String(row.request_actor_name) } : {}),
    ...(row.request_at ? { requestAt: String(row.request_at) } : {}),
    prNumber: Number(row.pr_number),
    prUrl: String(row.pr_url),
    prState: row.pr_state as Ticket['prState'],
    ...(row.conversation_id ? { conversationId: String(row.conversation_id) } : {}),
    ...(row.project ? { project: String(row.project) } : {}),
    ...(row.executor_id
      ? { executor: { id: String(row.executor_id), ...(parseStringList(row.executor_labels).length > 0 ? { labels: parseStringList(row.executor_labels) } : {}) } }
      : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.closed_at ? { closedAt: String(row.closed_at) } : {}),
  }
}

function intakeFromRow(row: Row): Intake {
  return {
    id: String(row.id),
    threadId: String(row.thread_id),
    chatId: String(row.chat_id),
    actorId: String(row.actor_id),
    actorName: String(row.actor_name ?? ''),
    project: String(row.project ?? ''),
    repo: String(row.repo ?? ''),
    branch: String(row.branch ?? ''),
    status: row.status as Intake['status'],
    kind: row.kind as Intake['kind'],
    rawText: String(row.raw_text),
    turns: parseIntakeTurns(row.turns),
    ...(row.report ? { report: parseIntakeReport(row.report) } : {}),
    questions: Number(row.questions ?? 0),
    ...(row.ticket_id ? { ticketId: String(row.ticket_id) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

/** intakes.turns 是 JSON 数组；旧库/脏数据一律退回空数组。 */
function parseIntakeTurns(value: unknown): IntakeTurn[] {
  if (!value) return []
  try {
    const doc = JSON.parse(String(value)) as unknown
    if (!Array.isArray(doc)) return []
    const out: IntakeTurn[] = []
    for (const item of doc) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const text = typeof record.text === 'string' ? record.text : ''
      if (!text) continue
      out.push({
        role: record.role === 'router' ? 'router' : 'user',
        text,
        at: typeof record.at === 'string' ? record.at : '',
        ...(typeof record.actorId === 'string' && record.actorId ? { actorId: record.actorId } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

/** intakes.report 是结构化需求单；字段缺失时按空字符串兜底，避免旧数据把整条 intake 读挂。 */
function parseIntakeReport(value: unknown): IntakeReport | undefined {
  try {
    const doc = JSON.parse(String(value)) as Record<string, unknown>
    if (!doc || typeof doc !== 'object') return undefined
    const text = (key: string): string => (typeof doc[key] === 'string' ? String(doc[key]) : '')
    return {
      title: text('title'),
      problem: text('problem'),
      background: text('background'),
      steps: text('steps'),
      environment: text('environment'),
      impact: text('impact'),
      expected: text('expected'),
      assessment: text('assessment'),
    }
  } catch {
    return undefined
  }
}

/** tickets.attachments 是 JSON 数组；旧库/脏数据一律退回空数组。 */
function parseStringList(value: unknown): string[] {
  if (!value) return []
  try {
    const doc = JSON.parse(String(value)) as unknown
    if (!Array.isArray(doc)) return []
    return doc.filter((item): item is string => typeof item === 'string')
  } catch {
    return []
  }
}

function parseAttachments(value: unknown): Attachment[] {
  if (!value) return []
  try {
    const doc = JSON.parse(String(value)) as unknown
    if (!Array.isArray(doc)) return []
    const out: Attachment[] = []
    for (const item of doc) {
      if (!item || typeof item !== 'object') continue
      const record = item as Record<string, unknown>
      const path = typeof record.path === 'string' ? record.path.trim() : ''
      if (!path) continue
      out.push({
        path,
        mimeType: typeof record.mimeType === 'string' && record.mimeType ? record.mimeType : 'application/octet-stream',
        ...(record.quoted === true ? { quoted: true } : {}),
      })
    }
    return out
  } catch {
    return []
  }
}

function executorFromRow(row: Row): ExecutorRow {
  return {
    id: String(row.id),
    labels: parseStringList(row.labels),
    ...(row.runtime_id ? { runtimeId: String(row.runtime_id) } : {}),
    maxConcurrency: Number(row.max_concurrency ?? 1),
    capabilities: parseJsonObject(row.capabilities),
    phase: String(row.phase ?? 'unknown'),
    activeTickets: parseStringList(row.active_tickets),
    ...(row.last_activity_at ? { lastActivityAt: String(row.last_activity_at) } : {}),
    lastSeenAt: String(row.last_seen_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

function parseJsonObject(value: unknown): Record<string, unknown> {
  if (!value) return {}
  try {
    const doc = JSON.parse(String(value)) as unknown
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

function assignmentFromRow(row: Row): Assignment {
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    runtimeId: String(row.runtime_id),
    ...(row.executor_id ? { executorId: String(row.executor_id) } : {}),
    handle: String(row.handle),
    workdir: String(row.workdir),
    status: row.status as Assignment['status'],
    startedAt: String(row.started_at),
    ...(row.ended_at ? { endedAt: String(row.ended_at) } : {}),
  }
}

function reportFromRow(row: Row): Report {
  const reply = row.reply ? String(row.reply) : legacyReply(row.deliverable)
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    assignmentId: String(row.assignment_id),
    turn: Number(row.turn),
    state: row.state as Report['state'],
    summary: String(row.summary),
    ...(row.human_action ? { humanAction: String(row.human_action) } : {}),
    ...(row.pr_number !== null && row.pr_number !== undefined ? { prNumber: Number(row.pr_number) } : {}),
    ...(row.pr_url ? { prUrl: String(row.pr_url) } : {}),
    ...(reply ? { reply } : {}),
    ackedInputs: JSON.parse(String(row.acked_inputs)) as string[],
    at: String(row.at),
  }
}

/** 旧库里 deliverable 是 JSON；读出正文与链接拼成纯回复。 */
function legacyReply(value: unknown): string {
  if (!value) return ''
  try {
    const doc = JSON.parse(String(value)) as { content?: string; url?: string }
    return [doc.content?.trim(), doc.url?.trim()].filter(Boolean).join('\n\n')
  } catch {
    return ''
  }
}

function inputFromRow(row: Row): Input {
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    assignmentId: String(row.assignment_id),
    seq: Number(row.seq),
    kind: row.kind as Input['kind'],
    text: String(row.text),
    ...(row.source_key ? { sourceKey: String(row.source_key) } : {}),
    status: row.status as Input['status'],
    createdAt: String(row.created_at),
    ...(row.delivered_at ? { deliveredAt: String(row.delivered_at) } : {}),
    ...(row.acked_at ? { ackedAt: String(row.acked_at) } : {}),
  }
}

function outboxFromRow(row: Row, bump: number): OutboxItem {
  const blocks = parseBlocks(row.blocks)
  return {
    id: String(row.id),
    key: String(row.key),
    channelKind: String(row.channel_kind),
    channelId: String(row.channel_id),
    threadId: String(row.thread_id),
    text: String(row.text),
    status: 'inflight',
    attempts: Number(row.attempts) + bump,
    nextAt: String(row.next_at),
    createdAt: String(row.created_at),
    ...(row.last_error ? { lastError: String(row.last_error) } : {}),
    ...(row.origin_message_id ? { originMessageId: String(row.origin_message_id) } : {}),
    ...(blocks ? { blocks } : {}),
  }
}

function parseBlocks(value: unknown): ReplyBlock[] | undefined {
  if (typeof value !== 'string' || !value) return undefined
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed as ReplyBlock[] : undefined
  } catch {
    return undefined
  }
}

function questionFromRow(row: Row): Question {
  let options: Question['options'] = []
  try {
    const parsed = JSON.parse(String(row.options)) as unknown
    if (Array.isArray(parsed)) options = parsed as Question['options']
  } catch {
    // 脏数据按空选项处理；题型本身仍可展示，不会阻塞主流程。
  }
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    assignmentId: String(row.assignment_id),
    chatId: String(row.chat_id),
    threadId: String(row.thread_id),
    turn: Number(row.turn),
    prompt: String(row.prompt),
    options,
    multi: Number(row.multi) === 1,
    status: String(row.status) as Question['status'],
    ...(row.answer ? { answer: String(row.answer) } : {}),
    ...(row.operator_id ? { operatorId: String(row.operator_id) } : {}),
    ...(row.message_id ? { messageId: String(row.message_id) } : {}),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    ...(row.answered_at ? { answeredAt: String(row.answered_at) } : {}),
  }
}

function effectFromRow(row: Row, bump: number): EffectItem {
  return {
    id: String(row.id),
    key: String(row.key),
    kind: String(row.kind),
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    status: 'inflight',
    attempts: Number(row.attempts) + bump,
    nextAt: String(row.next_at),
    createdAt: String(row.created_at),
    ...(row.last_error ? { lastError: String(row.last_error) } : {}),
  }
}

function chatSessionFromRow(row: Row): ChatSessionRecord {
  return {
    sessionKey: String(row.session_key),
    chatId: String(row.chat_id),
    actorId: String(row.actor_id),
    threadId: String(row.thread_id ?? ''),
    sessionFile: String(row.session_file),
    sessionId: String(row.session_id),
    soulVersion: String(row.soul_version ?? ''),
    policyVersion: String(row.policy_version ?? ''),
    createdAt: String(row.created_at),
    lastUsedAt: String(row.last_used_at),
    status: row.status as ChatSessionRecord['status'],
    resetAt: row.reset_at ? String(row.reset_at) : null,
    resetBy: row.reset_by ? String(row.reset_by) : null,
    purgedAt: row.purged_at ? String(row.purged_at) : null,
  }
}
