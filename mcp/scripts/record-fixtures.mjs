#!/usr/bin/env node
/**
 * Records real API responses into test/fixtures so the contract tests can replay
 * them offline.
 *
 * This needs network access to the API host, which build sandboxes and CI
 * runners inside restricted networks usually do not have. Run it on a machine
 * (or CI job) that can reach https://beaconcha.in:
 *
 *   cd mcp
 *   npm run record:fixtures                 # all plan entries
 *   npm run record:fixtures -- --only gas   # subset, matched on name or path
 *   npm run record:fixtures -- --strict     # fail if any single endpoint fails
 *
 * Endpoints that reject anonymous callers (rate limits, key required) are
 * reported and skipped, and the fixtures that did land are kept. Pass --strict
 * when you want a partial run to fail.
 *
 * Fixtures are committed, so `npm test` keeps validating the tools against real
 * payload shapes without any network access.
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BeaconchainClient } from '../src/client.js'
import { readConfig } from '../src/config.js'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const FIXTURE_DIR = join(ROOT, 'test/fixtures')

const args = process.argv.slice(2)
const onlyIndex = args.indexOf('--only')
const only = onlyIndex >= 0 ? args[onlyIndex + 1] : undefined
const strict = args.includes('--strict')

const slug = (value) =>
  value
    .replace(/^\/api\/v1\//, '')
    .replace(/[^a-z0-9]+/gi, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()

/**
 * Endpoints worth pinning: one per response shape that the tools depend on.
 * Entries that need identifiers we cannot guess (tx hashes, addresses) are left
 * out on purpose.
 */
function buildPlan({ slot, epoch, period }) {
  const plan = [
    { name: 'latest-state', tool: 'get_latest_state', path: '/api/v1/latestState' },
    { name: 'gas-now', tool: 'get_gas_now', path: '/api/v1/execution/gasnow' },
    { name: 'validators-queue', tool: 'get_validators_queue', path: '/api/v1/validators/queue' },
    {
      name: 'validators',
      tool: 'get_validators',
      path: '/api/v1/validator/1',
    },
    {
      name: 'validator-performance',
      tool: 'get_validator_performance',
      path: '/api/v1/validator/1/performance',
    },
    {
      name: 'validator-balance-history',
      tool: 'get_validator_balance_history',
      path: '/api/v1/validator/1/balancehistory',
      query: { limit: 5 },
    },
    {
      name: 'validator-attestation-effectiveness',
      tool: 'get_validator_attestation_effectiveness',
      path: '/api/v1/validator/1/attestationeffectiveness',
    },
    { name: 'epoch', tool: 'get_epoch', path: `/api/v1/epoch/${epoch}` },
  ]

  if (slot) {
    plan.push(
      { name: 'slot', tool: 'get_slot', path: `/api/v1/slot/${slot}` },
      { name: 'slot-withdrawals', tool: 'get_slot_withdrawals', path: `/api/v1/slot/${slot}/withdrawals` },
      { name: 'slot-attestations', tool: 'get_slot_attestations', path: `/api/v1/slot/${slot}/attestations` },
      { name: 'epoch-slots', tool: 'get_epoch_slots', path: `/api/v1/epoch/${epoch}/slots` }
    )
  }
  if (period !== undefined) {
    plan.push({
      name: 'sync-committee',
      tool: 'get_sync_committee',
      path: `/api/v1/sync_committee/${period}`,
    })
  }
  plan.push({ name: 'chart-validators', tool: 'get_chart', path: '/api/v1/chart/validators' })
  return plan
}

function currentSlotOf(latest) {
  if (!latest || typeof latest !== 'object') return undefined
  const value = latest.currentSlot ?? latest.current_slot ?? latest.slot
  return Number.isFinite(Number(value)) ? Number(value) : undefined
}

function currentEpochOf(latest) {
  if (!latest || typeof latest !== 'object') return undefined
  const value = latest.currentEpoch ?? latest.current_epoch ?? latest.epoch
  return Number.isFinite(Number(value)) ? Number(value) : undefined
}

async function main() {
  const config = readConfig()
  const client = new BeaconchainClient({
    apiUrl: config.apiUrl,
    apiKey: config.apiKey,
    timeoutMs: Math.max(config.timeoutMs, 15000),
    userAgent: config.userAgent,
    maxRetries: 2,
  })

  process.stderr.write(`recording fixtures from ${config.apiUrl}\n`)

  let latest
  try {
    latest = await client.requestData('/api/v1/latestState')
  } catch (error) {
    const status = error.status ? ` (HTTP ${error.status})` : ''
    process.stderr.write(
      `could not read ${config.apiUrl}/api/v1/latestState${status}: ${error.message}\n` +
        (error.status
          ? 'The host answered but rejected the request: check BEACONCHAIN_API_KEY and the\n' +
            'rate limit for this IP.\n'
          : 'Recording needs network access to the API host. Run this on a machine or CI job\n' +
            'that can reach it, or point BEACONCHAIN_API_URL at a reachable explorer.\n')
    )
    process.exitCode = 1
    return
  }

  const currentSlot = currentSlotOf(latest)
  const currentEpoch = currentEpochOf(latest)
  const slot = Number.isFinite(currentSlot) && currentSlot > 10 ? currentSlot - 10 : undefined
  const epoch = Number.isFinite(currentEpoch) && currentEpoch > 2 ? currentEpoch - 2 : 'finalized'
  const period = Number.isFinite(currentEpoch) ? Math.floor(currentEpoch / 256) : undefined

  const plan = buildPlan({ slot, epoch, period }).filter(
    (entry) => !only || entry.name.includes(only) || entry.path.includes(only)
  )
  if (!plan.length) {
    process.stderr.write(`no plan entry matched "${only}"\n`)
    process.exitCode = 1
    return
  }

  await mkdir(FIXTURE_DIR, { recursive: true })

  let written = 0
  const failures = []
  for (const entry of plan) {
    const recordedAt = new Date().toISOString()
    try {
      const envelope = await client.request(entry.path, { query: entry.query })
      const fixture = {
        recordedAt,
        apiUrl: config.apiUrl,
        tool: entry.tool,
        request: { method: 'GET', path: entry.path, query: entry.query || {} },
        response: { status: envelope.status, data: envelope.data },
      }
      const file = join(FIXTURE_DIR, `${slug(entry.name)}.json`)
      await writeFile(file, `${JSON.stringify(fixture, null, 2)}\n`)
      written += 1
      process.stderr.write(`  wrote ${relative(ROOT, file)}\n`)
    } catch (error) {
      failures.push(`${entry.name}: ${error.message}`)
      process.stderr.write(`  failed ${entry.name}: ${error.message}\n`)
    }
  }

  process.stderr.write(`\nrecorded ${written}/${plan.length} fixtures into test/fixtures\n`)
  if (failures.length) {
    process.stderr.write(`failures:\n${failures.map((failure) => `  - ${failure}`).join('\n')}\n`)
    if (strict || !written) {
      process.stderr.write('failing because no fixtures were written or --strict was passed\n')
      process.exitCode = 1
    }
  }
  if (written) {
    process.stderr.write('commit the fixtures so offline tests can replay them\n')
  }
}

main()
