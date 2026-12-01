import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { errorMessage, noopLogger, type Logger } from '@router-agent/infra/logger.js'
import type { CoreService } from '../service.js'
import { defaultServiceConfig, type ServiceConfig } from '../config.js'

/**
 * 核心服务的 HTTP 出口。
 *
 * 只有一种协议：JSON 进 JSON 出。通道、执行者与面板都走这一套，
 * 没有任何一条路径要求对方是本进程内的函数调用。
 */

export interface CoreServerOptions {
  service: CoreService
  /** 访问令牌；不配则不校验（只允许绑回环地址）。 */
  token?: string
  logger?: Logger
  /** 允许的跨域来源；面板走宿主代理时用不到。 */
  corsOrigin?: string
}

interface RouteContext {
  req: IncomingMessage
  res: ServerResponse
  url: URL
  params: string[]
  body: () => Promise<unknown>
}

interface Route {
  method: string
  match: (path: string) => string[] | null
  handle: (ctx: RouteContext) => Promise<void>
}

/** 错误码 → HTTP 状态码。 */
const STATUS_BY_ERROR: Record<string, number> = {
  'message:invalid': 400,
  'message:missing-field': 400,
  'report:invalid': 400,
  'report:missing-field': 400,
  'report:invalid-state': 400,
  'ticket:not-found': 404,
  'ticket:closed': 409,
  'ticket:pr-open': 409,
  'ticket:already-claimed': 409,
  'assignment:not-found': 404,
  'executor:not-found': 404,
  'auth:required': 401,
  'not-found': 404,
}

function exact(path: string): (candidate: string) => string[] | null {
  return candidate => (candidate === path ? [] : null)
}

function pattern(regexp: RegExp): (candidate: string) => string[] | null {
  return candidate => {
    const match = regexp.exec(candidate)
    return match ? match.slice(1) : null
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body ?? {})
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(text)
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += (chunk as Buffer).length
    if (size > 1_000_000) throw new Error('payload:too-large')
    chunks.push(chunk as Buffer)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  return JSON.parse(text)
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

export function createCoreServer(options: CoreServerOptions): Server {
  const logger = options.logger ?? noopLogger
  const service = options.service

  const routes: Route[] = [
    {
      method: 'GET',
      match: exact('/v1/health'),
      handle: async ({ res }) => send(res, 200, { ok: true }),
    },
    {
      method: 'POST',
      match: exact('/v1/messages'),
      handle: async ({ res, body }) => {
        const result = await service.ingestMessage(await body() as never)
        send(res, 202, result)
      },
    },
    {
      method: 'GET',
      match: exact('/v1/tickets'),
      handle: async ({ res, url }) => {
        const tickets = await service.listTickets({
          ...(url.searchParams.get('stage') ? { stage: url.searchParams.get('stage') as never } : {}),
          ...(url.searchParams.get('conversationId') ? { conversationId: url.searchParams.get('conversationId')! } : {}),
          ...(url.searchParams.get('executorId') ? { executorId: url.searchParams.get('executorId')! } : {}),
          ...(url.searchParams.get('project') ? { project: url.searchParams.get('project')! } : {}),
          ...(url.searchParams.get('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
        })
        send(res, 200, { tickets })
      },
    },
    {
      method: 'POST',
      match: exact('/v1/tickets'),
      handle: async ({ res, body }) => {
        const ticket = await service.createTicket(await body() as never)
        send(res, 201, { ticket })
      },
    },
    {
      method: 'GET',
      match: pattern(/^\/v1\/tickets\/([^/]+)$/),
      handle: async ({ res, params }) => {
        const detail = await service.getTicket(params[0]!)
        if (!detail) {
          send(res, 404, { error: 'ticket:not-found' })
          return
        }
        send(res, 200, detail)
      },
    },
    {
      method: 'POST',
      match: pattern(/^\/v1\/tickets\/([^/]+)\/inputs$/),
      handle: async ({ res, params, body }) => {
        const doc = asRecord(await body())
        const input = await service.appendInput(params[0]!, {
          kind: (doc.kind as never) ?? 'followup',
          text: String(doc.text ?? ''),
          ...(doc.sourceKey ? { sourceKey: String(doc.sourceKey) } : {}),
        })
        send(res, 201, { input })
      },
    },
    {
      method: 'POST',
      match: pattern(/^\/v1\/tickets\/([^/]+)\/close$/),
      handle: async ({ res, params, body }) => {
        const doc = asRecord(await body())
        const ticket = await service.stopTicket(params[0]!, String(doc.reason ?? 'manual'))
        send(res, 200, { ticket })
      },
    },
    {
      method: 'GET',
      match: exact('/v1/outbox'),
      handle: async ({ res, url }) => {
        const items = await service.pollOutbox({
          ...(url.searchParams.get('channelKind') ? { channelKind: url.searchParams.get('channelKind')! } : {}),
          ...(url.searchParams.get('limit') ? { limit: Number(url.searchParams.get('limit')) } : {}),
        })
        send(res, 200, { items })
      },
    },
    {
      method: 'POST',
      match: pattern(/^\/v1\/outbox\/([^/]+)\/ack$/),
      handle: async ({ res, params }) => {
        await service.ackOutbox(params[0]!)
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'POST',
      match: pattern(/^\/v1\/outbox\/([^/]+)\/fail$/),
      handle: async ({ res, params, body }) => {
        const doc = asRecord(await body())
        await service.failOutbox(params[0]!, String(doc.error ?? 'unknown'))
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'POST',
      match: exact('/v1/executors/register'),
      handle: async ({ res, body }) => {
        await service.registerExecutor(await body() as never)
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'GET',
      match: exact('/v1/executors'),
      handle: async ({ res }) => send(res, 200, { executors: await service.listExecutors() }),
    },
    {
      method: 'GET',
      match: exact('/v1/executors/queue'),
      handle: async ({ res, url }) => {
        const executorId = url.searchParams.get('executorId') ?? ''
        const waitMs = Number(url.searchParams.get('wait') ?? 0)
        const items = await pollWithWait(() => service.pollWork(executorId), waitMs)
        send(res, 200, { items })
      },
    },
    {
      method: 'POST',
      match: exact('/v1/executors/claim'),
      handle: async ({ res, body }) => {
        const doc = asRecord(await body())
        const assignment = await service.claimWork({
          executorId: String(doc.executorId ?? ''),
          ticketId: String(doc.ticketId ?? ''),
          handle: String(doc.handle ?? ''),
          workdir: String(doc.workdir ?? ''),
        })
        send(res, 201, { assignment })
      },
    },
    {
      method: 'POST',
      match: exact('/v1/executors/heartbeat'),
      handle: async ({ res, body }) => {
        await service.heartbeat(await body() as never)
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'POST',
      match: pattern(/^\/v1\/executors\/assignments\/([^/]+)$/),
      handle: async ({ res, params, body }) => {
        const doc = asRecord(await body())
        await service.updateAssignment(params[0]!, {
          handle: String(doc.handle ?? ''),
          workdir: String(doc.workdir ?? ''),
        })
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'POST',
      match: exact('/v1/executors/ack'),
      handle: async ({ res, body }) => {
        const doc = asRecord(await body())
        await service.ackInputs(String(doc.assignmentId ?? ''), Array.isArray(doc.inputIds) ? (doc.inputIds as string[]) : [])
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'POST',
      match: exact('/v1/reports'),
      handle: async ({ res, body }) => {
        await service.report(await body() as never)
        send(res, 200, { ok: true })
      },
    },
    {
      method: 'GET',
      match: exact('/v1/config'),
      handle: async ({ res }) => send(res, 200, { config: await service.getConfig() }),
    },
    {
      method: 'PUT',
      match: exact('/v1/config'),
      handle: async ({ res, body }) => {
        const doc = asRecord(await body())
        const config: ServiceConfig = { ...defaultServiceConfig(), ...(doc as Partial<ServiceConfig>) }
        send(res, 200, { config: service.updateConfig(config) })
      },
    },
  ]

  const server = createServer((req, res) => {
    void handle(req, res).catch(error => {
      logger.error('core:request-failed', { message: errorMessage(error) })
      send(res, 500, { error: 'internal', message: errorMessage(error) })
    })
  })

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
    if (options.corsOrigin) {
      res.setHeader('Access-Control-Allow-Origin', options.corsOrigin)
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-ra-token')
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS')
      if (req.method === 'OPTIONS') {
        res.writeHead(204)
        res.end()
        return
      }
    }
    if (options.token && !authorized(req, options.token)) {
      send(res, 401, { error: 'auth:required', message: '缺少或错误的访问令牌' })
      return
    }
    const route = routes.find(item => item.method === req.method && item.match(url.pathname) !== null)
    if (!route) {
      send(res, 404, { error: 'not-found' })
      return
    }
    const params = route.match(url.pathname) ?? []
    try {
      await route.handle({
        req,
        res,
        url,
        params,
        body: () => readJson(req),
      })
    } catch (error) {
      const code = error instanceof Error ? error.message : 'internal'
      const status = STATUS_BY_ERROR[code] ?? (code.includes(':') ? 400 : 500)
      logger.warn('core:request-rejected', { code, status })
      send(res, status, { error: code, message: errorMessage(error) })
    }
  }

  return server
}

/** 访问令牌：Authorization 头优先，兼容面板与 CLI 用的 x-ra-token。 */
function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization
  if (typeof header === 'string' && header === `Bearer ${token}`) return true
  const alt = req.headers['x-ra-token']
  return typeof alt === 'string' && alt === token
}

/** 长轮询：没有活就隔一会儿再看，直到超时。 */
async function pollWithWait<T>(probe: () => Promise<T[]>, waitMs: number): Promise<T[]> {
  const deadline = Date.now() + Math.max(0, waitMs)
  for (;;) {
    const items = await probe()
    if (items.length > 0) return items
    if (Date.now() >= deadline) return items
    await new Promise(resolve => setTimeout(resolve, 500))
  }
}
