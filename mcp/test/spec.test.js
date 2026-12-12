import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import yaml from 'js-yaml'
import { ApiSpec, loadSpec, pathMatches } from '../src/spec.js'
import { SPEC_FILE } from './helpers.js'

const document = yaml.load(await readFile(SPEC_FILE, 'utf8'))
const spec = new ApiSpec(document)

describe('ApiSpec', () => {
  it('indexes every operation in the bundled spec', () => {
    assert.ok(spec.operationCount >= 40, `expected at least 40 operations, got ${spec.operationCount}`)
    assert.ok(spec.operations.some((operation) => operation.method === 'POST'))
  })

  it('finds operations by keyword', () => {
    const [first] = spec.search('balance history')
    assert.equal(first.operationId, 'listValidatorBalanceHistory')

    assert.equal(spec.search('gas')[0].path, '/api/v1/execution/gasnow')
    assert.equal(spec.search('deposit')[0].path.includes('deposit'), true)
    assert.equal(spec.search('sync committee')[0].operationId, 'getSyncCommittee')
  })

  it('ignores stop words so natural language queries work', () => {
    const results = spec.search('show me the attestations for a slot')
    assert.ok(results.length > 0)
    assert.match(results[0].path, /attestations/)
  })

  it('finds operations by operationId, case insensitively', () => {
    const operation = spec.findByOperationId('listvalidatorbalancehistory')
    assert.equal(operation.method, 'GET')
    assert.equal(operation.path, '/api/v1/validator/{indexOrPubkey}/balancehistory')
  })

  it('matches concrete paths against templates', () => {
    assert.equal(spec.findByMethodAndPath('get', '/api/v1/slot/1234').path, '/api/v1/slot/{slotOrHash}')
    assert.equal(spec.findByMethodAndPath('GET', '/api/v1/validator/1').path, '/api/v1/validator/{indexOrPubkey}')
    assert.equal(spec.findByMethodAndPath('GET', '/api/v1/unknown'), undefined)
    assert.equal(spec.findByMethodAndPath('DELETE', '/api/v1/slot/1'), undefined)
  })

  it('describes parameters and responses of an operation', () => {
    const operation = spec.findByOperationId('getValidators')
    const description = spec.describe(operation)
    assert.match(description, /GET \/api\/v1\/validator\/\{indexOrPubkey\}/)
    assert.match(description, /Parameters:/)
    assert.match(description, /indexOrPubkey \(path, required/)
    assert.match(description, /Responses:/)
    assert.match(description, /llms-full\.txt/)
  })

  it('exposes a compact operation index', () => {
    const json = spec.toJSON()
    assert.equal(json.operationCount, spec.operationCount)
    assert.ok(json.operations.every((operation) => operation.method && operation.path))
  })

  it('rejects documents without paths', () => {
    assert.throws(() => new ApiSpec({}), /no paths/)
  })
})

describe('pathMatches', () => {
  it('compares segment by segment', () => {
    assert.equal(pathMatches('/api/v1/slot/{slotOrHash}', '/api/v1/slot/42'), true)
    assert.equal(pathMatches('/api/v1/slot/{slotOrHash}', '/api/v1/slot/42/attestations'), false)
    assert.equal(pathMatches('/api/v1/slot/{slotOrHash}', '/api/v1/epoch/42'), false)
    assert.equal(pathMatches('/api/v1/latestState', '/api/v1/latestState/'), true)
    assert.equal(pathMatches('/api/v1/slot/{slot}', '/api/v1/slot/'), false)
  })
})

describe('loadSpec', () => {
  it('loads from a local file', async () => {
    const loaded = await loadSpec({ openApiFile: SPEC_FILE })
    assert.equal(loaded.operationCount, spec.operationCount)
  })

  it('loads from the API host', async () => {
    const requested = []
    const loaded = await loadSpec({
      apiUrl: 'https://example.test',
      fetchImpl: async (url) => {
        requested.push(String(url))
        return { ok: true, text: async () => yaml.dump(document) }
      },
    })
    assert.deepEqual(requested, ['https://example.test/openapi/bundled.yaml'])
    assert.equal(loaded.operationCount, spec.operationCount)
  })

  it('reports HTTP failures', async () => {
    await assert.rejects(
      () =>
        loadSpec({
          apiUrl: 'https://example.test',
          fetchImpl: async () => ({ ok: false, status: 404 }),
        }),
      /returned HTTP 404/
    )
  })
})
