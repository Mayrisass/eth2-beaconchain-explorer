/**
 * OpenAPI spec handling for the beaconcha.in API.
 *
 * The spec is the same document the explorer renders on /api/v1/docs
 * (static/openapi/bundled.yaml, served at /openapi/bundled.yaml). It powers the
 * discovery tools: search, endpoint details and the generic call tool.
 *
 * The spec is loaded lazily and only once: curated tools work even when neither
 * a local file nor the remote spec is reachable.
 */

import { readFile } from 'node:fs/promises'
import yaml from 'js-yaml'

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'api', 'are', 'beacon', 'beaconchain', 'by', 'can', 'do', 'for', 'from', 'get', 'how',
  'i', 'in', 'is', 'it', 'me', 'my', 'of', 'on', 'or', 'show', 'the', 'to', 'what', 'which', 'with',
])

function tokenize(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token))
}

function camelWords(value) {
  return String(value || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
}

function resolveRef(document, node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 20 || typeof node.$ref !== 'string') return node
  let target = document
  for (const part of node.$ref.replace(/^#\//, '').split('/')) {
    if (!target || typeof target !== 'object') return node
    target = target[part]
  }
  return resolveRef(document, { ...target, ...node, $ref: undefined }, depth + 1)
}

function typeLabel(document, schema, depth = 0) {
  if (!schema || depth > 5) return 'any'
  if (schema.$ref) {
    const resolved = resolveRef(document, schema)
    return typeLabel(document, resolved, depth + 1)
  }
  if (schema.oneOf || schema.anyOf) {
    const variants = [...new Set((schema.oneOf || schema.anyOf).map((s) => typeLabel(document, s, depth + 1)))]
    return variants.join(' | ')
  }
  if (schema.allOf) {
    const variants = [...new Set(schema.allOf.map((s) => typeLabel(document, s, depth + 1)))]
    return variants.filter((v) => v !== 'object').join(' & ') || 'object'
  }
  if (schema.enum) return `${schema.type || 'string'} (one of: ${schema.enum.map(String).join(', ')})`
  if (schema.type === 'array') return `array<${typeLabel(document, schema.items, depth + 1)}>`
  if (schema.properties) return `object {${Object.keys(schema.properties).slice(0, 8).join(', ')}}`
  if (schema.type) return schema.type
  return 'any'
}

export class ApiSpec {
  constructor(document) {
    if (!document || typeof document !== 'object' || !document.paths) {
      throw new Error('OpenAPI document has no paths')
    }
    this.document = document
    this.operations = []
    for (const [path, pathItem] of Object.entries(document.paths)) {
      if (!pathItem || typeof pathItem !== 'object') continue
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!HTTP_METHODS.includes(method) || !operation || typeof operation !== 'object') continue
        this.operations.push({
          method: method.toUpperCase(),
          path,
          operationId: operation.operationId || '',
          summary: operation.summary || '',
          description: operation.description || '',
          tags: operation.tags || [],
          deprecated: Boolean(operation.deprecated),
          parameters: this.#parametersFor(pathItem, operation),
          operation,
        })
      }
    }
  }

  get title() {
    return this.document.info?.title || 'beaconcha.in API'
  }

  get operationCount() {
    return this.operations.length
  }

  #parametersFor(pathItem, operation) {
    const parameters = [...(pathItem.parameters || []), ...(operation.parameters || [])]
    return parameters.map((parameter) => resolveRef(this.document, parameter))
  }

  /** Keyword search over paths, summaries, tags and descriptions. */
  search(query, { limit = 10 } = {}) {
    const tokens = tokenize(query)
    if (!tokens.length) return []
    const scored = this.operations.map((operation) => ({
      operation,
      score: tokens.reduce((total, token) => total + this.#score(operation, token), 0),
    }))
    return scored
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.operation.path.localeCompare(b.operation.path))
      .slice(0, limit)
      .map((entry) => entry.operation)
  }

  #score(operation, token) {
    let score = 0
    const operationId = camelWords(operation.operationId)
    const path = operation.path.toLowerCase()
    const summary = String(operation.summary).toLowerCase()
    const description = String(operation.description).toLowerCase()

    if (operationId.split(/[^a-z0-9]+/).includes(token)) score += 12
    else if (operationId.includes(token)) score += 6
    if (path.includes(token)) score += 6
    if (summary.split(/[^a-z0-9]+/).includes(token)) score += 6
    else if (summary.includes(token)) score += 3
    if (operation.tags.some((tag) => String(tag).toLowerCase().includes(token))) score += 4
    if (description.includes(token)) score += 1
    return score
  }

  findByOperationId(operationId) {
    const needle = String(operationId || '').toLowerCase()
    return this.operations.find((operation) => operation.operationId.toLowerCase() === needle)
  }

  findByMethodAndPath(method, path) {
    const needle = String(method || 'GET').toUpperCase()
    return this.operations.find(
      (operation) => operation.method === needle && pathMatches(operation.path, path)
    )
  }

  /** Human/agent readable description of a single operation. */
  describe(operation, { includeDocument = true } = {}) {
    const lines = []
    lines.push(`${operation.method} ${operation.path}`)
    if (operation.summary) lines.push(`Summary: ${operation.summary}`)
    if (operation.operationId) lines.push(`operationId: ${operation.operationId}`)
    if (operation.tags.length) lines.push(`Tag: ${operation.tags.join(', ')}`)
    if (operation.deprecated) lines.push('Deprecated: yes')
    lines.push('')

    const description = String(operation.description || '').trim()
    if (description) lines.push(description, '')

    if (operation.parameters.length) {
      lines.push('Parameters:')
      for (const parameter of operation.parameters) {
        const schema = resolveRef(this.document, parameter.schema)
        const required = parameter.required ? 'required' : 'optional'
        const example = schema?.example !== undefined ? ` example: ${JSON.stringify(schema.example)}` : ''
        lines.push(
          `- ${parameter.name} (${parameter.in}, ${required}, ${typeLabel(this.document, parameter.schema)}): ${String(parameter.description || '').trim()}${example}`
        )
      }
      lines.push('')
    }

    const requestBody = operation.operation?.requestBody
      ? resolveRef(this.document, operation.operation.requestBody)
      : undefined
    if (requestBody) {
      lines.push('Request body:')
      for (const [mediaType, media] of Object.entries(requestBody.content || {})) {
        lines.push(`- ${mediaType}: ${typeLabel(this.document, media.schema)}`)
        const schema = resolveRef(this.document, media.schema)
        for (const [name, property] of Object.entries(schema?.properties || {})) {
          lines.push(`  - ${name} (${typeLabel(this.document, property)}): ${String(property.description || '').trim()}`)
        }
      }
      lines.push('')
    }

    const responses = operation.operation?.responses || {}
    if (Object.keys(responses).length) {
      lines.push('Responses:')
      for (const [code, rawResponse] of Object.entries(responses)) {
        const response = resolveRef(this.document, rawResponse)
        lines.push(`- ${code}: ${String(response.description || '').trim()}`)
        for (const [mediaType, media] of Object.entries(response.content || {})) {
          lines.push(`  - ${mediaType}: ${typeLabel(this.document, media.schema)}`)
          const example = media.example ?? Object.values(media.examples || {})[0]?.value
          if (example !== undefined) {
            const json = JSON.stringify(example, null, 2)
            lines.push(`    example: ${json.length > 800 ? `${json.slice(0, 800)}...` : json}`)
          }
        }
      }
      lines.push('')
    }

    if (includeDocument) {
      lines.push(
        `Full reference: ${this.document.servers?.[0]?.url || 'https://beaconcha.in'}/llms-full.txt`
      )
    }
    return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()
  }

  toJSON() {
    return {
      title: this.title,
      apiVersion: this.document.info?.version,
      operationCount: this.operationCount,
      operations: this.operations.map((operation) => ({
        method: operation.method,
        path: operation.path,
        operationId: operation.operationId,
        summary: operation.summary,
        tags: operation.tags,
      })),
    }
  }
}

/** Matches `{placeholder}` path templates against a concrete path. */
export function pathMatches(template, path) {
  const normalize = (value) =>
    String(value || '')
      .split('?')[0]
      .replace(/\/+$/, '')
      .split('/')
  const templateParts = normalize(template)
  const pathParts = normalize(path)
  if (templateParts.length !== pathParts.length) return false
  return templateParts.every((part, index) => {
    if (part.startsWith('{') && part.endsWith('}')) return pathParts[index].length > 0
    return part === pathParts[index]
  })
}

/**
 * Loads the spec from a local file when configured, otherwise from the API host.
 * Returns an ApiSpec, or throws with a message that explains both attempts.
 */
export async function loadSpec({ openApiFile, apiUrl, fetchImpl = globalThis.fetch, timeoutMs = 30000 } = {}) {
  if (openApiFile) {
    const contents = await readFile(openApiFile, 'utf8')
    return new ApiSpec(yaml.load(contents))
  }
  if (!apiUrl) throw new Error('no OpenAPI source configured')
  const url = `${apiUrl.replace(/\/+$/, '')}/openapi/bundled.yaml`
  const response = await fetchImpl(url, {
    headers: { accept: 'application/yaml,text/yaml;q=0.9,*/*;q=0.8' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`)
  const contents = await response.text()
  return new ApiSpec(yaml.load(contents))
}
