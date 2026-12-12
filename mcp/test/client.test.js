import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { BeaconchainApiError, BeaconchainClient, RateLimiter } from '../src/client.js'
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

describe('caching, throttling and retries', () => {
  let api

  before(async () => {
    api = await startFakeApi((request) => {
      const key = request.query.case || 'plain'
      if (key === 'flaky') {
        const attempts = api.requests.filter((entry) => entry.query.case === 'flaky').length
        if (attempts === 1) return { status: 500, body: { status: 'ERROR: boom', data: null } }
        return ok({ recovered: true })
      }
      if (key === 'always500') return { status: 500, body: { status: 'ERROR: boom', data: null } }
      if (key === 'limited') {
        const attempts = api.requests.filter((entry) => entry.query.case === 'limited').length
        if (attempts === 1) {
          return {
            status: 429,
            headers: { 'retry-after': '0' },
            body: { status: 'ERROR: rate limit reached', data: null },
          }
        }
        return ok({ recovered: true })
      }
      if (key === 'post') return ok({ posted: true })
      return ok({ cached: true, at: Date.now() })
    })
  })

  after(() => api.close())

  const clientWith = (options) => new BeaconchainClient({ apiUrl: api.url, ...options })

  it('serves identical GETs from the cache', async () => {
    const client = clientWith({ cacheTtlMs: 5000 })
    const fast = clientWith({ cacheTtlMs: 0 })

    await client.request('/api/v1/slot/1')
    const before = api.requests.length
    await client.request('/api/v1/slot/1')

    assert.equal(api.requests.length, before, 'second GET should not reach the API')
    assert.equal(client.stats.cacheHits, 1)

    await fast.request('/api/v1/slot/1')
    assert.equal(api.requests.length, before + 1, 'a client without cache always calls the API')
  })

  it('keeps different query strings apart and never caches POSTs', async () => {
    const client = clientWith({ cacheTtlMs: 5000 })
    await client.request('/api/v1/slot/1', { query: { case: 'a' } })
    await client.request('/api/v1/slot/1', { query: { case: 'b' } })
    const before = api.requests.length
    await client.request('/api/v1/slot/1', { method: 'POST', body: { case: 'post' } })
    await client.request('/api/v1/slot/1', { method: 'POST', body: { case: 'post' } })
    assert.equal(api.requests.length, before + 2)
  })

  it('expires cache entries', async () => {
    const client = clientWith({ cacheTtlMs: 20 })
    await client.request('/api/v1/slot/1')
    const before = api.requests.length
    await new Promise((resolve) => setTimeout(resolve, 40))
    await client.request('/api/v1/slot/1')
    assert.equal(api.requests.length, before + 1)
  })

  it('retries server errors', async () => {
    const client = clientWith({ maxRetries: 2 })
    const data = await client.requestData('/api/v1/slot/1', { query: { case: 'flaky' } })
    assert.deepEqual(data, { recovered: true })
    assert.equal(client.stats.retries, 1)
  })

  it('honours Retry-After on 429', async () => {
    const client = clientWith({ maxRetries: 1 })
    const started = Date.now()
    const data = await client.requestData('/api/v1/slot/1', { query: { case: 'limited' } })
    assert.deepEqual(data, { recovered: true })
    assert.ok(Date.now() - started < 1000, 'Retry-After: 0 should not wait')
  })

  it('gives up when retries are disabled', async () => {
    const client = clientWith({ maxRetries: 0 })
    await assert.rejects(
      () => client.request('/api/v1/slot/1', { query: { case: 'always500' } }),
      (error) => {
        assert.equal(error.retryable, true)
        assert.equal(error.status, 500)
        return true
      }
    )
  })

  it('reports its rate limit configuration', () => {
    assert.equal(clientWith({ requestsPerMinute: 42 }).stats.rateLimitPerMinute, 42)
    assert.equal(clientWith({}).stats.rateLimitPerMinute, 0)
  })

  it('refuses to wait longer than the throttle budget', async () => {
    const limiter = new RateLimiter(1)
    await limiter.acquire()
    // The next token is 60s away, beyond the 30s wait cap.
    await assert.rejects(
      () => limiter.acquire(),
      (error) => {
        assert.match(error.message, /local rate limit of 1 requests per minute/)
        return true
      }
    )
  })
})
