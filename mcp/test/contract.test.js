/**
 * Contract tests: the tools and the OpenAPI document have to agree.
 *
 * A tool that points at a path the spec does not describe would be invisible to
 * search_api_endpoints and would drift silently as the API evolves, so every
 * path-producing tool is resolved here and checked against the spec.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { describe, it } from 'node:test'
import yaml from 'js-yaml'
import { toResult } from '../src/server.js'
import { ApiSpec } from '../src/spec.js'
import { createReadTools } from '../src/tools.js'
import { SPEC_FILE } from './helpers.js'

const document = yaml.load(await readFile(SPEC_FILE, 'utf8'))
const spec = new ApiSpec(document)
const tools = createReadTools()

/** Discovery tools do not map to a single endpoint, get_validators picks its path at runtime. */
const NOT_PATH_BASED = new Set([
  'get_api_overview',
  'search_api_endpoints',
  'get_api_endpoint',
  'call_api_endpoint',
  'get_validators',
])

const PROBE = 'PROBE'
/** Behaves like a string for path building and like an array for list parameters. */
const probeValue = { toString: () => PROBE, join: () => PROBE, valueOf: () => PROBE }
const probeArgs = new Proxy(
  {},
  {
    get: (_target, property) => (typeof property === 'string' ? probeValue : undefined),
  }
)

function recordingContext() {
  const calls = []
  return {
    calls,
    ctx: {
      config: { apiUrl: 'https://example.test', userAgent: 'test', timeoutMs: 1000, maxResponseChars: 1000 },
      getSpec: async () => spec,
      client: {
        request: async (path, options = {}) => {
          calls.push({ path, ...options })
          return { status: 'OK', data: null }
        },
      },
    },
  }
}

/** Follows $ref chains so tests can inspect the bundled document. */
function deref(specDocument, node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 15 || typeof node.$ref !== 'string') return node
  let target = specDocument
  for (const part of node.$ref.replace(/^#\//, '').split('/')) {
    if (!target || typeof target !== 'object') return node
    target = target[part]
  }
  return deref(specDocument, { ...target, ...node, $ref: undefined }, depth + 1)
}

/** The schema of the `data` field of a 200 response, if the endpoint documents one. */
function successDataSchema(specDocument, operation) {
  const responses = operation.responses || {}
  const ok = responses['200'] || responses[200]
  const media = ok && ok.content && ok.content['application/json']
  if (!media || !media.schema) return undefined
  const schema = deref(specDocument, media.schema)
  const members = schema.allOf ? schema.allOf.map((member) => deref(specDocument, member)) : [schema]
  const candidates = members
    .map((member) => member.properties && member.properties.data)
    .filter(Boolean)
  // ApiResponse.data is the generic envelope field; the endpoint payload is the
  // most specific definition, which is the last one in the document.
  return candidates.pop()
}

/**
 * Builds a representative payload from the schema, using the property examples
 * the spec authors provided. This keeps the contract test offline while still
 * exercising the real documented shapes.
 */
function sampleFromSchema(specDocument, rawSchema, depth = 0) {
  if (depth > 6) return null
  const schema = deref(specDocument, rawSchema)
  if (!schema || typeof schema !== 'object') return null
  if (schema.example !== undefined) return schema.example
  if (schema.oneOf || schema.anyOf) return sampleFromSchema(specDocument, (schema.oneOf || schema.anyOf)[0], depth + 1)
  if (schema.allOf) {
    return schema.allOf
      .map((member) => sampleFromSchema(specDocument, member, depth + 1))
      .reduce((merged, value) => (value && typeof value === 'object' && !Array.isArray(value) ? { ...merged, ...value } : merged), {})
  }
  if (schema.type === 'array' || schema.items) {
    const item = sampleFromSchema(specDocument, schema.items, depth + 1)
    return item === null ? [] : [item]
  }
  if (schema.properties) {
    const result = {}
    for (const [name, property] of Object.entries(schema.properties)) {
      const value = sampleFromSchema(specDocument, property, depth + 1)
      if (value !== null) result[name] = value
    }
    return result
  }
  switch (schema.type) {
    case 'integer':
    case 'number':
      return 1
    case 'boolean':
      return true
    case 'string':
      return 'sample'
    default:
      return null
  }
}

describe('tool / spec contract', () => {
  it('exposes unique tool names', () => {
    const names = tools.map((tool) => tool.name)
    assert.equal(new Set(names).size, names.length, 'tool names must be unique')
    assert.ok(names.length >= 40, `expected a broad tool set, got ${names.length}`)
  })

  it('points every tool at a documented endpoint', async () => {
    const { ctx, calls } = recordingContext()
    const undocumented = []

    for (const tool of tools) {
      if (NOT_PATH_BASED.has(tool.name)) continue
      calls.length = 0
      await tool.handler(probeArgs, ctx)
      assert.equal(calls.length, 1, `${tool.name} should make exactly one API call`)

      const { path, method = 'GET' } = calls[0]
      if (!spec.findByMethodAndPath(method, path)) {
        undocumented.push(`${tool.name} -> ${method} ${path}`)
      }
    }

    assert.deepEqual(undocumented, [], `tools pointing at undocumented paths:\n${undocumented.join('\n')}`)
  })

  it('describes every tool in enough detail for a model to choose it', () => {
    for (const tool of tools) {
      assert.ok(tool.title, `${tool.name} needs a title`)
      assert.ok(tool.description.length > 40, `${tool.name} needs a longer description`)
      assert.ok(tool.input && typeof tool.input === 'object', `${tool.name} needs an input schema`)
      assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} must be read only`)
    }
  })

  it('round-trips every documented success payload through the formatter', () => {
    const failures = []
    let checked = 0

    for (const operation of spec.operations) {
      const schema = successDataSchema(document, operation.operation)
      if (!schema) continue
      const sample = sampleFromSchema(document, schema)
      if (sample === null || sample === undefined) continue

      const result = toResult(sample, { maxResponseChars: 1_000_000 })
      try {
        assert.deepEqual(JSON.parse(result.content[0].text), sample)
        checked += 1
      } catch {
        failures.push(`${operation.method} ${operation.path}`)
      }
    }

    assert.deepEqual(failures, [], `payloads altered by the formatter:\n${failures.join('\n')}`)
    assert.ok(checked >= 25, `expected to exercise most endpoints, checked ${checked}`)
  })
})
