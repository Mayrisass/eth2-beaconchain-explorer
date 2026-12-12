#!/usr/bin/env node
/**
 * Generates the machine readable API documentation for AI agents:
 *
 *   static/llms.txt       - short, curated index (https://llmstxt.org)
 *   static/llms-full.txt  - the complete API reference, derived from the OpenAPI spec
 *
 * Both files are served from the explorer root, so they are available at
 * https://beaconcha.in/llms.txt and https://beaconcha.in/llms-full.txt.
 *
 * The input is static/openapi/bundled.yaml, which `npm run bundle-api-docs`
 * (redocly) produces from static/openapi/api/openapi.yaml. Because the output is
 * committed to the repository, run this script whenever the spec changes:
 *
 *   npm run generate-llms-txt
 *
 * Use `--check` in CI to verify the committed files are up to date.
 */

import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, relative } from 'node:path'
import yaml from 'js-yaml'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const SPEC_FILE = join(ROOT, 'static/openapi/bundled.yaml')
const LLMS_FILE = join(ROOT, 'static/llms.txt')
const LLMS_FULL_FILE = join(ROOT, 'static/llms-full.txt')

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']
const MAX_EXAMPLE_CHARS = 2000

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

function resolveRef(spec, node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 20) return node
  if (typeof node.$ref !== 'string') return node
  const path = node.$ref.replace(/^#\//, '').split('/')
  let target = spec
  for (const part of path) {
    if (!target || typeof target !== 'object') return node
    target = target[part]
  }
  return resolveRef(spec, { ...target, ...node, $ref: undefined }, depth + 1)
}

function refName(node) {
  if (node && typeof node.$ref === 'string') return node.$ref.replace('#/components/schemas/', '')
  return ''
}

function typeLabel(spec, schema, depth = 0) {
  if (!schema || depth > 6) return 'any'
  if (schema.$ref) {
    const name = refName(schema)
    const resolved = resolveRef(spec, schema)
    const inner = typeLabel(spec, resolved, depth + 1)
    if (name && inner.startsWith('object')) return `object (${name})`
    return inner
  }
  if (schema.oneOf || schema.anyOf) {
    const variants = dedupe((schema.oneOf || schema.anyOf).map((s) => typeLabel(spec, s, depth + 1)))
    return variants.join(' | ')
  }
  if (schema.allOf) {
    const variants = dedupe(schema.allOf.map((s) => typeLabel(spec, s, depth + 1)))
    return variants.join(' & ')
  }
  if (schema.enum) {
    const base = schema.type || 'string'
    const values = schema.enum.map((v) => (typeof v === 'string' ? `"${v}"` : String(v)))
    return `${base} (one of: ${values.join(', ')})`
  }
  if (schema.type === 'array') return `array<${typeLabel(spec, schema.items, depth + 1)}>`
  if (schema.properties && depth > 0) {
    const keys = Object.keys(schema.properties)
    const shown = keys.slice(0, 10).join(', ')
    const suffix = keys.length > 10 ? `, ... ${keys.length} total` : ''
    return `object {${shown}${suffix}}`
  }
  if (schema.type) return schema.type
  if (schema.properties) return 'object'
  return 'any'
}

/** Removes duplicate variants and anonymous "object"/"any" noise from unions. */
function dedupe(variants) {
  const unique = [...new Set(variants)]
  const named = unique.filter((variant) => variant !== 'object' && variant !== 'any')
  return named.length ? named : unique
}

/** Collapses whitespace, keeps paragraph breaks and drops trailing whitespace. */
function cleanText(value) {
  if (typeof value !== 'string') return ''
  return value
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function oneLine(value) {
  return cleanText(value).replace(/\n+/g, ' ')
}

function firstSentence(value, maxLength = 220) {
  const text = oneLine(value)
  if (!text) return ''
  const match = text.match(/^.*?[.!?](?=\s|$)/)
  const sentence = match ? match[0] : text
  if (sentence.length <= maxLength) return sentence
  return `${sentence.slice(0, maxLength - 1).trimEnd()}…`
}

function indent(text, prefix) {
  return text
    .split('\n')
    .map((line) => (line.length ? prefix + line : ''))
    .join('\n')
}

function fencedJson(value) {
  const json = JSON.stringify(value, null, 2)
  if (json.length > MAX_EXAMPLE_CHARS) {
    return `\`\`\`json\n${json.slice(0, MAX_EXAMPLE_CHARS)}\n... (truncated)\n\`\`\``
  }
  return `\`\`\`json\n${json}\n\`\`\``
}

/** Picks a single representative example for a response/request body. */
function pickExample(media) {
  if (!media) return undefined
  if (media.example !== undefined) return media.example
  if (media.examples) {
    const first = Object.values(media.examples)[0]
    if (first && typeof first === 'object') return first.value
  }
  return undefined
}

/* -------------------------------------------------------------------------- */
/* spec indexing                                                              */
/* -------------------------------------------------------------------------- */

function collectOperations(spec) {
  const operations = []
  for (const [path, pathItem] of Object.entries(spec.paths || {})) {
    const pathLevelParameters = pathItem.parameters || []
    for (const [method, operation] of Object.entries(pathItem)) {
      if (!HTTP_METHODS.includes(method)) continue
      if (!operation || typeof operation !== 'object') continue
      const parameters = [...pathLevelParameters, ...(operation.parameters || [])].map((p) =>
        resolveRef(spec, p)
      )
      operations.push({
        method: method.toUpperCase(),
        path,
        operation,
        parameters,
        tags: operation.tags && operation.tags.length ? operation.tags : ['Other'],
      })
    }
  }
  return operations
}

/**
 * Tags used by operations do not always match the declared tag names exactly
 * ("Epoch" vs "Epochs", "Address" vs "Addresses"), so compare loosely.
 */
function tagsMatch(a, b) {
  const normalize = (value) => value.toLowerCase().replace(/[^a-z0-9]/g, '')
  const left = normalize(a)
  const right = normalize(b)
  if (left === right) return true
  const variants = (value) => [value, value.replace(/s$/, ''), value.replace(/es$/, '')]
  return variants(left).some((variant) => variants(right).includes(variant))
}

/** Orders tags by the order declared in the spec, appending unknown tags. */
function orderedTags(spec, operations) {
  const used = new Set(operations.flatMap((op) => op.tags))
  const declared = spec.tags || []
  const declaredFor = (name) => declared.find((tag) => tagsMatch(tag.name, name))
  const rank = (name) => {
    const match = declaredFor(name)
    return match ? declared.findIndex((tag) => tag.name === match.name) : Number.MAX_SAFE_INTEGER
  }
  const order = [...used].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  const known = order.filter((name) => rank(name) !== Number.MAX_SAFE_INTEGER)
  const extra = order.filter((name) => rank(name) === Number.MAX_SAFE_INTEGER)
  return [...known, ...extra].map((name) => ({
    name,
    description: (declaredFor(name) || {}).description || '',
    operations: operations.filter((op) => op.tags.includes(name)),
  }))
}

/* -------------------------------------------------------------------------- */
/* llms.txt                                                                   */
/* -------------------------------------------------------------------------- */

const INTRO = `# beaconcha.in API

> beaconcha.in is an Ethereum beacon chain explorer. Its public REST API exposes
> consensus layer data (epochs, slots, blocks, validators, rewards, sync
> committees, ETH.Store) and execution layer data (validator deposits, blocks,
> addresses, gas) as JSON over HTTPS. Every response uses a
> \`{"status": ..., "data": ...}\` envelope.`

const AUTH_SECTION = `## Authentication

The free tier needs no credentials. Higher rate limits require an API key from
https://beaconcha.in/user/settings, sent either as the \`apikey\` header or as the
\`apikey\` query parameter:

    curl -H 'apikey: <your_key>' https://beaconcha.in/api/v1/validator/1
    curl 'https://beaconcha.in/api/v1/validator/1?apikey=<your_key>'

## Rate limits and caching

- Free tier: 10 requests per minute per IP address (fair use).
- Responses are cached for 1 minute.
- Paid plans: https://beaconcha.in/pricing

## Response format

    {"status": "OK", "data": ...}

Errors keep the same envelope with an error string and \`data: null\`:

    {"status": "ERROR: invalid validator-parameter", "data": null}

Treat any \`status\` that does not start with \`OK\` as an error. HTTP status codes
(400, 429, 500) mirror the envelope.`

function renderLlmsIndex({ groups, operationCount }) {
  const lines = []
  lines.push(INTRO, '')
  lines.push(`Base URLs: https://beaconcha.in (Ethereum mainnet), https://hoodi.beaconcha.in (Hoodi testnet).`)
  lines.push('')
  lines.push(AUTH_SECTION, '')
  lines.push(`## Machine readable resources

- [Full API reference](/llms-full.txt): every operation (${operationCount} in total) with
  parameters, request bodies, response schemas and error envelopes. Load this when you
  need the exact shape of an endpoint.
- [OpenAPI 3.0 specification](/openapi/bundled.yaml): the source both this file and the
  full reference are generated from.
- [Interactive documentation](/api/v1/docs): human oriented reference with a request runner.
- [Build with AI](/build-with-ai): MCP server setup and agent oriented usage notes.`)

  lines.push('', '## Endpoints', '')
  lines.push(
    'One entry per operation: `METHOD /path` followed by its summary. Append the path to'
  )
  lines.push('one of the base URLs above. Parameters, schemas and examples live in')
  lines.push('[llms-full.txt](/llms-full.txt).')

  for (const group of groups) {
    lines.push('', `### ${group.name}`, '')
    if (group.description) lines.push(`${oneLine(group.description)}`, '')
    for (const op of group.operations) {
      const summary = firstSentence(op.operation.summary || op.operation.description)
      const operationId = op.operation.operationId ? ` [operationId: ${op.operation.operationId}]` : ''
      lines.push(`- \`${op.method} ${op.path}\`${summary ? `: ${summary}` : ''}${operationId}`)
    }
  }

  lines.push(
    '',
    '## Notes for agents',
    '',
    '- Compound requests: `/api/v1/validator/{indexOrPubkey}` accepts a comma separated list',
    '  of up to 100 indices and/or pubkeys; use the POST variant for longer lists.',
    '- Slot endpoints are mirrored as `/api/v1/block/...` for backwards compatibility. When',
    '  both exist, prefer the slot variant.',
    '- Timestamps in responses are unix seconds unless the field name says otherwise;',
    '  balances are in gwei unless the field name contains `ether`.',
    '- Errors are never retried automatically by the API: back off on HTTP 429.'
  )

  return `${lines.join('\n')}\n`
}

/* -------------------------------------------------------------------------- */
/* llms-full.txt                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Describes a response body, calling out the payload inside the `data` field
 * because that is what callers actually care about.
 */
function responseBodyLabel(spec, rawSchema) {
  const schema = resolveRef(spec, rawSchema)
  const members = schema.allOf ? schema.allOf.map((member) => resolveRef(spec, member)) : [schema]
  const envelopeRef = (schema.allOf || []).map(refName).find(Boolean) || refName(rawSchema)
  const envelope = envelopeRef ? `${envelopeRef} envelope` : 'object'
  const dataSchema = members
    .map((member) => member.properties && member.properties.data)
    .filter(Boolean)
    .pop()
  if (dataSchema) {
    return `${envelope}; data: ${typeLabel(spec, dataSchema, 1)}`
  }
  return typeLabel(spec, schema, 1)
}

function renderOperation(spec, op) {
  const lines = []
  const summary = oneLine(op.operation.summary)
  lines.push(`### ${op.method} ${op.path}${summary ? `: ${summary}` : ''}`, '')
  if (op.operation.operationId) lines.push(`- operationId: \`${op.operation.operationId}\``)
  lines.push(`- tag: ${op.tags.join(', ')}`)
  if (op.operation.deprecated) lines.push('- deprecated: yes, prefer a newer variant if one exists')
  if (op.operation.security) lines.push('- auth: API key required for this operation')
  lines.push('')

  const description = cleanText(op.operation.description)
  if (description) lines.push(description, '')

  if (op.parameters.length) {
    lines.push('Parameters:', '')
    for (const parameter of op.parameters) {
      const schema = resolveRef(spec, parameter.schema)
      const required = parameter.required ? ', required' : ', optional'
      const details = oneLine(parameter.description || schema.description)
      const example = schema && schema.example !== undefined ? ` e.g. \`${schema.example}\`` : ''
      lines.push(
        `- \`${parameter.name}\` (${parameter.in}${required}, ${typeLabel(spec, parameter.schema)}): ${details}${example}`
      )
    }
    lines.push('')
  }

  const requestBody = op.operation.requestBody && resolveRef(spec, op.operation.requestBody)
  if (requestBody) {
    const mediaTypes = Object.keys(requestBody.content || {})
    lines.push('Request body:', '')
    if (oneLine(requestBody.description)) lines.push(oneLine(requestBody.description), '')
    for (const mediaType of mediaTypes) {
      const media = requestBody.content[mediaType]
      const schema = resolveRef(spec, media.schema)
      lines.push(`- \`${mediaType}\` (${typeLabel(spec, media.schema)})`)
      if (schema && schema.properties) {
        const required = new Set(schema.required || [])
        for (const [name, property] of Object.entries(schema.properties)) {
          const propertySchema = resolveRef(spec, property)
          lines.push(
            `  - \`${name}\` (${typeLabel(spec, property)}, ${required.has(name) ? 'required' : 'optional'}): ${oneLine(property.description || propertySchema.description)}`
          )
        }
      }
      const example = pickExample(media)
      if (example !== undefined) {
        lines.push('', 'Example request body:', '', indent(fencedJson(example), '  '))
      }
    }
    lines.push('')
  }

  const responses = op.operation.responses || {}
  if (Object.keys(responses).length) {
    lines.push('Responses:', '')
    for (const [code, rawResponse] of Object.entries(responses)) {
      const response = resolveRef(spec, rawResponse)
      lines.push(`- \`${code}\`: ${oneLine(response.description)}`)
      for (const [mediaType, media] of Object.entries(response.content || {})) {
        const schema = media.schema
        if (schema) lines.push(`  - body: \`${mediaType}\` - ${responseBodyLabel(spec, schema)}`)
        const example = pickExample(media)
        if (example !== undefined) {
          lines.push('', indent(fencedJson(example), '  '), '')
        }
      }
    }
    lines.push('')
  }

  return lines.join('\n')
}

function renderSchemas(spec) {
  const schemas = (spec.components && spec.components.schemas) || {}
  const names = Object.keys(schemas)
  if (!names.length) return ''
  const lines = ['## Data schemas', '']
  lines.push('Named schemas referenced by the operations above.')
  for (const name of names) {
    const schema = resolveRef(spec, { $ref: `#/components/schemas/${name}` })
    lines.push('', `### ${name}`, '')
    const description = oneLine(schema.description)
    if (description) lines.push(description, '')
    if (schema.properties) {
      for (const [propertyName, property] of Object.entries(schema.properties)) {
        const resolved = resolveRef(spec, property)
        lines.push(
          `- \`${propertyName}\` (${typeLabel(spec, property)}): ${oneLine(resolved.description)}`
        )
      }
    } else if (schema.type) {
      lines.push(`- type: ${typeLabel(spec, schema)}`)
    }
  }
  return `${lines.join('\n')}\n`
}

function renderLlmsFull({ spec, groups, operations }) {
  const info = spec.info || {}
  const lines = []
  lines.push(
    `# ${info.title || 'beaconcha.in API'} — full reference`,
    '',
    '> Complete machine readable reference for the beaconcha.in REST API.',
    `> OpenAPI version: ${spec.openapi || 'unknown'}; API version: ${info.version || 'unknown'}.`,
    `> Operations: ${operations.length} across ${groups.length} tags.`,
    '> Generated from static/openapi/bundled.yaml by scripts/generate-llms-txt.mjs - do not edit by hand.',
    '',
    'Every request below is relative to one of these base URLs:',
    ''
  )
  for (const server of spec.servers || []) {
    lines.push(`- ${server.url}${server.description ? ` (${server.description})` : ''}`)
  }
  lines.push('')
  const specDescription = cleanText(info.description)
  if (specDescription) lines.push(specDescription, '')

  for (const group of groups) {
    lines.push(`## ${group.name}`, '')
    if (group.description) lines.push(oneLine(group.description), '')
    for (const op of group.operations) {
      lines.push(renderOperation(spec, op))
    }
  }

  lines.push(renderSchemas(spec))
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n`
}

/* -------------------------------------------------------------------------- */
/* main                                                                       */
/* -------------------------------------------------------------------------- */

function main() {
  const spec = yaml.load(readFileSync(SPEC_FILE, 'utf8'))
  const operations = collectOperations(spec)
  const groups = orderedTags(spec, operations)

  const llms = renderLlmsIndex({ groups, operationCount: operations.length })
  const llmsFull = renderLlmsFull({ spec, groups, operations })

  const outputs = [
    { file: LLMS_FILE, content: llms },
    { file: LLMS_FULL_FILE, content: llmsFull },
  ]

  if (checkOnly) {
    let stale = false
    for (const output of outputs) {
      let current = ''
      try {
        current = readFileSync(output.file, 'utf8')
      } catch {
        current = ''
      }
      if (current !== output.content) {
        stale = true
        console.error(`${relative(ROOT, output.file)} is out of date - run \`npm run generate-llms-txt\``)
      }
    }
    if (stale) process.exitCode = 1
    else console.log('llms.txt and llms-full.txt are up to date')
    return
  }

  for (const output of outputs) {
    writeFileSync(output.file, output.content)
    console.log(
      `wrote ${relative(ROOT, output.file)} (${output.content.length.toLocaleString('en-US')} chars, ${output.content.split('\n').length.toLocaleString('en-US')} lines)`
    )
  }
}

main()
