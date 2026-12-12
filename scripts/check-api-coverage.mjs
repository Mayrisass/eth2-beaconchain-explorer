#!/usr/bin/env node
/**
 * Guards the public API surface against documentation drift.
 *
 * Every route registered in cmd/explorer/main.go should be documented in the
 * OpenAPI spec (static/openapi/api/openapi.yaml) - otherwise it is invisible to
 * /api/v1/docs, /llms.txt, /llms-full.txt and the MCP server's discovery tools,
 * which all read the spec. Routes that are deliberately undocumented live in
 * ALLOWED_UNDOCUMENTED with a reason.
 *
 *   node scripts/check-api-coverage.mjs
 *   node scripts/check-api-coverage.mjs --json
 *
 * Exits non-zero when an undocumented public route, or a documented path without
 * a route, is found.
 */

import { readFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import yaml from 'js-yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const MAIN_GO = join(ROOT, 'cmd/explorer/main.go')
const SPEC_FILE = join(ROOT, 'static/openapi/api/openapi.yaml')

/**
 * Routes that intentionally have no OpenAPI entry. Keep this list short and
 * always explain why - a route here is invisible to API consumers.
 */
const ALLOWED_UNDOCUMENTED = [
  { pattern: /^\/api\/v1\/docs$/, reason: 'HTML API reference, not a JSON endpoint' },
  { pattern: /^\/api\/v1\/client\/metrics$/, reason: 'internal metrics, marked x-internal in the spec' },
  { pattern: /^\/api\/v1\/stripe\//, reason: 'billing webhook called by Stripe' },
  { pattern: /^\/api\/v1\/stats\//, reason: 'per API key usage statistics for the account page' },
  { pattern: /^\/api\/v1\/app\//, reason: 'frontend app data endpoint' },
  { pattern: /^\/api\/v1\/dashboard\//, reason: 'frontend dashboard data endpoints' },
  { pattern: /^\/api\/v1\/validator\/\{[^}]+\}\/widget$/, reason: 'frontend widget data endpoint' },
  { pattern: /^\/api\/v1\/user\//, reason: 'x-internal in the spec, so the bundler strips it from the public spec' },
  { pattern: /^\/api\/v1\/block\//, reason: 'deprecated aliases of /api/v1/slot/... routes, documented in prose' },
]

/** `/a/{x}/c` and `/a/{y}/c` describe the same route shape. */
function normalize(path) {
  return path
    .split('?')[0]
    .replace(/\/+$/, '')
    .replace(/\{[^}]*\}/g, '{}')
    .toLowerCase()
}

function readJson() {
  return process.argv.includes('--json')
}

/**
 * apiV1Router is mounted at /api/v1, so its handlers use relative paths, while
 * health checks are registered on the root router with a full path.
 */
function collectRoutes(source) {
  const routes = new Map()
  const add = (path) => routes.set(path, (routes.get(path) || 0) + 1)

  for (const match of source.matchAll(/apiV1Router\.HandleFunc\("([^"]+)"/g)) add(`/api/v1${match[1]}`)
  // apiV1AuthRouter is mounted at /api/v1/user, behind the auth middleware
  for (const match of source.matchAll(/apiV1AuthRouter\.HandleFunc\("([^"]+)"/g)) add(`/api/v1/user${match[1]}`)
  for (const match of source.matchAll(/\brouter\.HandleFunc\("(\/api\/[^"]+)"/g)) add(match[1])

  return routes
}

function main() {
  const routes = collectRoutes(readFileSync(MAIN_GO, 'utf8'))
  const spec = yaml.load(readFileSync(SPEC_FILE, 'utf8'))
  const specPaths = new Set(Object.keys(spec.paths || {}))

  const documented = new Set([...specPaths].map(normalize))
  const routeShapes = new Set([...routes.keys()].map(normalize))

  const undocumented = []
  for (const path of routes.keys()) {
    if (documented.has(normalize(path))) continue
    const allowed = ALLOWED_UNDOCUMENTED.find((entry) => entry.pattern.test(path))
    if (allowed) continue
    undocumented.push(path)
  }
  undocumented.sort()

  const orphans = [...specPaths].filter((path) => !routeShapes.has(normalize(path))).sort()

  const allowedCount = [...routes.keys()].filter((path) => {
    if (documented.has(normalize(path))) return false
    return ALLOWED_UNDOCUMENTED.some((entry) => entry.pattern.test(path))
  }).length

  if (readJson()) {
    console.log(
      JSON.stringify(
        {
          routes: routes.size,
          documentedPaths: specPaths.size,
          allowedUndocumented: allowedCount,
          undocumented,
          orphans,
        },
        null,
        2
      )
    )
  } else {
    console.log(`routes in cmd/explorer/main.go: ${routes.size}`)
    console.log(`paths in the OpenAPI spec:       ${specPaths.size}`)
    console.log(`intentionally undocumented:     ${allowedCount}`)

    if (undocumented.length) {
      console.log('\nRoutes that are not documented:')
      for (const path of undocumented) {
        console.log(`  ${path}`)
        console.log('    add an entry to static/openapi/api/openapi.yaml, or allowlist it in scripts/check-api-coverage.mjs')
      }
    }
    if (orphans.length) {
      console.log('\nDocumented paths without a matching route (stale docs):')
      for (const path of orphans) console.log(`  ${path}`)
    }
    if (!undocumented.length && !orphans.length) {
      console.log('\nAPI surface and documentation are in sync')
    }
  }

  if (undocumented.length || orphans.length) process.exitCode = 1
}

main()
