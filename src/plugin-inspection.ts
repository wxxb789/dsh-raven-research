import { fileURLToPath } from 'node:url'

import { type SourceCheckRequest, type SourceCheckResult } from './domain.js'
import { sourceInspectionSha256 } from './source.js'

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  apos: "'",
  gt: '>',
  lt: '<',
  nbsp: ' ',
  quot: '"',
  mdash: '\u2014',
  ndash: '\u2013',
  horbar: '\u2015',
  minus: '\u2212',
  lsquo: '\u2018',
  rsquo: '\u2019',
  sbquo: '\u201A',
  ldquo: '\u201C',
  rdquo: '\u201D',
  bdquo: '\u201E',
  laquo: '\u00AB',
  raquo: '\u00BB',
  lsaquo: '\u2039',
  rsaquo: '\u203A',
  hellip: '\u2026',
  bull: '\u2022',
  middot: '\u00B7',
  prime: '\u2032',
  Prime: '\u2033',
  ensp: '\u2002',
  emsp: '\u2003',
  thinsp: '\u2009',
  hairsp: '\u200A',
  shy: '\u00AD',
  zwnj: '\u200C',
  zwj: '\u200D',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  deg: '\u00B0',
  plusmn: '\u00B1',
  times: '\u00D7',
  divide: '\u00F7',
  frac12: '\u00BD',
  frac14: '\u00BC',
  frac34: '\u00BE',
  sect: '\u00A7',
  para: '\u00B6',
  dagger: '\u2020',
  Dagger: '\u2021',
  permil: '\u2030',
  euro: '\u20AC',
  pound: '\u00A3',
  yen: '\u00A5',
  cent: '\u00A2',
  larr: '\u2190',
  rarr: '\u2192',
  harr: '\u2194',
  ne: '\u2260',
  le: '\u2264',
  ge: '\u2265',
}

function entityCodePoint(codePoint: number): string | undefined {
  if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10FFFF) return undefined
  if (codePoint >= 0xD800 && codePoint <= 0xDFFF) return undefined
  return String.fromCodePoint(codePoint)
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (entity, decimal: string) =>
      entityCodePoint(Number.parseInt(decimal, 10)) ?? entity)
    .replace(/&#x([\da-f]+);/gi, (entity, hexadecimal: string) =>
      entityCodePoint(Number.parseInt(hexadecimal, 16)) ?? entity)
    .replace(/&([a-z][a-z\d]*);/gi, (entity, name: string) => HTML_ENTITIES[name]
      ?? HTML_ENTITIES[name.toLowerCase()]
      ?? entity)
}

const TYPOGRAPHIC_FOLDS: readonly (readonly [RegExp, string])[] = [
  [/\u00AD|\u200B|\u2060|\uFEFF/g, ''],
  [/[\u2018\u2019\u201A\u201B\u2032\u02BC\u02B9\u2035]/g, "'"],
  [/[\u201C\u201D\u201E\u201F\u2033\u2036\u3003]/g, '"'],
  [/[\u2010\u2011\u2012\u2013\u2014\u2015\u2043\uFE58\uFE63\uFF0D]/g, '-'],
]

export function normalizedEvidence(value: string): string {
  let text = decodeHtmlEntities(value).normalize('NFC')
  for (const [pattern, replacement] of TYPOGRAPHIC_FOLDS) text = text.replaceAll(pattern, replacement)
  return text.replaceAll(/\s+/g, ' ').trim()
}

function longestPrefixMatch(body: string, excerpt: string): { length: number; index: number } {
  let low = 1
  let high = excerpt.length
  let length = 0
  let index = -1
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const found = body.indexOf(excerpt.slice(0, middle))
    if (found === -1) {
      high = middle - 1
    } else {
      length = middle
      index = found
      low = middle + 1
    }
  }
  return { length, index }
}

/** Actionable repair guidance: where the recorded anchor stops matching, and what the source actually says. */
export function excerptMismatchDetail(body: string, excerpt: string, locator: string): string {
  const { length, index } = longestPrefixMatch(body, excerpt)
  if (length === 0 || index === -1) {
    return `no part of the recorded excerpt occurs in the retrieved source at ${locator};`
      + ' treat this as a possible fabricated quotation rather than an anchor repair'
  }
  const window = body.slice(index, index + Math.min(excerpt.length + 40, 240)).trim()
  return `recorded excerpt diverges from the retrieved source at ${locator} after ${length}`
    + ` matching character(s); nearest retrieved passage: "${window}".`
    + ' Replace the excerpt with the shortest exact contiguous phrase that still carries the Claim,'
    + ' without adding terminal punctuation the source does not contain'
}

interface InspectionReceipt {
  readonly toolName: string
  readonly arguments: unknown
  readonly text: string
  readonly meta?: Record<string, unknown>
}

type InspectionLookup =
  | { readonly status: 'ok'; readonly receipt: InspectionReceipt }
  | { readonly status: 'unavailable'; readonly detail: string }

interface InspectionEventIndex {
  readonly callIds: string[]
  readonly calls: Map<string, Record<string, unknown>[]>
  readonly results: Map<string, Record<string, unknown>[]>
}

function inspectionEventIndex(events: readonly unknown[]): InspectionEventIndex {
  const callIds: string[] = []
  const calls = new Map<string, Record<string, unknown>[]>([])
  const results = new Map<string, Record<string, unknown>[]>([])
  const add = (target: Map<string, Record<string, unknown>[]>, id: string, value: Record<string, unknown>) => {
    target.set(id, [...(target.get(id) ?? []), value])
  }
  for (const raw of events) {
    const event = asRecord(raw)
    const data = asRecord(event?.data)
    const callId = event?.type === 'tool/call' && typeof data?.callId === 'string'
      ? data.callId
      : event?.type === 'tool/code-dispatch-start' && typeof data?.subCallId === 'string' ? data.subCallId : undefined
    if (callId !== undefined && data !== undefined) {
      callIds.push(callId)
      add(calls, callId, data)
    }
    if (event?.type === 'tool/code-dispatch' && typeof data?.subCallId === 'string') add(results, data.subCallId, data)
    if (event?.type === 'tool/result') {
      const source = asRecord(asRecord(data?.message)?.source)
      if (typeof source?.callId === 'string' && data !== undefined) add(results, source.callId, data)
    }
  }
  return { callIds, calls, results }
}

function textBlocks(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const text: string[] = []
  for (const raw of value) {
    const block = asRecord(raw)
    if (block?.type === 'text' && typeof block.text === 'string') text.push(block.text)
  }
  return text
}

function inspectionReceiptFromIndex(index: InspectionEventIndex, callId: string): InspectionLookup {
  const calls = index.calls.get(callId) ?? []
  const results = index.results.get(callId) ?? []
  if (calls.length !== 1 || results.length !== 1) {
    return { status: 'unavailable', detail: 'inspection call ' + callId + ' is absent or ambiguous in the owning session log' }
  }
  const call = calls[0]
  const result = results[0]
  if (typeof call?.name !== 'string' || call.arguments === undefined) {
    return { status: 'unavailable', detail: 'inspection call ' + callId + ' has no usable tool identity or arguments' }
  }
  let args: unknown = call.arguments
  if (typeof call.arguments === 'string') {
    try {
      args = JSON.parse(call.arguments)
    } catch {
      return { status: 'unavailable', detail: 'inspection call ' + callId + ' has malformed recorded arguments' }
    }
  }
  if (result?.error !== undefined || result?.isError === true) {
    return { status: 'unavailable', detail: 'inspection call ' + callId + ' ended with a recorded tool error' }
  }
  if (Array.isArray(result?.content)) {
    return {
      status: 'ok',
      receipt: {
        toolName: call.name,
        arguments: args,
        text: textBlocks(result.content).join('\n'),
      },
    }
  }
  const message = asRecord(result?.message)
  const outer = Array.isArray(message?.content) ? message.content : []
  const blocks = outer
    .map(asRecord)
    .filter((block): block is Record<string, unknown> => block !== undefined && block.type === 'tool-result' && block.toolCallId === callId)
  if (blocks.length !== 1 || blocks[0]?.isError === true) {
    return { status: 'unavailable', detail: 'inspection call ' + callId + ' has no successful model-visible result' }
  }
  const meta = asRecord(result?.meta)
  return {
    status: 'ok',
    receipt: {
      toolName: call.name,
      arguments: args,
      text: textBlocks(blocks[0]?.content).join('\n'),
      ...(meta === undefined ? {} : { meta }),
    },
  }
}

function inspectionReceipt(events: readonly unknown[], callId: string): InspectionLookup {
  return inspectionReceiptFromIndex(inspectionEventIndex(events), callId)
}

function containsResourceArgument(
  value: unknown,
  candidates: readonly string[],
  origin: SourceCheckRequest['resource']['origin'],
): boolean {
  const object = asRecord(value)
  if (object === undefined) return false
  const keys = origin === 'mcp'
    ? ['uri', 'resourceUri', 'resource_uri']
    : ['file_path', 'path', 'uri']
  return keys.some(key => typeof object[key] === 'string' && candidates.includes(object[key]))
}

function fileArgumentCandidates(uri: string): string[] {
  try {
    const path = fileURLToPath(uri)
    return process.platform === 'win32'
      ? [...new Set([uri, path, path.replaceAll('\\', '/'), path.replaceAll('/', '\\')])]
      : [uri, path]
  } catch {
    return [uri]
  }
}

function truncatedReadLine(value: string): boolean {
  return /\.\.\. \(line truncated to \d+ chars\)$/u.test(value)
}

function markdownFromReadMeta(
  meta: Record<string, unknown> | undefined,
  uri: string,
): { readonly markdown: string; readonly coverage: 'full' | 'segment' } | undefined {
  if (meta === undefined
    || typeof meta.path !== 'string'
    || !Number.isSafeInteger(meta.offset)
    || (meta.offset as number) < 1
    || !Number.isSafeInteger(meta.totalLines)
    || (meta.totalLines as number) < 0
    || !Array.isArray(meta.lines)) return undefined
  const expected = fileArgumentCandidates(uri).slice(1)
    .map(path => process.platform === 'win32' ? path.toLowerCase() : path)
  const actual = process.platform === 'win32' ? meta.path.toLowerCase() : meta.path
  if (!expected.includes(actual)) return undefined
  const offset = meta.offset as number
  const totalLines = meta.totalLines as number
  const lines: string[] = []
  let expectedNumber = offset
  for (const raw of meta.lines) {
    const line = asRecord(raw)
    if (line?.number !== expectedNumber || typeof line.text !== 'string' || truncatedReadLine(line.text)) return undefined
    expectedNumber += 1
    lines.push(line.text)
  }
  const end = lines.length === 0 ? offset - 1 : expectedNumber - 1
  if (end > totalLines) return undefined
  return {
    markdown: lines.join('\n'),
    coverage: offset === 1 && end === totalLines ? 'full' : 'segment',
  }
}

function markdownFromRenderedRead(
  text: string,
  uri: string,
): { readonly markdown: string; readonly coverage: 'full' | 'segment' } | undefined {
  const path = /<path>([^<]+)<\/path>/u.exec(text)?.[1]
  const body = /<content>\r?\n([\s\S]*?)\r?\n<\/content>/u.exec(text)?.[1]
  if (path === undefined || body === undefined) return undefined
  const expected = fileArgumentCandidates(uri).slice(1)
    .map(value => process.platform === 'win32' ? value.toLowerCase() : value)
  const actual = process.platform === 'win32' ? path.toLowerCase() : path
  if (!expected.includes(actual)) return undefined
  const rawLines = body.split(/\r?\n/u)
  const first = /^(\d+):(?: )?(.*)$/u.exec(rawLines[0] ?? '')
  if (first === null) return undefined
  const lines: string[] = []
  const start = Number(first[1])
  if (!Number.isSafeInteger(start) || start < 1) return undefined
  let expectedNumber = start
  let index = 0
  for (; index < rawLines.length; index += 1) {
    const match = /^(\d+):(?: )?(.*)$/u.exec(rawLines[index] ?? '')
    if (match === null) break
    const line = match[2] ?? ''
    if (Number(match[1]) !== expectedNumber || truncatedReadLine(line)) return undefined
    lines.push(line)
    expectedNumber += 1
  }
  const end = expectedNumber - 1
  if (!Number.isSafeInteger(end)) return undefined
  const footer = rawLines.slice(index).join('\n').trim()
  const complete = /^\(End of file - total (\d+) lines\)$/u.exec(footer)
  const windowed = /^\(Showing lines (\d+)-(\d+) of (\d+)\. Use offset=(\d+) to continue\.\)$/u.exec(footer)
  const capped = /^\(Output capped\. Showing lines (\d+)-(\d+)\. Use offset=(\d+) to continue\.\)$/u.exec(footer)
  if (complete !== null) {
    const total = Number(complete[1])
    if (!Number.isSafeInteger(total) || end !== total) return undefined
    return { markdown: lines.join('\n'), coverage: start === 1 ? 'full' : 'segment' }
  }
  if (windowed !== null) {
    const [footerStart, footerEnd, total, next] = windowed.slice(1).map(Number)
    if (![footerStart, footerEnd, total, next].every(Number.isSafeInteger)
      || start !== footerStart || end !== footerEnd || end >= total! || end + 1 !== next) return undefined
    return { markdown: lines.join('\n'), coverage: 'segment' }
  }
  if (capped !== null) {
    const [footerStart, footerEnd, next] = capped.slice(1).map(Number)
    if (![footerStart, footerEnd, next].every(Number.isSafeInteger)
      || start !== footerStart || end !== footerEnd || end + 1 !== next) return undefined
    return { markdown: lines.join('\n'), coverage: 'segment' }
  }
  return undefined
}

function inspectionFailure(source: SourceCheckRequest, checkedAt: string, detail: string, status: 'failed' | 'unavailable'): SourceCheckResult {
  return {
    sourceId: source.sourceId,
    status,
    checkedAt,
    detail: detail + '. Original resource: ' + source.resource.uri + '; keep the Claim deferred',
  }
}

function attestedNonReadCoverage(toolName: string, requestedCoverage: unknown): 'full' | 'unknown' {
  return toolName.startsWith('mcp__') && toolName.endsWith('__read_resource')
    && requestedCoverage === 'full' ? 'full' : 'unknown'
}

function inspectionProducerMatchesOrigin(resource: SourceCheckRequest['resource'], toolName: string): boolean {
  if (resource.origin === 'mcp') {
    return resource.sourceName !== undefined && toolName.startsWith(`mcp__${resource.sourceName}__`)
  }
  return !toolName.startsWith('mcp__')
}

function validateInspectionReceipt(source: SourceCheckRequest, checkedAt: string, events: readonly unknown[]): SourceCheckResult | undefined {
  const representation = source.representation
  if (representation === null || representation.markdown === undefined || representation.inspectionCallId === undefined) return undefined
  const found = inspectionReceipt(events, representation.inspectionCallId)
  if (found.status === 'unavailable') return inspectionFailure(source, checkedAt, found.detail, 'unavailable')
  const receipt = found.receipt
  if (receipt.toolName !== representation.producedBy) {
    return inspectionFailure(source, checkedAt, 'representation producer does not match inspection tool ' + receipt.toolName, 'failed')
  }
  if (!inspectionProducerMatchesOrigin(source.resource, receipt.toolName)) {
    return inspectionFailure(source, checkedAt, 'inspection tool does not match the Original Resource origin', 'failed')
  }
  const candidates = source.resource.origin === 'local' || source.resource.origin === 'llm-wiki'
    ? fileArgumentCandidates(source.resource.uri)
    : [source.resource.uri]
  const readObservation = receipt.toolName === 'read'
    ? markdownFromReadMeta(receipt.meta, source.resource.uri)
      ?? markdownFromRenderedRead(receipt.text, source.resource.uri)
    : undefined
  const observedMarkdown = receipt.toolName === 'read'
    ? readObservation?.markdown
    : receipt.text === representation.markdown ? representation.markdown : undefined
  if (receipt.toolName === 'read' && readObservation?.coverage !== representation.coverage) {
    return inspectionFailure(source, checkedAt, 'recorded Markdown coverage does not match the read result', 'failed')
  }
  if (receipt.toolName !== 'read'
    && representation.coverage !== attestedNonReadCoverage(receipt.toolName, representation.coverage)) {
    return inspectionFailure(source, checkedAt, 'recorded Markdown coverage does not match what the inspection tool attests', 'failed')
  }
  if (receipt.toolName !== 'read'
    && !containsResourceArgument(receipt.arguments, candidates, source.resource.origin)) {
    return inspectionFailure(source, checkedAt, 'inspection arguments do not identify this Original Resource', 'failed')
  }
  if (observedMarkdown !== representation.markdown) {
    return inspectionFailure(source, checkedAt, 'recorded Markdown does not match the successful inspection result', 'failed')
  }
  return undefined
}

function equivalentTrailingNewlines(left: string, right: string): boolean {
  return left.replace(/(?:\r?\n)+$/u, '') === right.replace(/(?:\r?\n)+$/u, '')
}

export function normalizeSourceRepresentations(input: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (input?.action !== 'checkpoint' || !Array.isArray(input.sources)) return input
  let changed = false
  const sources = input.sources.map((raw) => {
    const source = asRecord(raw)
    const resource = asRecord(source?.resource)
    const representation = asRecord(source?.representation)
    if (source === undefined || resource === undefined || representation === undefined) return raw
    let nextResource = resource
    let nextRepresentation = representation
    const origin = typeof resource.origin === 'string' ? resource.origin.toLowerCase() : resource.origin
    if (origin !== resource.origin && ['web', 'local', 'llm-wiki', 'mcp'].includes(String(origin))) {
      nextResource = { ...nextResource, origin }
      changed = true
    }
    if (origin === 'web' && representation.coverage !== 'unknown') {
      nextRepresentation = { ...nextRepresentation, coverage: 'unknown' }
      changed = true
    }
    if (resource.mediaType === undefined && representation.format === 'markdown'
      && representation.derivation === 'original') {
      nextResource = { ...nextResource, mediaType: 'text/markdown' }
      changed = true
    }
    return nextResource === resource && nextRepresentation === representation
      ? raw
      : { ...source, resource: nextResource, representation: nextRepresentation }
  })
  return changed ? { ...input, sources } : input
}

export function resolveInspectionCallIds(
  input: Record<string, unknown> | undefined,
  events: readonly unknown[],
  field: 'sources' | 'documents',
): Record<string, unknown> | undefined {
  const actionMatches = field === 'sources'
    ? input?.action === 'checkpoint'
    : input?.action === 'adopt' || input?.action === 'ingest'
  const rawEntries = input?.[field]
  if (!actionMatches || !Array.isArray(rawEntries)) return input
  const index = inspectionEventIndex(events)
  const lookups = new Map<string, InspectionLookup>()
  const lookup = (callId: string) => {
    const existing = lookups.get(callId)
    if (existing !== undefined) return existing
    const value = inspectionReceiptFromIndex(index, callId)
    lookups.set(callId, value)
    return value
  }
  let changed = false
  const entries = rawEntries.map((raw) => {
    const source = asRecord(raw)
    const resource = asRecord(source?.resource)
    const representation = asRecord(source?.representation)
    if (source === undefined || resource === undefined || representation === undefined
      || resource.origin === 'web' || typeof representation.inspectionCallId === 'string'
      || typeof representation.producedBy !== 'string' || typeof representation.markdown !== 'string') return raw
    const mcpProducer = representation.producedBy.startsWith('mcp__')
    if (resource.origin === 'mcp'
      ? typeof resource.sourceName !== 'string'
        || !representation.producedBy.startsWith(`mcp__${resource.sourceName}__`)
      : mcpProducer) return raw
    const candidates = typeof resource.uri === 'string'
      ? (resource.origin === 'local' || resource.origin === 'llm-wiki'
          ? fileArgumentCandidates(resource.uri)
          : [resource.uri])
      : []
    for (const callId of index.callIds.toReversed()) {
      const found = lookup(callId)
      if (found.status !== 'ok' || found.receipt.toolName !== representation.producedBy
        || (found.receipt.toolName !== 'read'
          && !containsResourceArgument(found.receipt.arguments, candidates, resource.origin as SourceCheckRequest['resource']['origin']))) continue
      const observed: { readonly markdown: string; readonly coverage: 'full' | 'segment' | 'unknown' } | undefined = found.receipt.toolName === 'read'
        ? markdownFromReadMeta(found.receipt.meta, resource.uri as string)
          ?? markdownFromRenderedRead(found.receipt.text, resource.uri as string)
        : equivalentTrailingNewlines(found.receipt.text, representation.markdown)
          ? { markdown: found.receipt.text, coverage: attestedNonReadCoverage(found.receipt.toolName, representation.coverage) }
          : undefined
      if (observed === undefined
        || !equivalentTrailingNewlines(observed.markdown, representation.markdown)
        || observed.coverage !== representation.coverage) continue
      changed = true
      return {
        ...source,
        representation: { ...representation, inspectionCallId: callId, markdown: observed.markdown },
      }
    }
    return raw
  })
  return changed ? { ...input, [field]: entries } : input
}

export function classifyMarkdownRepresentation(
  source: SourceCheckRequest,
  checkedAt: string,
  events: readonly unknown[],
): SourceCheckResult {
  const representation = source.representation
  const markdown = representation?.markdown
  if (representation === null || markdown === undefined) {
    const media = source.resource.mediaType === undefined ? 'unknown media type' : source.resource.mediaType
    const capability = source.resource.origin === 'mcp'
      ? 'the MCP capability was unavailable, returned unsupported content, or conversion failed'
      : 'the resource was unreadable, unsupported, or conversion failed'
    return {
      sourceId: source.sourceId,
      status: 'unavailable',
      checkedAt,
      detail: 'no normalized Markdown representation is available for the ' + source.resource.origin
        + ' resource (' + media + '): ' + capability + '. The original resource remains ' + source.resource.uri
        + '; keep the Claim deferred rather than treating the excerpt as verified',
    }
  }
  const expectedInspectionSha256 = sourceInspectionSha256(source.resource, representation)
  if (source.inspectionSha256 !== expectedInspectionSha256) {
    const receiptFailure = validateInspectionReceipt(source, checkedAt, events)
    if (receiptFailure !== undefined) return receiptFailure
  }
  const normalized = normalizedEvidence(markdown)
  const excerpt = normalizedEvidence(source.excerpt)
  if (normalized.length === 0) {
    return {
      sourceId: source.sourceId,
      status: 'unavailable',
      checkedAt,
      detail: 'the normalized Markdown representation is empty, so the excerpt at ' + source.locator
        + ' could be neither confirmed nor disproved; the original resource remains ' + source.resource.uri,
    }
  }
  if (!normalized.includes(excerpt)) {
    return {
      sourceId: source.sourceId,
      status: 'failed',
      checkedAt,
      detail: excerptMismatchDetail(normalized, excerpt, source.locator),
    }
  }
  return {
    sourceId: source.sourceId,
    status: 'reachable',
    checkedAt,
    detail: 'verified against the ' + representation.derivation + ' Markdown representation produced by '
      + representation.producedBy + '; original resource: ' + source.resource.uri,
  }
}
