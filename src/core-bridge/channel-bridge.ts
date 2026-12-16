import type { Trigger } from '#core/model.js'
import type { CoreClient, IncomingMessage } from '#core/protocol.js'
import { errorMessage, noopLogger, type Logger } from '#infra/logger.js'

/**
 * 通道桥接：把通道侧的消息投给核心服务。
 *
 * 通道不认识工单，只知道「有人说了什么」。这里做一次翻译：
 * 平台消息 → 中立的 IncomingMessage，剩下的判断全在服务里。
 */

/** 权限判定：通道没给出权限时，由宿主按管理员名单判定。 */
export type AuthorityResolver = (trigger: Trigger) => 'admin' | 'member'

export interface ChannelBridgeOptions {
  client: CoreClient
  /** 权限判定；不传则一律按普通成员处理（宁可少接单，不可误接单）。 */
  resolveAuthority?: AuthorityResolver
  logger?: Logger
}

export class ChannelBridge {
  private readonly client: CoreClient
  private readonly resolveAuthority?: AuthorityResolver
  private readonly logger: Logger

  constructor(options: ChannelBridgeOptions) {
    this.client = options.client
    this.resolveAuthority = options.resolveAuthority
    this.logger = options.logger ?? noopLogger
  }

  /** 入库端口：通道管线用它把消息送出去。 */
  async ingest(trigger: Trigger): Promise<boolean> {
    const result = await this.client.ingestMessage(this.toMessage(trigger))
    return result.accepted
  }

  /** 平台消息 → 中立消息。 */
  toMessage(trigger: Trigger): IncomingMessage {
    const authority = trigger.authority ?? this.resolveAuthority?.(trigger) ?? 'member'
    return {
      channelId: trigger.channelId ?? trigger.source,
      messageId: trigger.externalId,
      conversationId: trigger.chatId,
      ...(trigger.chatName ? { conversationTitle: trigger.chatName } : {}),
      actor: {
        id: trigger.actorId,
        ...(trigger.actorName ? { name: trigger.actorName } : {}),
        kind: trigger.isBot ? 'bot' : 'human',
        authority,
      },
      text: trigger.text,
      addressed: trigger.addressed,
      ...(trigger.raw !== undefined ? { raw: trigger.raw } : {}),
      occurredAt: trigger.receivedAt,
    }
  }

  /** 投递失败要留痕：消息没进服务，用户侧看不到任何反应。 */
  async ingestSafe(trigger: Trigger): Promise<boolean> {
    try {
      return await this.ingest(trigger)
    } catch (error) {
      this.logger.error('core:message-delivery-failed', {
        id: trigger.id,
        channel: trigger.channelId ?? trigger.source,
        message: errorMessage(error),
      })
      return false
    }
  }
}
