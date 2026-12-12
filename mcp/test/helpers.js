import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

export const SPEC_FILE = fileURLToPath(new URL('../../static/openapi/bundled.yaml', import.meta.url))

/**
 * Minimal stand-in for the beaconcha.in API. `handler` receives
 * {method, path, query, headers, body} and returns {status, body}.
 */
export async function startFakeApi(handler) {
  const requests = []
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1')
    let raw = ''
    request.on('data', (chunk) => {
      raw += chunk
    })
    request.on('end', async () => {
      let body
      if (raw) {
        try {
          body = JSON.parse(raw)
        } catch {
          body = raw
        }
      }
      const record = {
        method: request.method,
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        headers: request.headers,
        body,
      }
      requests.push(record)

      let result
      try {
        result = await handler(record)
      } catch (error) {
        result = { status: 500, body: { status: `ERROR: ${error.message}`, data: null } }
      }
      const payload = typeof result.body === 'string' ? result.body : JSON.stringify(result.body)
      response.writeHead(result.status ?? 200, {
        'content-type': result.contentType ?? 'application/json',
        ...(result.headers || {}),
      })
      response.end(payload)
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

export const ok = (data) => ({ status: 200, body: { status: 'OK', data } })

/**
 * Arguments object that satisfies every tool signature: string-like for path
 * building, list-like for identifier arrays. Used by the contract and fixture
 * tests, which need to know which endpoint a tool calls without real values.
 */
export const PROBE = 'PROBE'
const probeValue = {
  toString: () => PROBE,
  valueOf: () => PROBE,
  join: () => PROBE,
  trim: () => PROBE,
  map: (callback) => [probeValue].map(callback),
}
export const probeArgs = new Proxy(
  {},
  {
    get: (_target, property) => (typeof property === 'string' ? probeValue : undefined),
  }
)
