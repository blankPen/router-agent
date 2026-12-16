import type { Trigger } from '@router-agent/core/model.js'
import { messageContext } from '@router-agent/core/events.js'
import { errorMessage, noopLogger, type Logger } from '@router-agent/infra/logger.js'
import type { ChannelAdapter } from './port.js'

/**
 * 入库端口：通道包只要求「能把 Trigger 落库」，不依赖宿主 Engine 的具体实现。
 * `false` 表示重复投递（已被去重）。
 *
 * 允许返回 Promise：消息也可以投给远端的核心服务，那条路本来就是异步的。
 */
export interface IngressSink {
  ingest(trigger: Trigger): boolean | Promise<boolean>
}

/** 回执存储端口：只读写「消息 → 回执句柄」这一条最小信息。 */
export interface AckStore {
  getReaction(messageId: string): { messageId: string; reactionId: string } | null
}

export interface ChannelIngressOptions {
  adapter: ChannelAdapter
  engine: IngressSink
  store: AckStore
  logger?: Logger
  /** 这条消息是否会被回复；决定是否加回执。 */
  shouldReply: (trigger: Trigger) => boolean
  /** 回执句柄落盘，回复成功后用于撤销。 */
  onAck?: (messageId: string, handle: string) => void
}

/**
 * 入站管线：归一化 -> 富化 -> 入库 -> 回执。
 *
 * 顺序与原先 CLI 内联逻辑保持一致：
 * - 图片消息需要下载识别，先加回执再富化；
 * - 其他消息先富化入库，再补回执；
 * - 重复投递只记日志，不重复回执。
 */
export class ChannelIngress {
  private readonly adapter: ChannelAdapter
  private readonly engine: IngressSink
  private readonly store: AckStore
  private readonly logger: Logger
  private readonly shouldReply: (trigger: Trigger) => boolean
  private readonly onAck?: (messageId: string, handle: string) => void

  constructor(opts: ChannelIngressOptions) {
    this.adapter = opts.adapter
    this.engine = opts.engine
    this.store = opts.store
    this.logger = opts.logger ?? noopLogger
    this.shouldReply = opts.shouldReply
    this.onAck = opts.onAck
  }

  handleRaw(raw: unknown): void {
    const result = this.adapter.normalize(raw)
    if (!result.trigger) {
      // 收到了但被过滤：把原因写进日志，否则用户只会看到「没反应」。
      this.logger.info('trigger:dropped', {
        channel: this.adapter.id,
        reason: result.dropped,
        chat: result.targetId,
        name: result.targetName,
        actor: result.actorId,
      })
      return
    }

    const base = result.trigger
    const willReply = this.shouldReply(base)
    const needsEnrichment = this.adapter.needsEnrichment?.(base) ?? false
    const canAck = this.adapter.capabilities.ack && Boolean(this.adapter.ack)

    if (canAck && willReply && needsEnrichment && !this.store.getReaction(base.externalId)) {
      this.react(base.externalId)
    }

    void (async () => {
      const trigger = this.adapter.enrich ? await this.adapter.enrich(base) : base
      const stored = await this.engine.ingest(trigger)
      if (!stored) {
        // 重放 / 重复投递：消息已入库但被去重，日志里说清楚，避免误判成「消息丢了」。
        this.logger.info('trigger:duplicate', {
          channel: this.adapter.id,
          id: trigger.id,
          ...messageContext(trigger),
        })
        return
      }
      const raw = trigger.raw as Record<string, unknown> | undefined
      const threadKeys = trigger.threadKeys ?? []
      this.logger.info('trigger:ingested', {
        channel: this.adapter.id,
        id: trigger.id,
        // 群与发起人（用户还是机器人）：排查「谁触发的」时第一眼就要看到。
        ...messageContext(trigger),
        addressed: trigger.addressed,
        // 没 @ 但被放行的消息（tk-59）：处理它是因为话题绑着在办工单，不是「漏了 @ 判断」。
        admitted: Boolean(trigger.unaddressedAdmitted),
        quoted: Boolean(raw?.quote),
        images: Array.isArray(raw?.images) ? raw.images.length : 0,
        // 事件到底带了哪些线程标识：排查「消息没进工单」时先看 topic 是否为 true。
        threadKeys: threadKeys.length,
        topic: threadKeys.some(key => key.startsWith('omt_')),
      })
      // 纯附件在入库前已经加过，这里跳过避免重复。
      if (canAck && willReply && !needsEnrichment) this.react(trigger.externalId)
    })().catch(error => {
      this.logger.warn('trigger:ingest-failed', { channel: this.adapter.id, message: errorMessage(error) })
    })
  }

  private react(messageId: string): void {
    void this.adapter.ack!(messageId)
      .then(handle => {
        if (handle) this.onAck?.(messageId, handle)
      })
      .catch(error => {
        this.logger.warn('channel:ack-failed', {
          channel: this.adapter.id,
          messageId,
          message: errorMessage(error),
        })
      })
  }
}
