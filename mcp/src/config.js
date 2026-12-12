/**
 * Runtime configuration for the beaconcha.in MCP server.
 *
 * Everything is read from the environment so the server can be launched by an
 * MCP host (Claude Desktop, Cursor, VS Code, ...) without extra arguments:
 *
 *   BEACONCHAIN_API_URL             API base url, default https://beaconcha.in
 *   BEACONCHAIN_API_KEY             optional API key, sent as the `apikey` header
 *   BEACONCHAIN_TIMEOUT_MS          per request timeout, default 30000
 *   BEACONCHAIN_MAX_RESPONSE_CHARS  cap for tool output, default 60000
 *   BEACONCHAIN_OPENAPI_FILE        use a local OpenAPI file instead of fetching it
 */

import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const pkg = require('../package.json')

export const DEFAULT_API_URL = 'https://beaconcha.in'
export const VERSION = pkg.version || '0.0.0'

function positiveInteger(value, fallback) {
  const parsed = Number.parseInt(value ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

function normalizeApiUrl(value) {
  const raw = (value || DEFAULT_API_URL).trim().replace(/\/+$/, '')
  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
  try {
    return new URL(withProtocol).toString().replace(/\/+$/, '')
  } catch {
    throw new Error(`BEACONCHAIN_API_URL is not a valid url: ${value}`)
  }
}

export function readConfig(env = process.env) {
  return {
    apiUrl: normalizeApiUrl(env.BEACONCHAIN_API_URL),
    apiKey: (env.BEACONCHAIN_API_KEY || '').trim(),
    timeoutMs: positiveInteger(env.BEACONCHAIN_TIMEOUT_MS, 30000),
    maxResponseChars: positiveInteger(env.BEACONCHAIN_MAX_RESPONSE_CHARS, 60000),
    openApiFile: (env.BEACONCHAIN_OPENAPI_FILE || '').trim(),
    userAgent: `beaconchain-mcp/${VERSION} (+https://beaconcha.in)`,
  }
}
