/**
 * 核心服务的公开入口。
 *
 * 这个包是「工单 + 路由」的内核实现：状态库、唯一写入口、路由编排与 HTTP 服务。
 * 它**不依赖**通道包与运行时包 —— 通道和执行者都是它的客户端。
 */

export { Store } from './store/db.js'
export type {
  EffectItem,
  OutboxItem,
} from './store/db.js'
export { Engine, deriveTitle, formatTicketId } from './engine.js'
export type { Clock, DecideInput, DecideOutcome, EngineDeps, IdGen, WorkerState } from './engine.js'
export { EffectsProcessor } from './effects.js'
export type { EffectHandler, EffectsProcessorOptions, OutboxSender, TickResult } from './effects.js'
export { attachmentsOf, attachmentManifest, withAttachmentManifest } from './attachments.js'
export { REPLY_PREFERENCE_VALUES } from './memory.js'
export type { MemoryChange, MemoryOwner, ReplyPreferenceKey, ReplyPreferences } from './memory.js'

export { startCoreService } from './serve.js'
export type { CoreServeHandle, CoreServeOptions } from './serve.js'
export { createFileLogger } from './file-logger.js'
export { runCoreCli, readCoreFile, serviceConfigOf, DEFAULT_CORE_HOST, DEFAULT_CORE_PORT, CORE_CONFIG_FILE } from './cli.js'
export type { CoreCliIo, CoreFileConfig } from './cli.js'
