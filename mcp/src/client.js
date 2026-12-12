/**
 * Thin client for the beaconcha.in REST API.
 *
 * Three behaviours matter for an MCP tool:
 *
 *  - A response is only successful if the HTTP status is 2xx *and* the envelope
 *    status starts with "OK". The API returns `{"status": "ERROR: ...", "data": null}`
 *    payloads for some failures, so both have to be checked.
 *  - Failures have to say what the caller can do about them (missing API key,
 *    rate limit, unknown validator, ...), because that text is what the agent
 *    relays to the user.
 *  - Agents are chatty. Identical GETs are cached for the same minute the API
 *    caches them, requests are throttled to stay inside the plan's rate limit,
 *    and 429/5xx responses are retried with the server's Retry-After honoured.
 */

const RATE_LIMIT_HINT =
  'The free API tier allows 10 requests per minute per IP. Wait a minute, or set BEACONCHAIN_API_KEY for a higher limit.'
const API_KEY_HINT =
  'Set BEACONCHAIN_API_KEY (create one at https://beaconcha.in/user/settings) and restart the MCP server.'

/** Maximum time a single request may spend waiting for a rate limit token. */
const MAX_THROTTLE_WAIT_MS = 30000

export class BeaconchainApiError extends Error {
  constructor(message, { status, code, url, details, hint, retryable = false } = {}) {
    super(message)
    this.name = 'BeaconchainApiError'
    this.status = status
    this.code = code
    this.url = url
    this.details = details
    this.hint = hint
    this.retryable = retryable
  }

  /** Message shaped for an MCP tool result. */
  toUserMessage() {
    const parts = [`beaconcha.in API error: ${this.message}`]
    if (this.status) parts.push(`HTTP status: ${this.status}`)
    if (this.url) parts.push(`Request: ${this.url}`)
    if (this.hint) parts.push(`Hint: ${this.hint}`)
    return parts.join('\n')
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * Token bucket. Keeps the MCP server inside the API rate limit instead of
 * letting an eager agent burn through it and collect 429s.
 */
export class RateLimiter {
  #capacity
  #tokens
  #refillPerMs
  #lastRefill

  constructor(requestsPerMinute) {
    this.#capacity = Math.max(1, requestsPerMinute)
    this.#tokens = this.#capacity
    this.#refillPerMs = this.#capacity / 60000
    this.#lastRefill = Date.now()
  }

  get capacity() {
    return this.#capacity
  }

  #refill() {
    const now = Date.now()
    this.#tokens = Math.min(this.#capacity, this.#tokens + (now - this.#lastRefill) * this.#refillPerMs)
    this.#lastRefill = now
  }

  async acquire() {
    for (;;) {
      this.#refill()
      if (this.#tokens >= 1) {
        this.#tokens -= 1
        return
      }
      const waitMs = Math.ceil((1 - this.#tokens) / this.#refillPerMs)
      if (waitMs > MAX_THROTTLE_WAIT_MS) {
        throw new BeaconchainApiError(
          `local rate limit of ${this.#capacity} requests per minute reached`,
          {
            hint: 'Batch identifiers into fewer calls, or raise BEACONCHAIN_RATE_LIMIT_PER_MINUTE for a paid plan.',
          }
        )
      }
      await sleep(waitMs)
    }
  }
}

export class BeaconchainClient {
  #apiUrl
  #apiKey
  #timeoutMs
  #userAgent
  #fetch
  #cacheTtlMs
  #maxRetries
  #limiter
  #cache = new Map()
  #stats = { requests: 0, cacheHits: 0, retries: 0 }

  constructor({
    apiUrl,
    apiKey = '',
    timeoutMs = 30000,
    userAgent = 'beaconchain-mcp',
    fetchImpl,
    cacheTtlMs = 0,
    requestsPerMinute = 0,
    maxRetries = 0,
  } = {}) {
    if (!apiUrl) throw new Error('BeaconchainClient requires an apiUrl')
    this.#apiUrl = apiUrl.replace(/\/+$/, '')
    this.#apiKey = apiKey
    this.#timeoutMs = timeoutMs
    this.#userAgent = userAgent
    this.#fetch = fetchImpl || globalThis.fetch
    if (typeof this.#fetch !== 'function') {
      throw new Error('No fetch implementation available; use Node 20 or newer')
    }
    this.#cacheTtlMs = Math.max(0, cacheTtlMs)
    this.#maxRetries = Math.max(0, maxRetries)
    this.#limiter = requestsPerMinute > 0 ? new RateLimiter(requestsPerMinute) : undefined
  }

  get apiUrl() {
    return this.#apiUrl
  }

  get hasApiKey() {
    return Boolean(this.#apiKey)
  }

  /** Cache/limiter counters, exposed for tests and diagnostics. */
  get stats() {
    return {
      ...this.#stats,
      cacheEntries: this.#cache.size,
      rateLimitPerMinute: this.#limiter ? this.#limiter.capacity : 0,
    }
  }

  buildUrl(path, query = {}) {
    if (!path.startsWith('/')) throw new Error(`API path must start with "/": ${path}`)
    const url = new URL(`${this.#apiUrl}${path}`)
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue
      url.searchParams.set(key, String(value))
    }
    return url
  }

  #cached(key) {
    if (!this.#cacheTtlMs) return undefined
    const entry = this.#cache.get(key)
    if (!entry) return undefined
    if (entry.expires < Date.now()) {
      this.#cache.delete(key)
      return undefined
    }
    return entry.payload
  }

  #remember(key, payload) {
    if (!this.#cacheTtlMs) return
    // Keep the cache bounded: agents typically repeat a handful of queries.
    if (this.#cache.size >= 500) this.#cache.clear()
    this.#cache.set(key, { payload, expires: Date.now() + this.#cacheTtlMs })
  }

  /** Removes every cached response, e.g. after the agent explicitly refreshes. */
  clearCache() {
    this.#cache.clear()
  }

  /**
   * Performs a request and returns the parsed envelope `{status, data}`.
   * Throws BeaconchainApiError for anything that should not be retried blindly.
   */
  async request(path, { method = 'GET', query = {}, body, signal } = {}) {
    const url = this.buildUrl(path, query)
    const upperMethod = String(method).toUpperCase()
    const cacheKey = upperMethod === 'GET' ? url.toString() : undefined

    const cached = cacheKey ? this.#cached(cacheKey) : undefined
    if (cached !== undefined) {
      this.#stats.cacheHits += 1
      return cached
    }

    const headers = {
      accept: 'application/json',
      'user-agent': this.#userAgent,
    }
    if (this.#apiKey) headers.apikey = this.#apiKey
    if (body !== undefined) headers['content-type'] = 'application/json'

    let attempt = 0
    for (;;) {
      if (this.#limiter) await this.#limiter.acquire()
      this.#stats.requests += 1

      let response
      try {
        response = await this.#fetchWithTimeout(url, {
          method: upperMethod,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal,
        })
      } catch (error) {
        if (error.retryable && attempt < this.#maxRetries) {
          attempt += 1
          this.#stats.retries += 1
          await sleep(backoffMs(attempt))
          continue
        }
        throw error
      }

      if ((response.status === 429 || response.status >= 500) && attempt < this.#maxRetries) {
        attempt += 1
        this.#stats.retries += 1
        const retryAfter = retryAfterMs(response.headers.get('retry-after'))
        await sleep(retryAfter ?? backoffMs(attempt))
        continue
      }

      const payload = await this.#parseResponse(response, url)
      if (cacheKey) this.#remember(cacheKey, payload)
      return payload
    }
  }

  async #fetchWithTimeout(url, init) {
    const signals = [AbortSignal.timeout(this.#timeoutMs)]
    if (init.signal) signals.push(init.signal)
    try {
      return await this.#fetch(url, { ...init, signal: AbortSignal.any(signals) })
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw new BeaconchainApiError(`request timed out after ${this.#timeoutMs}ms`, {
          url: url.toString(),
          hint: 'Increase BEACONCHAIN_TIMEOUT_MS if the API is slow for this endpoint.',
          retryable: true,
        })
      }
      if (error?.name === 'AbortError') {
        throw new BeaconchainApiError('request was aborted', { url: url.toString() })
      }
      throw new BeaconchainApiError(`could not reach ${this.#apiUrl} (${error?.message || error})`, {
        url: url.toString(),
        hint: 'Check network connectivity and BEACONCHAIN_API_URL.',
        retryable: true,
      })
    }
  }

  async #parseResponse(response, url) {
    const raw = await response.text()
    let payload
    if (raw) {
      try {
        payload = JSON.parse(raw)
      } catch {
        payload = undefined
      }
    }

    const envelopeStatus =
      payload && typeof payload === 'object' && typeof payload.status === 'string'
        ? payload.status
        : undefined

    if (!response.ok) {
      const details = envelopeStatus || raw.slice(0, 500) || response.statusText
      throw new BeaconchainApiError(details || `request failed with status ${response.status}`, {
        status: response.status,
        code: envelopeStatus,
        url: url.toString(),
        details,
        hint: hintForStatus(response.status),
        retryable: response.status === 429 || response.status >= 500,
      })
    }

    if (envelopeStatus && !envelopeStatus.startsWith('OK')) {
      throw new BeaconchainApiError(envelopeStatus, {
        status: response.status,
        code: envelopeStatus,
        url: url.toString(),
        details: raw.slice(0, 500),
      })
    }

    if (payload === undefined) {
      // Non-JSON endpoints (health checks) still return something useful.
      return { status: 'OK', data: raw }
    }
    return payload
  }

  /** Performs a request and returns only the `data` field of the envelope. */
  async requestData(path, options) {
    const payload = await this.request(path, options)
    return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload
  }
}

function backoffMs(attempt) {
  const base = 500 * 2 ** (attempt - 1)
  return base + Math.floor(Math.random() * 250)
}

function retryAfterMs(value) {
  if (!value) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000)
  const date = Date.parse(value)
  if (Number.isFinite(date)) return Math.max(0, date - Date.now())
  return undefined
}

function hintForStatus(status) {
  if (status === 429) return RATE_LIMIT_HINT
  if (status === 401 || status === 403) return API_KEY_HINT
  if (status === 404) return 'The identifier does not exist (yet) on this chain. Check the value and the network.'
  if (status === 400) return 'Check the parameter format: validator index, 0x-prefixed pubkey, epoch number or "latest"/"finalized".'
  if (status >= 500) return 'The explorer is having trouble; retry later or check https://beaconcha.in/api/healthz.'
  return undefined
}
