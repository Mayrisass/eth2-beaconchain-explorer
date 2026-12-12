/**
 * Tests for the Streamable HTTP entry point: a real HTTP server, real JSON-RPC
 * requests, and the per-caller API key / rate limit behaviour.
 */

import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { startHttpServer } from '../src/http.js'
import { SPEC_FILE, ok, startFakeApi } from './helpers.js'

let api
let httpServer

const baseConfig = () => ({
  apiUrl: api.url,
  apiKey: '',
  timeoutMs: 5000,
  maxResponseChars: 60000,
  openApiFile: SPEC_FILE,
  userAgent: 'beaconchain-mcp-test',
  cacheTtlMs: 0,
  requestsPerMinute: 0,
  maxRetries: 0,
})

const initializeBody = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'http-test', version: '1.0.0' },
  },
}

async function rpc(port, body, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  return { status: response.status, headers: response.headers, text, json: text ? JSON.parse(text) : undefined }
}

before(async () => {
  api = await startFakeApi((request) => {
    if (request.path === '/api/v1/latestState') return ok({ currentSlot: 99 })
    if (request.path === '/api/v1/execution/gasnow') return ok({ rapid: 1 })
    return { status: 404, body: { status: 'ERROR: not found', data: null } }
  })
  httpServer = startHttpServer({ config: baseConfig(), port: 0, host: '127.0.0.1' })
  await httpServer.ready
})

after(async () => {
  await httpServer.close()
  await api.close()
})

describe('streamable http transport', () => {
  it('answers health checks', async () => {
    const response = await fetch(`http://127.0.0.1:${httpServer.port()}/healthz`)
    const body = await response.json()
    assert.equal(response.status, 200)
    assert.equal(body.status, 'OK')
  })

  it('handles initialize and tools/list', async () => {
    const port = httpServer.port()
    const init = await rpc(port, initializeBody)
    assert.equal(init.status, 200)
    assert.equal(init.json.result.serverInfo.name, 'beaconchain')

    const list = await rpc(port, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const names = list.json.result.tools.map((tool) => tool.name)
    assert.ok(names.includes('get_latest_state'))
    assert.ok(names.length >= 40)
  })

  it('calls a tool end to end', async () => {
    const port = httpServer.port()
    const result = await rpc(port, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'get_latest_state', arguments: {} },
    })
    assert.equal(result.json.result.isError, undefined)
    assert.deepEqual(JSON.parse(result.json.result.content[0].text), { currentSlot: 99 })
  })

  it('forwards a per caller api key', async () => {
    const port = httpServer.port()
    await rpc(port, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_gas_now', arguments: {} } }, {
      'x-beaconchain-apikey': 'caller-key',
    })
    assert.equal(api.requests.at(-1).headers.apikey, 'caller-key')

    await rpc(port, { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_gas_now', arguments: {} } }, {
      authorization: 'Bearer bearer-key',
    })
    assert.equal(api.requests.at(-1).headers.apikey, 'bearer-key')
  })

  it('sets CORS headers and answers preflight', async () => {
    const response = await fetch(`http://127.0.0.1:${httpServer.port()}/mcp`, {
      method: 'OPTIONS',
      headers: { origin: 'https://example.test' },
    })
    assert.equal(response.status, 204)
    assert.equal(response.headers.get('access-control-allow-origin'), '*')
  })

  it('rejects non POST methods and unknown paths', async () => {
    const port = httpServer.port()
    const get = await fetch(`http://127.0.0.1:${port}/mcp`)
    assert.equal(get.status, 405)

    const missing = await fetch(`http://127.0.0.1:${port}/nope`)
    assert.equal(missing.status, 404)
  })

  it('rejects malformed JSON', async () => {
    const response = await fetch(`http://127.0.0.1:${httpServer.port()}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    })
    assert.equal(response.status, 400)
  })

  it('enforces the per IP budget', async () => {
    const limited = startHttpServer({
      config: baseConfig(),
      port: 0,
      host: '127.0.0.1',
      env: { BEACONCHAIN_HTTP_RATE_LIMIT_PER_MINUTE: '1' },
    })
    try {
      await limited.ready
      const first = await rpc(limited.port(), initializeBody)
      assert.equal(first.status, 200)
      const second = await rpc(limited.port(), initializeBody)
      assert.equal(second.status, 429)
      assert.equal(second.headers.get('retry-after'), '60')
    } finally {
      await limited.close()
    }
  })
})
