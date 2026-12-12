/**
 * End to end smoke test: spawns the real stdio entry point and talks to it with
 * the official client, which is exactly what an MCP host does.
 */

import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SPEC_FILE, ok, startFakeApi } from './helpers.js'

const ENTRY_POINT = fileURLToPath(new URL('../src/index.js', import.meta.url))

let api
let client

const textOf = (result) => result.content.map((item) => item.text).join('\n')

before(async () => {
  api = await startFakeApi((request) => {
    if (request.path === '/llms.txt') {
      return { status: 200, contentType: 'text/plain', body: '# beaconcha.in API\n\n> stdio index' }
    }
    if (request.path === '/api/v1/latestState') return ok({ currentSlot: 7 })
    if (request.path === '/api/v1/execution/gasnow') return ok({ rapid: 1, fast: 2 })
    return { status: 404, body: { status: 'ERROR: not found', data: null } }
  })

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [ENTRY_POINT],
    env: {
      ...process.env,
      BEACONCHAIN_API_URL: api.url,
      BEACONCHAIN_API_KEY: 'stdio-key',
      BEACONCHAIN_OPENAPI_FILE: SPEC_FILE,
    },
    stderr: 'pipe',
  })
  client = new Client({ name: 'stdio-test', version: '1.0.0' })
  await client.connect(transport)
})

after(async () => {
  if (client) await client.close()
  if (api) await api.close()
})

describe('stdio server', () => {
  it('serves the tool list over stdio', async () => {
    const { tools } = await client.listTools()
    assert.ok(tools.length >= 25)
    assert.ok(tools.some((tool) => tool.name === 'get_validators'))
  })

  it('calls the API with the configured key', async () => {
    const result = await client.callTool({ name: 'get_latest_state', arguments: {} })
    assert.deepEqual(JSON.parse(textOf(result)), { currentSlot: 7 })
    assert.equal(api.requests.at(-1).headers.apikey, 'stdio-key')
  })

  it('exposes server instructions to the host', async () => {
    const instructions = client.getInstructions()
    assert.match(instructions, /beaconcha.in MCP server/)
    assert.match(instructions, /10 requests per minute/)
  })

  it('returns errors without breaking the session', async () => {
    const failed = await client.callTool({
      name: 'call_api_endpoint',
      arguments: { path: '/api/v1/latestState/extra' },
    })
    assert.equal(failed.isError, true)

    const stillWorks = await client.callTool({ name: 'get_gas_now', arguments: {} })
    assert.deepEqual(JSON.parse(textOf(stillWorks)), { rapid: 1, fast: 2 })
  })
})
