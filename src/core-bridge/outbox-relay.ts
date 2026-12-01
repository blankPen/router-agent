import type { CoreClient, OutboxMessage } from '#core/protocol.js'
import { errorMessage, noopLogger, type Logger } from '#infra/logger.js'

/**
 * 出站桥接：把核心服务队列里的消息交给通道发出去。
 *
 * 服务只管写队列，不认识飞书；这里负责取、发、确认。
 * 发失败就把失败原因写回服务，队列不会把消息吞掉。
 */

/** 出站发送端口；与通道层的 `ChannelRouter.send` 结构一致。 */
export interface OutboundSender {
  send(item: OutboxMessage): Promise<void>
}

export interface OutboxRelayOptions {
  client: CoreClient
  sender: OutboundSender
  /** 只取这个通道实例的消息；不取则取全部。 */
  channelKind?: string
  logger?: Logger
}

export class OutboxRelay {
  private readonly client: CoreClient
  private readonly sender: OutboundSender
  private readonly channelKind?: string
  private readonly logger: Logger

  constructor(options: OutboxRelayOptions) {
    this.client = options.client
    this.sender = options.sender
    this.channelKind = options.channelKind
    this.logger = options.logger ?? noopLogger
  }

  /** 跑一轮：取消息、发出去、发成确认、没发成写回失败原因。返回本轮发出的条数。 */
  async relayOnce(): Promise<number> {
    const items = await this.client.pollOutbox({
      ...(this.channelKind ? { channelKind: this.channelKind } : {}),
      limit: 20,
    })
    let sent = 0
    for (const item of items) {
      try {
        await this.sender.send(item)
        await this.client.ackOutbox(item.id)
        sent += 1
      } catch (error) {
        const reason = errorMessage(error)
        this.logger.warn('outbox:failed', { key: item.key, channel: item.channelKind, message: reason })
        // 失败原因写回服务：只记一条日志，消息会一直卡在队列里。
        try {
          await this.client.failOutbox(item.id, reason)
        } catch (failure) {
          this.logger.error('outbox:ack-failed', { key: item.key, message: errorMessage(failure) })
        }
      }
    }
    return sent
  }
}
