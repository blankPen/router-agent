import { describe, expect, it } from 'vitest'
import {
  incomingKey,
  normalizeIncomingMessage,
  normalizeReportPayload,
  type IncomingMessage,
} from '#core/protocol.js'

function raw(overrides: Partial<IncomingMessage> = {}): Record<string, unknown> {
  return {
    channelId: 'feishu',
    messageId: 'om_1',
    conversationId: 'oc_1',
    actor: { id: 'ou_alice', name: 'Alice' },
    text: '把登录超时改成 30 秒',
    addressed: 'mention',
    occurredAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('入站消息归一', () => {
  it('缺少 channelId 的消息被拒绝', () => {
    expect(() => normalizeIncomingMessage(raw({ channelId: '' }))).toThrow('message:missing-field')
  })

  it('缺少 actor.id 的消息被拒绝', () => {
    expect(() => normalizeIncomingMessage(raw({ actor: { id: '' } }))).toThrow('message:missing-field')
  })

  it('没有声明权限的消息按普通成员处理', () => {
    const message = normalizeIncomingMessage(raw({ actor: { id: 'ou_alice' } }))
    expect(message.actor.authority).toBe('member')
  })

  it('通道侧声明的管理员权限被保留', () => {
    const message = normalizeIncomingMessage(raw({ actor: { id: 'ou_boss', authority: 'admin' } }))
    expect(message.actor.authority).toBe('admin')
  })

  it('没有声明时间的消息按到达时间兜底', () => {
    const message = normalizeIncomingMessage(raw({ occurredAt: undefined }))
    expect(message.occurredAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('归一后的消息保留原始文本', () => {
    const message = normalizeIncomingMessage(raw())
    expect(message.text).toBe('把登录超时改成 30 秒')
  })
})

describe('入站消息幂等键', () => {
  it('同一通道的同一条消息得到同一个键', () => {
    const a = normalizeIncomingMessage(raw())
    const b = normalizeIncomingMessage(raw())
    expect(incomingKey(a)).toBe(incomingKey(b))
  })

  it('不同消息得到不同的键', () => {
    const a = normalizeIncomingMessage(raw())
    const b = normalizeIncomingMessage(raw({ messageId: 'om_2' }))
    expect(incomingKey(a)).not.toBe(incomingKey(b))
  })

  it('不同通道的同一消息 id 得到不同的键', () => {
    const a = normalizeIncomingMessage(raw())
    const b = normalizeIncomingMessage(raw({ channelId: 'slack' }))
    expect(incomingKey(a)).not.toBe(incomingKey(b))
  })
})

describe('执行者上报归一', () => {
  it('未知状态的上报被拒绝', () => {
    expect(() => normalizeReportPayload({ ticketId: 'tk-1', state: 'done', summary: '好了' })).toThrow('report:invalid-state')
  })

  it('缺少工单号的上报被拒绝', () => {
    expect(() => normalizeReportPayload({ ticketId: '', state: 'ready', summary: '好了' })).toThrow('report:missing-field')
  })

  it('PR 编号被归一成数字', () => {
    const payload = normalizeReportPayload({ ticketId: 'tk-1', state: 'ready', summary: '好了', prNumber: '42' })
    expect(payload.prNumber).toBe(42)
  })

  it('确认过的输入 id 原样保留', () => {
    const payload = normalizeReportPayload({ ticketId: 'tk-1', state: 'ready', summary: '好了', ackedInputs: ['in_1'] })
    expect(payload.ackedInputs).toEqual(['in_1'])
  })
})
