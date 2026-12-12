/**
 * Replays fixtures recorded from the live API (`npm run record:fixtures`).
 *
 * Fixtures are optional: when the directory is empty these tests skip and say so,
 * because recording needs network access to the API host. When fixtures are
 * present, every recorded payload has to (a) come from a documented endpoint,
 * (b) come back out of the tool unchanged and (c) keep the fields the tools rely
 * on. That is the shape-drift alarm for upstream API changes.
 */

import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it } from 'node:test'
import yaml from 'js-yaml'
import { toResult } from '../src/server.js'
import { ApiSpec } from '../src/spec.js'
import { createReadTools } from '../src/tools.js'
import { SPEC_FILE, probeArgs as proxy } from './helpers.js'

const FIXTURE_DIR = fileURLToPath(new URL('./fixtures', import.meta.url))

const spec = new ApiSpec(yaml.load(await readFile(SPEC_FILE, 'utf8')))
const tools = new Map(createReadTools().map((tool) => [tool.name, tool]))

async function loadFixtures() {
  let names = []
  try {
    names = (await readdir(FIXTURE_DIR)).filter((name) => name.endsWith('.json')).sort()
  } catch {
    return []
  }
  return Promise.all(
    names.map(async (name) => ({
      name,
      fixture: JSON.parse(await readFile(join(FIXTURE_DIR, name), 'utf8')),
    }))
  )
}

const fixtures = await loadFixtures()

describe('recorded fixtures', { skip: fixtures.length === 0 ? 'no fixtures recorded yet - run `npm run record:fixtures` where the API is reachable' : false }, () => {
  it('are fresh enough to be meaningful', () => {
    const stale = fixtures.filter(({ fixture }) => {
      const recordedAt = Date.parse(fixture.recordedAt)
      if (!Number.isFinite(recordedAt)) return true
      const ageDays = (Date.now() - recordedAt) / 86400000
      return ageDays > 180
    })
    assert.deepEqual(stale.map(({ name }) => name), [], 're-record fixtures older than 180 days')
  })

  it('come from documented endpoints', () => {
    const undocumented = fixtures
      .filter(({ fixture }) => !spec.findByMethodAndPath(fixture.request.method || 'GET', fixture.request.path))
      .map(({ name, fixture }) => `${name}: ${fixture.request.path}`)
    assert.deepEqual(undocumented, [], 'fixtures must be recorded from documented paths')
  })

  it('keep their envelope shape', () => {
    for (const { name, fixture } of fixtures) {
      assert.ok(fixture.response, `${name} has no response`)
      assert.equal(typeof fixture.response.status, 'string', `${name} should carry an envelope status`)
      assert.ok('data' in fixture.response, `${name} should carry a data field`)
    }
  })

  it('replay through their tool unchanged', async () => {
    for (const { name, fixture } of fixtures) {
      const tool = tools.get(fixture.tool)
      if (!tool) continue

      const calls = []
      const ctx = {
        config: { apiUrl: 'https://example.test', userAgent: 'test', timeoutMs: 1000, maxResponseChars: 1_000_000 },
        getSpec: async () => spec,
        client: {
          request: async (path, options = {}) => {
            calls.push({ path, ...options })
            return fixture.response
          },
        },
      }

      const data = await tool.handler(proxy, ctx)
      assert.equal(calls.length, 1, `${name} should make one call`)
      // The tool builds its path from arguments, so compare the endpoint the two
      // paths resolve to rather than their literal values.
      const called = spec.findByMethodAndPath(calls[0].method || 'GET', calls[0].path)
      const recorded = spec.findByMethodAndPath(fixture.request.method || 'GET', fixture.request.path)
      assert.ok(called, `${name} calls an undocumented path: ${calls[0].path}`)
      assert.equal(called.path, recorded.path, `${name} should call the recorded endpoint`)

      const formatted = toResult(data, { maxResponseChars: 1_000_000 })
      assert.deepEqual(JSON.parse(formatted.content[0].text), fixture.response.data, `${name} was altered by the formatter`)
    }
  })

  it('expose the fields the tools describe', () => {
    const byTool = new Map(fixtures.map(({ name, fixture }) => [fixture.tool, { name, fixture }]))

    const validators = byTool.get('get_validators')
    if (validators) {
      const data = validators.fixture.response.data
      const first = Array.isArray(data) ? data[0] : data
      assert.ok(first, 'get_validators fixture has no validator')
      for (const field of ['validatorindex', 'pubkey', 'balance', 'status']) {
        assert.ok(field in first, `validator payload lost the "${field}" field`)
      }
    }

    const slot = byTool.get('get_slot')
    if (slot) {
      const data = slot.fixture.response.data
      for (const field of ['slot', 'status']) {
        assert.ok(field in data, `slot payload lost the "${field}" field`)
      }
    }

    const queue = byTool.get('get_validators_queue')
    if (queue) {
      const data = queue.fixture.response.data
      assert.equal(typeof data, 'object', 'queue payload should be an object')
    }
  })
})
