#!/usr/bin/env node
/**
 * Streamable HTTP entry point: the same tools, reachable over the network.
 *
 * stdio (src/index.js) is right for desktop hosts. Web based MCP hosts
 * (claude.ai connectors, ChatGPT, anything that cannot spawn a process) need an
 * HTTP endpoint instead, which this provides at POST /mcp.
 *
 * The transport runs stateless: every request gets its own server instance, so
 * the deployment scales horizontally without sticky sessions. Credentials are
 * either the server's own BEACONCHAIN_API_KEY or a per-caller key passed as
 * `Authorization: Bearer <key>` / `x-beaconchain-apikey: <key>`.
 *
 *   BEACONCHAIN_HTTP_PORT                 default 3000
 *   BEACONCHAIN_HTTP_HOST                 default 0.0.0.0
 *   BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE  per IP budget, default 60, 0 disables
 *   BEACONCHAIN_HTTP_ALLOWED_ORIGINS      comma separated CORS origins, default *
 */

import { createServer as createHttpServer } from 'node:http'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { readConfig, VERSION } from './config.js'
import { createServer } from './server.js'

const MAX_BODY_BYTES = 1024 * 1024

/** Fixed window counter per client IP. Coarse, but enough to stop runaway loops. */
class IpRateLimiter {
  #limit
  #windowMs
  #hits = new Map()

  constructor(limitPerMinute, windowMs = 60000) {
    this.#limit = limitPerMinute
    this.#windowMs = windowMs
  }

  /** Returns true when the caller is still inside its budget. */
  allow(ip) {
    if (this.#limit <= 0) return true
    const now = Date.now()
    const entry = this.#hits.get(ip)
    if (!entry || entry.reset < now) {
      this.#hits.set(ip, { count: 1, reset: now + this.#windowMs })
      return true
    }
    entry.count += 1
    return entry.count <= this.#limit
  }
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve(undefined)
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new Error('request body is not valid JSON'))
      }
    })
    request.on('error', reject)
  })
}

function apiKeyFromRequest(request) {
  const header = request.headers['x-beaconchain-apikey']
  if (typeof header === 'string' && header.trim()) return header.trim()
  const authorization = request.headers.authorization
  if (typeof authorization === 'string' && /^bearer\s+/i.test(authorization)) {
    const token = authorization.replace(/^bearer\s+/i, '').trim()
    if (token) return token
  }
  return undefined
}

function jsonRpcError(response, status, message, code = -32000, headers = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: null })
  response.writeHead(status, { 'content-type': 'application/json', ...headers })
  response.end(body)
}

/**
 * @param {object} options
 * @param {ReturnType<typeof readConfig>} [options.config]
 * @param {number} [options.port]        0 picks a free port (used by tests)
 * @param {string} [options.host]
 */
export function startHttpServer({ config = readConfig(), port, host, env = process.env } = {}) {
  const httpConfig = {
    port: port ?? (Number.parseInt(env.BEACONCHAIN_HTTP_PORT ?? '', 10) || 3000),
    host: host ?? env.BEACONCHAIN_HTTP_HOST ?? '0.0.0.0',
    rateLimitPerMinute:
      env.BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE === undefined
        ? 60
        : Number.parseInt(env.BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE, 10) || 0,
    allowedOrigins: (env.BEACONCHAIN_HTTP_ALLOWED_ORIGINS || '*')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  }

  const limiter = new IpRateLimiter(httpConfig.rateLimitPerMinute)

  const server = createHttpServer(async (request, response) => {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`)
    const origin = request.headers.origin
    const allowOrigin =
      httpConfig.allowedOrigins.includes('*') || !origin
        ? httpConfig.allowedOrigins.includes('*')
          ? '*'
          : httpConfig.allowedOrigins[0]
        : httpConfig.allowedOrigins.find((allowed) => allowed === origin)

    const corsHeaders = {
      'access-control-allow-origin': allowOrigin || 'null',
      'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
      'access-control-allow-headers': 'content-type, accept, authorization, x-beaconchain-apikey, mcp-session-id, mcp-protocol-version',
      'access-control-expose-headers': 'mcp-session-id',
      vary: 'origin',
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204, corsHeaders)
      response.end()
      return
    }

    if (url.pathname === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json', ...corsHeaders })
      response.end(JSON.stringify({ status: 'OK', version: VERSION, tools: 'see /mcp' }))
      return
    }

    if (url.pathname !== '/mcp') {
      response.writeHead(404, { 'content-type': 'application/json', ...corsHeaders })
      response.end(JSON.stringify({ error: 'not found, use POST /mcp' }))
      return
    }

    for (const [header, value] of Object.entries(corsHeaders)) response.setHeader(header, value)

    if (request.method !== 'POST') {
      // Stateless deployments have no SSE stream to resume, so only POST is valid.
      jsonRpcError(response, 405, 'only POST is supported on /mcp in stateless mode', -32000, {
        allow: 'POST',
      })
      return
    }

    const ip = request.socket.remoteAddress || 'unknown'
    if (!limiter.allow(ip)) {
      jsonRpcError(response, 429, `rate limit exceeded for ${ip}`, -32000, { 'retry-after': '60' })
      return
    }

    let body
    try {
      body = await readBody(request)
    } catch (error) {
      jsonRpcError(response, 400, error.message, -32700)
      return
    }

    const callerKey = apiKeyFromRequest(request)
    const requestConfig = callerKey ? { ...config, apiKey: callerKey } : config

    const mcpServer = createServer({ config: requestConfig })
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    })

    response.on('close', () => {
      Promise.resolve(transport.close()).catch(() => {})
      Promise.resolve(mcpServer.close()).catch(() => {})
    })

    try {
      await mcpServer.connect(transport)
      await transport.handleRequest(request, response, body)
    } catch (error) {
      process.stderr.write(`beaconchain-mcp http error: ${error?.stack || error}\n`)
      if (!response.headersSent) {
        jsonRpcError(response, 500, 'internal error while handling the MCP request')
      }
    }
  })

  const ready = new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(httpConfig.port, httpConfig.host, () => {
      const address = server.address()
      process.stderr.write(
        `beaconchain-mcp http listening on ${httpConfig.host}:${address.port}/mcp (api: ${config.apiUrl})\n`
      )
      resolve(address.port)
    })
  })

  return {
    server,
    ready,
    port: () => (server.address() || {}).port,
    config: httpConfig,
    close: () =>
      ready
        .catch(() => {})
        .then(
          () =>
            new Promise((resolve) => {
              server.close(() => resolve())
            })
        ),
  }
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const instance = startHttpServer()
  const shutdown = () => {
    instance.close().finally(() => process.exit(0))
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}
