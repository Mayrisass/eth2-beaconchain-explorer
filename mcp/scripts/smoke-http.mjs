#!/usr/bin/env node
/**
 * Checks a running HTTP deployment end to end: the health probe, the MCP
 * handshake and the tool list. Runs against a locally started server, a
 * container, or a deployed URL.
 *
 *   node scripts/smoke-http.mjs http://127.0.0.1:3000
 *
 * Exits 1 with a single line explaining what failed, so CI can surface it.
 */
import { readFile } from 'node:fs/promises'
import { createReadTools } from '../src/tools.js'

const PROTOCOL_VERSION = '2025-06-18'
const STARTUP_TIMEOUT_MS = 30_000
const base = (process.argv[2] || 'http://127.0.0.1:3000').replace(/\/+$/, '')

const pkg = JSON.parse(
  await readFile(new URL('../package.json', import.meta.url), 'utf8')
)

function fail(message) {
  process.stderr.write(`SMOKE FAILED: ${message}\n`)
  process.exit(1)
}

function parseBody(text) {
  const trimmed = text.trim()
  if (!trimmed.startsWith('data:')) return JSON.parse(trimmed)
  // Server-sent events: take the last data line.
  const lines = trimmed.split('\n').filter((line) => line.startsWith('data:'))
  return JSON.parse(lines[lines.length - 1].slice('data:'.length).trim())
}

async function get(path) {
  const response = await fetch(`${base}${path}`, {
    signal: AbortSignal.timeout(5_000),
  })
  const text = await response.text()
  if (!response.ok) fail(`GET ${path} returned ${response.status}: ${text.slice(0, 300)}`)
  return text
}

async function call(body) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  })
  const text = await response.text()
  if (!response.ok) fail(`POST /mcp ${body.method} returned ${response.status}: ${text.slice(0, 300)}`)
  try {
    return parseBody(text)
  } catch {
    fail(`POST /mcp ${body.method} did not return JSON: ${text.slice(0, 300)}`)
  }
}

// 1. The probe has to answer before the protocol is worth testing.
let health
const deadline = Date.now() + STARTUP_TIMEOUT_MS
while (Date.now() < deadline) {
  try {
    health = JSON.parse(await get('/healthz'))
    break
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 1_000))
  }
}
if (!health) fail(`/healthz did not answer within ${STARTUP_TIMEOUT_MS / 1_000}s`)
if (health.status !== 'OK') fail(`/healthz reported ${JSON.stringify(health)}`)
if (health.version !== pkg.version) {
  fail(`/healthz reports version ${health.version}, package.json says ${pkg.version}`)
}
process.stdout.write(`healthz ok (${health.version})\n`)

// 2. Handshake.
const initialized = await call({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: PROTOCOL_VERSION,
    capabilities: {},
    clientInfo: { name: 'smoke', version: pkg.version },
  },
})
const protocol = initialized.result?.protocolVersion
if (protocol !== PROTOCOL_VERSION) {
  fail(`initialize negotiated ${protocol ?? 'nothing'}: ${JSON.stringify(initialized).slice(0, 300)}`)
}
const serverName = initialized.result?.serverInfo?.name
process.stdout.write(`initialize ok (${protocol}, ${serverName})\n`)

// 3. Every tool the source defines has to be served.
const listed = await call({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
const served = (listed.result?.tools || []).map((tool) => tool.name)
const expected = createReadTools().map((tool) => tool.name)
const missing = expected.filter((name) => !served.includes(name))
const unexpected = served.filter((name) => !expected.includes(name))
if (missing.length) fail(`${missing.length} tools missing from tools/list: ${missing.join(', ')}`)
if (unexpected.length) fail(`tools/list serves unknown tools: ${unexpected.join(', ')}`)
if (!served.length) fail('tools/list returned no tools')
process.stdout.write(`tools ok (${served.length} served, ${expected.length} defined)\n`)
process.stdout.write(`SMOKE OK ${base}\n`)
