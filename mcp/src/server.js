/**
 * Builds the MCP server: registers every tool, converts API data into tool
 * results, and turns failures into readable, actionable error results.
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { BeaconchainApiError, BeaconchainClient } from './client.js'
import { readConfig, VERSION } from './config.js'
import { loadSpec } from './spec.js'
import { createReadTools } from './tools.js'

const INSTRUCTIONS = `beaconcha.in MCP server - Ethereum beacon chain explorer API.

Workflow:
1. Unsure which data exists? Call get_api_overview once, then search_api_endpoints.
2. Prefer the dedicated tools (get_slot, get_validators, get_validator_balance_history, ...) over call_api_endpoint.
3. Use get_latest_state or the keywords "latest"/"finalized" instead of guessing the current epoch or slot.

Conventions:
- Validator identifiers are indices ("12345") or 0x-prefixed 48 byte BLS pubkeys; comma separated lists up to 100 items.
- Balances and rewards are in gwei unless the field name says "ether". Timestamps are unix seconds unless the field is an ISO string.
- Responses use the envelope {"status": "OK", "data": ...}; the tools return only the data payload.
- Free tier: 10 requests per minute per IP, responses cached for 1 minute. Batch identifiers instead of looping.
- On HTTP 429, wait before retrying. Set BEACONCHAIN_API_KEY for higher limits.`

function textResult(text) {
  return { content: [{ type: 'text', text }] }
}

/**
 * Formats tool output. Large arrays are trimmed to fit the output budget, with
 * metadata so the model knows it has to paginate for the rest.
 */
export function toResult(value, { maxResponseChars = 60000 } = {}) {
  if (typeof value === 'string') return textResult(value)
  const json = JSON.stringify(value, null, 2) ?? 'null'
  if (json.length <= maxResponseChars) return textResult(json)

  if (Array.isArray(value) && value.length > 1) {
    const items = []
    let size = 0
    for (const item of value) {
      const itemSize = (JSON.stringify(item, null, 2) || '').length
      if (items.length && size + itemSize > maxResponseChars * 0.9) break
      items.push(item)
      size += itemSize
    }
    return textResult(
      JSON.stringify(
        {
          truncated: true,
          total_items: value.length,
          returned_items: items.length,
          note: 'Output truncated to fit the tool response limit. Use offset/limit parameters to page through the remaining items.',
          items,
        },
        null,
        2
      )
    )
  }

  return textResult(
    `${json.slice(0, maxResponseChars)}\n... (truncated at ${maxResponseChars} characters; narrow the request with pagination parameters)`
  )
}

export function errorResult(error) {
  const text =
    error instanceof BeaconchainApiError
      ? error.toUserMessage()
      : `Error: ${error?.message || String(error)}`
  return { content: [{ type: 'text', text }], isError: true }
}

/** Lazily loads the OpenAPI spec once per process, retrying after failures. */
export function createSpecProvider({ config, fetchImpl }) {
  let spec
  let pending
  return async function getSpec() {
    if (spec) return spec
    if (!pending) {
      pending = loadSpec({
        openApiFile: config.openApiFile,
        apiUrl: config.apiUrl,
        fetchImpl,
        timeoutMs: config.timeoutMs,
      }).then(
        (loaded) => {
          spec = loaded
          return loaded
        },
        (error) => {
          pending = undefined
          throw new Error(`could not load the OpenAPI specification: ${error.message}`)
        }
      )
    }
    return pending
  }
}

/**
 * @param {object} options
 * @param {ReturnType<typeof readConfig>} [options.config]
 * @param {BeaconchainClient} [options.client]      injectable for tests
 * @param {Function} [options.fetchImpl]            injectable for tests
 * @param {Array} [options.tools]                   injectable for tests
 */
export function createServer({ config = readConfig(), client, fetchImpl, tools } = {}) {
  const apiClient =
    client ||
    new BeaconchainClient({
      apiUrl: config.apiUrl,
      apiKey: config.apiKey,
      timeoutMs: config.timeoutMs,
      userAgent: config.userAgent,
      fetchImpl,
      cacheTtlMs: config.cacheTtlMs,
      requestsPerMinute: config.requestsPerMinute,
      maxRetries: config.maxRetries,
    })

  const ctx = {
    client: apiClient,
    config,
    getSpec: createSpecProvider({ config, fetchImpl }),
  }

  const server = new McpServer(
    { name: 'beaconchain', title: 'beaconcha.in API', version: VERSION },
    { instructions: INSTRUCTIONS }
  )

  for (const tool of tools || createReadTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.input || {},
        annotations: tool.annotations,
      },
      async (args) => {
        try {
          const value = await tool.handler(args || {}, ctx)
          return toResult(value, { maxResponseChars: config.maxResponseChars })
        } catch (error) {
          return errorResult(error)
        }
      }
    )
  }

  return server
}
