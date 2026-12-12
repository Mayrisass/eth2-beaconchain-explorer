/**
 * Thin client for the beaconcha.in REST API.
 *
 * Two behaviours matter for an MCP tool:
 *
 *  - A response is only successful if the HTTP status is 2xx *and* the envelope
 *    status starts with "OK". The API returns `{"status": "ERROR: ...", "data": null}`
 *    payloads for some failures, so both have to be checked.
 *  - Failures have to say what the caller can do about them (missing API key,
 *    rate limit, unknown validator, ...), because that text is what the agent
 *    relays to the user.
 */

const RATE_LIMIT_HINT =
  'The free API tier allows 10 requests per minute per IP. Wait a minute, or set BEACONCHAIN_API_KEY for a higher limit.'
const API_KEY_HINT =
  'Set BEACONCHAIN_API_KEY (create one at https://beaconcha.in/user/settings) and restart the MCP server.'

export class BeaconchainApiError extends Error {
  constructor(message, { status, code, url, details, hint } = {}) {
    super(message)
    this.name = 'BeaconchainApiError'
    this.status = status
    this.code = code
    this.url = url
    this.details = details
    this.hint = hint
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

export class BeaconchainClient {
  #apiUrl
  #apiKey
  #timeoutMs
  #userAgent
  #fetch

  constructor({ apiUrl, apiKey = '', timeoutMs = 30000, userAgent = 'beaconchain-mcp', fetchImpl } = {}) {
    if (!apiUrl) throw new Error('BeaconchainClient requires an apiUrl')
    this.#apiUrl = apiUrl.replace(/\/+$/, '')
    this.#apiKey = apiKey
    this.#timeoutMs = timeoutMs
    this.#userAgent = userAgent
    this.#fetch = fetchImpl || globalThis.fetch
    if (typeof this.#fetch !== 'function') {
      throw new Error('No fetch implementation available; use Node 20 or newer')
    }
  }

  get apiUrl() {
    return this.#apiUrl
  }

  get hasApiKey() {
    return Boolean(this.#apiKey)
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

  /**
   * Performs a request and returns the parsed envelope `{status, data}`.
   * Throws BeaconchainApiError for anything that should not be retried blindly.
   */
  async request(path, { method = 'GET', query = {}, body, signal } = {}) {
    const url = this.buildUrl(path, query)
    const headers = {
      accept: 'application/json',
      'user-agent': this.#userAgent,
    }
    if (this.#apiKey) headers.apikey = this.#apiKey
    if (body !== undefined) headers['content-type'] = 'application/json'

    const signals = [AbortSignal.timeout(this.#timeoutMs)]
    if (signal) signals.push(signal)

    let response
    try {
      response = await this.#fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any(signals),
      })
    } catch (error) {
      if (error?.name === 'TimeoutError') {
        throw new BeaconchainApiError(`request timed out after ${this.#timeoutMs}ms`, {
          url: url.toString(),
          hint: 'Increase BEACONCHAIN_TIMEOUT_MS if the API is slow for this endpoint.',
        })
      }
      throw new BeaconchainApiError(`could not reach ${this.#apiUrl} (${error?.message || error})`, {
        url: url.toString(),
        hint: 'Check network connectivity and BEACONCHAIN_API_URL.',
      })
    }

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

function hintForStatus(status) {
  if (status === 429) return RATE_LIMIT_HINT
  if (status === 401 || status === 403) return API_KEY_HINT
  if (status === 404) return 'The identifier does not exist (yet) on this chain. Check the value and the network.'
  if (status === 400) return 'Check the parameter format: validator index, 0x-prefixed pubkey, epoch number or "latest"/"finalized".'
  if (status >= 500) return 'The explorer is having trouble; retry later or check https://beaconcha.in/api/healthz.'
  return undefined
}
