#!/usr/bin/env node
/**
 * Entry point: serves the beaconcha.in MCP tools over stdio.
 *
 * stdout is reserved for the JSON-RPC stream, so all logging goes to stderr.
 */

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { readConfig } from './config.js'
import { createServer } from './server.js'

async function main() {
  const config = readConfig()
  const server = createServer({ config })
  const transport = new StdioServerTransport()

  const shutdown = async () => {
    try {
      await server.close()
    } finally {
      process.exit(0)
    }
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)

  await server.connect(transport)
  process.stderr.write(
    `beaconchain-mcp ready (api: ${config.apiUrl}, api key: ${config.apiKey ? 'set' : 'not set'})\n`
  )
}

main().catch((error) => {
  process.stderr.write(`beaconchain-mcp failed to start: ${error?.stack || error}\n`)
  process.exit(1)
})
