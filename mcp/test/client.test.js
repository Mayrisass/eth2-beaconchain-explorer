import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { BeaconchainApiError, BeaconchainClient } from '../src/client.js'
import { ok, startFakeApi } from './helpers.js'

describe('BeaconchainClient', () => {
  let api
  let client

  before(async () => {
    api = await startFakeApi((request) => {
      if (request.path === '/api/v1/slot/1') return ok({ slot: 1, status: 'missed' })
      if (request.path === '/api/v1/slot/2') {
        return { status: 400, body: { status: 'ERROR: invalid slot parameter', data: null } }
      }
      if (request.path === '/api/v1/slot/3') {
        return { status: 200, body: { status: 'ERROR: could not retrieve db results', data: null } }
      }
      if (request.path === '/api/v1/slot/4') {
        return { status: 429, body: { status: 'ERROR: rate limit reached', data: null } }
      }
      if (request.path === '/api/v1/slot/5') {
        return { status: 200, contentType: 'text/plain', body: 'module monitoring_api: OK' }
      }
      if (request.path === '/api/v1/slot/6') {
        return { status: 200, body: { data: { slot: 6 } } }
      }
      if (request.path === '/api/v1/slot/7') {
        return new Promise((resolve) => setTimeout(() => resolve(ok({ slot: 7 })), 300))
      }
      return { status: 404, body: { status: 'ERROR: not found', data: null } }
    })
    client = new BeaconchainClient({ apiUrl: api.url, apiKey: 'secret-key', timeoutMs: 5000 })
  })

  after(() => api.close())

  it('returns the data payload and sends the api key as a header', async () => {
    const envelope = await client.request('/api/v1/slot/1', { query: { limit: 10, empty: '', skip: undefined } })
    assert.deepEqual(envelope, { status: 'OK', data: { slot: 1, status: 'missed' } })

    const request = api.requests.at(-1)
    assert.equal(request.path, '/api/v1/slot/1')
    assert.equal(request.headers.apikey, 'secret-key')
    assert.deepEqual(request.query, { limit: '10' })
  })

  it('requestData unwraps the envelope', async () => {
    assert.deepEqual(await client.requestData('/api/v1/slot/1'), { slot: 1, status: 'missed' })
  })

  it('does not send an api key header when none is configured', async () => {
    const anonymous = new BeaconchainClient({ apiUrl: api.url })
    await anonymous.request('/api/v1/slot/1')
    assert.equal(api.requests.at(-1).headers.apikey, undefined)
  })

  it('throws with the envelope status on HTTP errors', async () => {
    await assert.rejects(
      () => client.request('/api/v1/slot/2'),
      (error) => {
        assert.ok(error instanceof BeaconchainApiError)
        assert.equal(error.status, 400)
        assert.match(error.message, /invalid slot parameter/)
        assert.match(error.toUserMessage(), /Hint: Check the parameter format/)
        return true
      }
    )
  })

  it('throws when a 200 response carries an ERROR status', async () => {
    await assert.rejects(
      () => client.request('/api/v1/slot/3'),
      (error) => {
        assert.equal(error.status, 200)
        assert.match(error.message, /could not retrieve db results/)
        return true
      }
    )
  })

  it('explains rate limiting', async () => {
    await assert.rejects(
      () => client.request('/api/v1/slot/4'),
      (error) => {
        assert.equal(error.status, 429)
        assert.match(error.toUserMessage(), /10 requests per minute/)
        return true
      }
    )
  })

  it('returns raw text for non JSON responses', async () => {
    const envelope = await client.request('/api/v1/slot/5')
    assert.equal(envelope.data, 'module monitoring_api: OK')
  })

  it('accepts payloads without a status field', async () => {
    assert.deepEqual(await client.requestData('/api/v1/slot/6'), { slot: 6 })
  })

  it('turns slow requests into a timeout error', async () => {
    const impatient = new BeaconchainClient({ apiUrl: api.url, timeoutMs: 50 })
    await assert.rejects(
      () => impatient.request('/api/v1/slot/7'),
      (error) => {
        assert.ok(error instanceof BeaconchainApiError)
        assert.match(error.message, /timed out/)
        return true
      }
    )
  })

  it('rejects paths without a leading slash', () => {
    assert.throws(() => client.buildUrl('api/v1/slot/1'), /must start with "\/"/)
  })
})
