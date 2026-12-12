import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { createServer, toResult } from '../src/server.js'
import { SPEC_FILE, ok, startFakeApi } from './helpers.js'

const PUBKEY = `0x${'ab'.repeat(48)}`

let api
let server
let client

const config = () => ({
  apiUrl: api.url,
  apiKey: 'test-api-key',
  timeoutMs: 5000,
  maxResponseChars: 60000,
  openApiFile: SPEC_FILE,
  userAgent: 'beaconchain-mcp-test',
})

async function connect(configOverrides = {}) {
  const mcpServer = createServer({ config: { ...config(), ...configOverrides } })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const mcpClient = new Client({ name: 'test-client', version: '1.0.0' })
  await Promise.all([mcpServer.connect(serverTransport), mcpClient.connect(clientTransport)])
  return { server: mcpServer, client: mcpClient }
}

const textOf = (result) => result.content.map((item) => item.text).join('\n')

before(async () => {
  api = await startFakeApi((request) => {
    if (request.path === '/llms.txt') {
      return { status: 200, contentType: 'text/plain', body: '# beaconcha.in API\n\n> test index' }
    }
    if (request.path === '/api/v1/latestState') return ok({ currentSlot: 42, currentEpoch: 1 })
    if (request.path === '/api/v1/slot/1') return ok({ slot: 1, status: 'proposed' })
    if (request.path === '/api/v1/validator/1,2') return ok([{ index: 1 }, { index: 2 }])
    if (request.path === '/api/v1/validator' && request.method === 'POST') {
      return ok(Array.from({ length: 30 }, (_, index) => ({ index })))
    }
    if (request.path === '/api/v1/validator/999') {
      return { status: 400, body: { status: 'ERROR: invalid validator-parameter', data: null } }
    }
    if (request.path === '/api/v1/validator/1/balancehistory') {
      return ok([{ epoch: 1, balance: 32000000000 }])
    }
    return { status: 404, body: { status: 'ERROR: not found', data: null } }
  })
  ;({ server, client } = await connect())
})

after(async () => {
  await client.close()
  await server.close()
  await api.close()
})

describe('tool registration', () => {
  it('exposes the curated tools plus the discovery tools', async () => {
    const { tools } = await client.listTools()
    const names = tools.map((tool) => tool.name)
    for (const expected of [
      'get_api_overview',
      'search_api_endpoints',
      'get_api_endpoint',
      'call_api_endpoint',
      'get_latest_state',
      'get_slot',
      'get_validators',
      'get_validator_balance_history',
      'get_validators_queue',
      'get_gas_now',
      'lookup_ens',
    ]) {
      assert.ok(names.includes(expected), `missing tool ${expected}`)
    }
    assert.ok(names.length >= 25, `expected at least 25 tools, got ${names.length}`)
    for (const tool of tools) {
      assert.ok(tool.description && tool.description.length > 30, `${tool.name} needs a description`)
      assert.ok(tool.inputSchema, `${tool.name} needs an input schema`)
    }
  })

  it('marks every tool as read only', async () => {
    const { tools } = await client.listTools()
    for (const tool of tools) {
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} should be read only`)
    }
  })
})

describe('data tools', () => {
  it('gets the latest state', async () => {
    const result = await client.callTool({ name: 'get_latest_state', arguments: {} })
    assert.equal(result.isError, undefined)
    assert.deepEqual(JSON.parse(textOf(result)), { currentSlot: 42, currentEpoch: 1 })
    assert.equal(api.requests.at(-1).headers.apikey, 'test-api-key')
  })

  it('gets a slot and returns only the data payload', async () => {
    const result = await client.callTool({ name: 'get_slot', arguments: { slotOrHash: '1' } })
    assert.equal(api.requests.at(-1).path, '/api/v1/slot/1')
    assert.deepEqual(JSON.parse(textOf(result)), { slot: 1, status: 'proposed' })
  })

  it('passes query parameters through', async () => {
    await client.callTool({
      name: 'get_validator_balance_history',
      arguments: { indexOrPubkey: '1', limit: 10, latest_epoch: 5 },
    })
    assert.deepEqual(api.requests.at(-1).query, { limit: '10', latest_epoch: '5' })
  })

  it('batches multiple identifiers into one GET', async () => {
    const result = await client.callTool({ name: 'get_validators', arguments: { identifiers: ['1', '2'] } })
    const request = api.requests.at(-1)
    assert.equal(request.method, 'GET')
    assert.equal(request.path, '/api/v1/validator/1,2')
    assert.equal(JSON.parse(textOf(result)).length, 2)
  })

  it('switches to POST when the identifier list is too long for a url', async () => {
    const identifiers = Array.from({ length: 30 }, () => PUBKEY)
    const result = await client.callTool({ name: 'get_validators', arguments: { identifiers } })
    const request = api.requests.at(-1)
    assert.equal(request.method, 'POST')
    assert.equal(request.path, '/api/v1/validator')
    assert.equal(request.body.indicesOrPubkey.split(',').length, 30)
    assert.equal(JSON.parse(textOf(result)).length, 30)
  })
})

describe('error handling', () => {
  it('reports API errors with an actionable hint', async () => {
    const result = await client.callTool({ name: 'get_validators', arguments: { identifiers: ['999'] } })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /invalid validator-parameter/)
    assert.match(textOf(result), /Hint: Check the parameter format/)
  })

  it('rejects more than 100 identifiers before calling the API', async () => {
    const identifiers = Array.from({ length: 101 }, (_, index) => String(index))
    const before = api.requests.length
    const result = await client.callTool({ name: 'get_validators', arguments: { identifiers } })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /up to 100 identifiers/)
    assert.equal(api.requests.length, before)
  })

  it('rejects endpoints that are not in the spec', async () => {
    const result = await client.callTool({
      name: 'call_api_endpoint',
      arguments: { path: '/api/v1/not-a-real-endpoint' },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /not a documented endpoint/)
  })

  it('rejects paths outside the api namespace', async () => {
    const result = await client.callTool({
      name: 'call_api_endpoint',
      arguments: { path: '/admin/secret' },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /must start with \/api\//)
  })
})

describe('discovery tools', () => {
  it('serves the llms.txt index from the API host', async () => {
    const result = await client.callTool({ name: 'get_api_overview', arguments: {} })
    assert.match(textOf(result), /test index/)
  })

  it('searches the spec', async () => {
    const result = await client.callTool({
      name: 'search_api_endpoints',
      arguments: { query: 'validator balance history' },
    })
    assert.match(textOf(result), /listValidatorBalanceHistory/)
    assert.match(textOf(result), /\/api\/v1\/validator\/\{indexOrPubkey\}\/balancehistory/)
  })

  it('describes an endpoint by operationId and by path', async () => {
    const byId = await client.callTool({
      name: 'get_api_endpoint',
      arguments: { operationId: 'getValidators' },
    })
    assert.match(textOf(byId), /indexOrPubkey \(path, required/)

    const byPath = await client.callTool({
      name: 'get_api_endpoint',
      arguments: { method: 'GET', path: '/api/v1/slot/12345' },
    })
    assert.match(textOf(byPath), /GET \/api\/v1\/slot\/\{slotOrHash\}/)
  })

  it('suggests alternatives for unknown operation ids', async () => {
    const result = await client.callTool({
      name: 'get_api_endpoint',
      arguments: { operationId: 'getValidatorBalanceHistory' },
    })
    assert.equal(result.isError, true)
    assert.match(textOf(result), /Closest matches:/)
  })

  it('calls documented endpoints through the generic tool', async () => {
    const result = await client.callTool({
      name: 'call_api_endpoint',
      arguments: { path: '/api/v1/validator/1/balancehistory', query: { limit: 1 } },
    })
    assert.equal(result.isError, undefined)
    assert.deepEqual(JSON.parse(textOf(result)), [{ epoch: 1, balance: 32000000000 }])
    assert.deepEqual(api.requests.at(-1).query, { limit: '1' })
  })
})

describe('output shaping', () => {
  it('truncates oversized arrays with pagination metadata', () => {
    const items = Array.from({ length: 5000 }, (_, index) => ({ index, pubkey: PUBKEY }))
    const result = toResult(items, { maxResponseChars: 2000 })
    const parsed = JSON.parse(result.content[0].text)
    assert.equal(parsed.truncated, true)
    assert.equal(parsed.total_items, 5000)
    assert.ok(parsed.returned_items > 0 && parsed.returned_items < 5000)
    assert.match(parsed.note, /offset\/limit/)
  })

  it('passes small payloads through untouched', () => {
    const result = toResult({ ok: true }, { maxResponseChars: 2000 })
    assert.equal(result.content[0].text, JSON.stringify({ ok: true }, null, 2))
  })
})
