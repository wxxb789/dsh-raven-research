import { settleWithAbort } from './abort.js'
import {
  RAVEN_LIMITS,
  type RavenExecution,
  type RavenSourceRepresentation,
  type RavenSourceResource,
  type RavenTaskState,
  RavenTypeError,
  type SourceCheckRequest,
  type SourceCheckResult,
  type SourceVerifier,
} from './domain.js'
import { sourceInspectionSha256 } from './source.js'
import { markdownText, renderWikiPage, sha256Hex, wikiSlug, wikiYamlList, wikiYamlString } from './wiki-format.js'
import { renderWikiRawPages, WIKI_LOG_SEED, wikiConfidence } from './wiki.js'

export const WORKSPACE_PAGE_TYPES = ['query', 'concept', 'entity', 'comparison'] as const
export type RavenWorkspacePageType = typeof WORKSPACE_PAGE_TYPES[number]

export const STRUCTURE_PATHS = ['wiki/SCHEMA.md', 'wiki/index.md', 'wiki/log.md'] as const
export const GENERATED_INDEX_MARKER = '<!-- raven-workspace-index:v1 -->'

export const PAGE_DIRECTORIES: Readonly<Record<RavenWorkspacePageType, string>> = {
  query: 'queries',
  concept: 'concepts',
  entity: 'entities',
  comparison: 'comparisons',
}

export const PAGE_HEADINGS: Readonly<Record<RavenWorkspacePageType, string>> = {
  query: 'Queries',
  concept: 'Concepts',
  entity: 'Entities',
  comparison: 'Comparisons',
}

export const SCHEMA_SEED = `# Wiki Schema

Markdown files are the source of truth. Generated indexes are disposable derived state and may be rebuilt from pages.

## Layers

- \`raw/\` — immutable source material. New observations create new pages; never rewrite an older capture.
- \`queries/\`, \`concepts/\`, \`entities/\`, \`comparisons/\` — maintained knowledge pages.
- \`SCHEMA.md\`, \`index.md\`, \`log.md\` — conventions, a derived catalog, and append-only history.

## Conventions

- Every knowledge and raw page starts with YAML frontmatter.
- Knowledge pages use \`sources:\` to link immutable raw pages and record \`confidence\` honestly.
- Unresolved disagreement uses \`contested: true\` and retains \`contradictions:\`; history is appended, not erased.
- Existing llm-wiki pages remain valid. Raven adds no required database, embeddings, or proprietary repository manifest.
- Non-Markdown Original Resources are normalized once by the ordinary Source layer; raw pages name that producer and preserve the normalized Markdown bytes.
`

export interface RavenWorkspaceFile {
  readonly path: string
  readonly content: string
}

export interface RavenWorkspaceDocument {
  readonly title: string
  readonly resource: RavenSourceResource
  readonly representation: RavenSourceRepresentation | null
  readonly asOf?: string
}

export interface RavenWorkspaceIssue {
  readonly severity: 'error' | 'warning'
  readonly code: string
  readonly detail: string
  readonly path?: string
}

export interface RavenWorkspaceHealth {
  readonly status: 'healthy' | 'degraded' | 'unhealthy'
  readonly issues: readonly RavenWorkspaceIssue[]
}

export interface ParsedPage {
  readonly fields: Readonly<Record<string, string>>
  readonly lists: Readonly<Record<string, readonly string[]>>
  readonly body: string
}

interface FrontmatterField {
  readonly key: string
  readonly start: number
  readonly end: number
  readonly value: string
  readonly continuation: readonly string[]
}

export interface VerifiedDocument {
  readonly document: RavenWorkspaceDocument
  readonly check: SourceCheckResult
}

const MANAGED_LIST_FIELDS = new Set(['tags', 'sources', 'raven_tasks', 'contradictions'])

function frontmatterFields(lines: readonly string[]): FrontmatterField[] {
  const starts: Array<{ readonly key: string; readonly start: number; readonly value: string }> = []
  for (const [index, line] of lines.entries()) {
    const match = /^([a-z0-9_]+):(?:[ \t]*(.*))$/.exec(line)
    if (match !== null) starts.push({ key: match[1] ?? '', start: index, value: (match[2] ?? '').trim() })
  }
  return starts.map((field, index) => {
    const end = starts[index + 1]?.start ?? lines.length
    return { ...field, end, continuation: lines.slice(field.start + 1, end) }
  })
}

export function yamlString(value: string): string | undefined {
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.startsWith('"')) {
    if (!trimmed.endsWith('"')) return undefined
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return typeof parsed === 'string' ? parsed : undefined
    } catch {
      return undefined
    }
  }
  if (trimmed.startsWith("'")) {
    if (!trimmed.endsWith("'")) return undefined
    return trimmed.slice(1, -1).replaceAll("''", "'")
  }
  if (['[', '{', '&', '*', '!', '|', '>'].some(prefix => trimmed.startsWith(prefix))) return undefined
  if (/(?:^|\s)#/.test(trimmed)) return undefined
  return trimmed
}

function flowYamlList(value: string): string[] | undefined {
  const trimmed = value.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined
  const body = trimmed.slice(1, -1)
  if (body.trim().length === 0) return []
  const rawItems: string[] = []
  let start = 0
  let quote: '"' | "'" | undefined
  let escaped = false
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]
    if (quote === '"') {
      if (escaped) {
        escaped = false
      } else if (character === '\\') {
        escaped = true
      } else if (character === '"') {
        quote = undefined
      }
      continue
    }
    if (quote === "'") {
      if (character === "'" && body[index + 1] === "'") {
        index += 1
      } else if (character === "'") {
        quote = undefined
      }
      continue
    }
    if (character === '"' || character === "'") {
      quote = character
    } else if (character === ',') {
      rawItems.push(body.slice(start, index))
      start = index + 1
    } else if (character === '[' || character === ']' || character === '{' || character === '}') {
      return undefined
    }
  }
  if (quote !== undefined || escaped) return undefined
  rawItems.push(body.slice(start))
  const items = rawItems.map(yamlString)
  return items.some(item => item === undefined) ? undefined : items as string[]
}

function managedYamlList(field: FrontmatterField): string[] | undefined {
  const structural = field.continuation.filter(line => line.trim().length > 0 && !/^\s*#/.test(line))
  if (field.value.length > 0) {
    if (structural.length > 0) return undefined
    return flowYamlList(field.value)
  }
  const items: string[] = []
  for (const line of structural) {
    const match = /^[ \t]*-[ \t]+(.+)$/.exec(line)
    if (match === null) return undefined
    const item = yamlString(match[1] ?? '')
    if (item === undefined) return undefined
    items.push(item)
  }
  return items
}

export function parsePage(content: string): ParsedPage | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(content)
  if (match === null) return undefined
  const lines = (match[1] ?? '').split(/\r?\n/)
  const fields: Record<string, string> = {}
  const lists: Record<string, readonly string[]> = {}
  const seenManaged = new Set<string>()
  for (const field of frontmatterFields(lines)) {
    fields[field.key] = field.value
    if (!MANAGED_LIST_FIELDS.has(field.key)) continue
    if (seenManaged.has(field.key)) return undefined
    seenManaged.add(field.key)
    const values = managedYamlList(field)
    if (values === undefined) return undefined
    lists[field.key] = values
  }
  return { fields, lists, body: match[2] ?? '' }
}

export function unquote(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  return yamlString(value) ?? value.trim()
}

export function pageList(page: ParsedPage | undefined, key: string): readonly string[] {
  return page?.lists[key] ?? []
}

export function fileMap(files: readonly RavenWorkspaceFile[]): Map<string, string> {
  return new Map(files.map(file => [file.path, file.content]))
}

export function relativeWikiPath(path: string): string {
  return path.replace(/^wiki\//, '')
}

export function operationMarker(id: string): string {
  return `<!-- raven-workspace-op:${id} -->`
}

export function logHas(files: readonly RavenWorkspaceFile[], marker: string): boolean {
  return files.find(file => file.path === 'wiki/log.md')?.content.includes(marker) === true
}

export function logEntry(at: string, action: string, subject: string, id: string, details: readonly string[]): string {
  const safeSubject = markdownText(subject)
  return [
    `\n## [${at.slice(0, 10)}] ${action} | ${safeSubject}`,
    ...details.map(detail => `- ${detail}`),
    operationMarker(id),
    '',
  ].join('\n')
}

export function summaryFromBody(body: string): string {
  for (const block of body.split(/\r?\n\s*\r?\n/)) {
    if (/^#{1,6}\s+[^\r\n]+$/.test(block.trim())) continue
    const text = block
      .replaceAll(/<!--.*?-->/gs, ' ')
      .replaceAll(/^#{1,6}\s+/gm, '')
      .replaceAll(/^>\s?/gm, '')
      .replaceAll(/\[([^\]]+)]\([^)]*\)/g, '$1')
      .replaceAll(/\[\[([^\]|]+)(?:\|([^\]]+))?]]/g, '$2$1')
      .replaceAll(/[*_`~]/g, '')
      .replaceAll(/\s+/g, ' ')
      .trim()
    if (text.length > 0) return text.slice(0, 200)
  }
  return 'No summary recorded.'
}

export function titleFrom(file: RavenWorkspaceFile, parsed: ParsedPage | undefined): string {
  const declared = unquote(parsed?.fields.title)
  if (declared !== undefined && declared.length > 0) return declared
  const heading = /^#\s+(.+)$/m.exec(parsed?.body ?? file.content)?.[1]?.trim()
  return heading === undefined || heading.length === 0 ? file.path.split('/').at(-1)?.replace(/\.md$/, '') ?? file.path : heading
}

export function renderIndex(files: readonly RavenWorkspaceFile[]): string {
  const sections: Array<{ readonly heading: string; readonly prefix: string }> = [
    ...WORKSPACE_PAGE_TYPES.map(type => ({
      heading: PAGE_HEADINGS[type],
      prefix: `wiki/${PAGE_DIRECTORIES[type]}/`,
    })),
    { heading: 'Sources', prefix: 'wiki/raw/' },
  ]
  const lines = [
    '# Wiki Index',
    '',
    '> Disposable catalog generated from Markdown pages. Rebuild it whenever pages change.',
    GENERATED_INDEX_MARKER,
  ]
  for (const section of sections) {
    lines.push('', `## ${section.heading}`, '')
    const entries = files
      .filter(file => file.path.startsWith(section.prefix) && file.path.endsWith('.md'))
      .sort((left, right) => left.path.localeCompare(right.path))
    for (const file of entries) {
      const parsed = parsePage(file.content)
      const title = titleFrom(file, parsed)
      const summary = summaryFromBody(parsed?.body ?? file.content)
      const alias = title.replaceAll(/[|[\]]/g, ' ').replaceAll(/\s+/g, ' ').trim()
      lines.push(`- [[${relativeWikiPath(file.path).replace(/\.md$/, '')}|${alias}]] — ${summary}`)
    }
  }
  return `${lines.join('\n').trimEnd()}\n`
}

export function workspaceIssue(
  severity: RavenWorkspaceIssue['severity'],
  code: string,
  detail: string,
  path?: string,
): RavenWorkspaceIssue {
  return { severity, code, detail, ...(path === undefined ? {} : { path }) }
}

export function workspaceHealth(files: readonly RavenWorkspaceFile[]): RavenWorkspaceHealth {
  const issues: RavenWorkspaceIssue[] = []
  const byPath = fileMap(files)
  for (const path of STRUCTURE_PATHS) {
    if (!byPath.has(path)) {
      issues.push(workspaceIssue('error', 'missing-structure', `Required llm-wiki structure is missing: ${path}`, path))
    }
  }
  for (const file of files) {
    const pageType = WORKSPACE_PAGE_TYPES.find(type => file.path.startsWith(`wiki/${PAGE_DIRECTORIES[type]}/`))
    const isKnowledge = pageType !== undefined
    const isRaw = file.path.startsWith('wiki/raw/')
    if (!isKnowledge && !isRaw) continue
    const parsed = parsePage(file.content)
    if (parsed === undefined) {
      issues.push(workspaceIssue('error', 'missing-frontmatter', 'Markdown page has no parseable YAML frontmatter', file.path))
      continue
    }
    if (isRaw) {
      const expected = parsed.fields.sha256
      if (expected === undefined) {
        issues.push(workspaceIssue('error', 'missing-raw-digest', 'Immutable raw page has no sha256 field', file.path))
      } else if (yamlString(expected) !== sha256Hex(parsed.body)) {
        issues.push(workspaceIssue('error', 'raw-digest-mismatch', 'Immutable raw page body no longer matches sha256', file.path))
      }
      if (parsed.fields.source_uri === undefined) {
        issues.push(workspaceIssue('warning', 'missing-source-provenance', 'Raw page has no source_uri provenance', file.path))
      }
      continue
    }
    if (parsed.fields.type !== pageType) {
      issues.push(workspaceIssue('error', 'page-type-mismatch', `Page type must be ${pageType ?? 'known'} for its directory`, file.path))
    }
    if (parsed.fields.title === undefined) {
      issues.push(workspaceIssue('warning', 'missing-title', 'Knowledge page has no title', file.path))
    }
    if (!['high', 'medium', 'low'].includes(parsed.fields.confidence ?? '')) {
      issues.push(workspaceIssue('warning', 'missing-confidence', 'Knowledge page has no valid confidence', file.path))
    }
    for (const source of pageList(parsed, 'sources')) {
      const target = source.startsWith('wiki/') ? source : `wiki/${source}`
      if (!byPath.has(target)) {
        issues.push(workspaceIssue('error', 'dangling-source', `Knowledge page references missing Source ${source}`, file.path))
      }
    }
    if (parsed.fields.contested === 'true' && pageList(parsed, 'contradictions').length === 0) {
      issues.push(workspaceIssue('warning', 'unexplained-contestation', 'Contested page names no contradictions', file.path))
    }
  }
  const currentIndex = byPath.get('wiki/index.md')
  if (currentIndex?.includes(GENERATED_INDEX_MARKER) === true && currentIndex !== renderIndex(files)) {
    issues.push(workspaceIssue('warning', 'stale-index', 'Generated index does not match current Markdown pages', 'wiki/index.md'))
  }
  return {
    status: issues.some(item => item.severity === 'error')
      ? 'unhealthy'
      : issues.length > 0
        ? 'degraded'
        : 'healthy',
    issues,
  }
}

export function structurePages(
  existing: readonly RavenWorkspaceFile[],
  additions: readonly RavenWorkspaceFile[],
  entry?: string,
): { readonly pages: RavenWorkspaceFile[]; readonly logEntry?: string } {
  const current = fileMap(existing)
  const virtual = [...existing, ...additions.filter(page => !current.has(page.path))]
  const pages: RavenWorkspaceFile[] = []
  if (!current.has('wiki/SCHEMA.md')) pages.push({ path: 'wiki/SCHEMA.md', content: SCHEMA_SEED })
  if (!current.has('wiki/index.md')) {
    pages.push(additions.find(pageValue => pageValue.path === 'wiki/index.md')
      ?? { path: 'wiki/index.md', content: renderIndex(virtual) })
  }
  if (!current.has('wiki/log.md')) {
    pages.push({ path: 'wiki/log.md', content: WIKI_LOG_SEED + (entry ?? '') })
    return { pages }
  }
  return { pages, ...(entry === undefined ? {} : { logEntry: entry }) }
}

export function updateFrontmatter(content: string, updates: Readonly<Record<string, string>>): string {
  const match = /^(---\r?\n)([\s\S]*?)(\r?\n---\r?\n?)([\s\S]*)$/.exec(content)
  if (match === null) throw new RavenTypeError('invalid-value', 'existing target page has no parseable frontmatter')
  const eol = (match[1] ?? '').includes('\r\n') ? '\r\n' : '\n'
  const lines = (match[2] ?? '').split(/\r?\n/)
  const fields = frontmatterFields(lines)
  const byKey = new Map<string, FrontmatterField[]>()
  for (const field of fields) byKey.set(field.key, [...byKey.get(field.key) ?? [], field])
  const replacements = new Map<number, { readonly end: number; readonly lines: readonly string[] }>()
  const additions: string[] = []

  for (const [key, value] of Object.entries(updates)) {
    const existing = byKey.get(key) ?? []
    if (existing.length > 1) {
      throw new RavenTypeError('invalid-value', `existing target page repeats managed frontmatter field ${key}`)
    }
    const field = existing[0]
    if (field === undefined) {
      additions.push(`${key}: ${value}`)
      continue
    }
    const preserved = field.continuation.filter(line => line.trim().length === 0 || /^\s*#/.test(line))
    const structural = field.continuation.filter(line => line.trim().length > 0 && !/^\s*#/.test(line))
    let rendered: string[]
    if (MANAGED_LIST_FIELDS.has(key)) {
      if (managedYamlList(field) === undefined) {
        throw new RavenTypeError('invalid-value', `existing target page ${key} must be a safe YAML sequence`)
      }
      const values = flowYamlList(value)
      if (values === undefined) throw new Error(`Raven emitted an invalid managed YAML sequence for ${key}`)
      rendered = field.value.length === 0 && values.length > 0
        ? [`${key}:`, ...values.map(item => `  - ${wikiYamlList([item]).slice(1, -1)}`)]
        : [`${key}: ${wikiYamlList(values)}`]
    } else {
      if (structural.length > 0) {
        throw new RavenTypeError('invalid-value', `existing target page ${key} uses a YAML shape Raven cannot safely update`)
      }
      rendered = [`${key}: ${value}`]
    }
    replacements.set(field.start, { end: field.end, lines: [...rendered, ...preserved] })
  }

  const updated: string[] = []
  for (let index = 0; index < lines.length;) {
    const replacement = replacements.get(index)
    if (replacement === undefined) {
      updated.push(lines[index] ?? '')
      index += 1
    } else {
      updated.push(...replacement.lines)
      index = replacement.end
    }
  }
  updated.push(...additions)
  return `${match[1] ?? `---${eol}`}${updated.join(eol)}${match[3] ?? `${eol}---${eol}`}${match[4] ?? ''}`
}

export function sameDocumentRevision(existing: string, proposed: string): boolean {
  const left = parsePage(existing)
  const right = parsePage(proposed)
  if (left === undefined || right === undefined) return false
  return left.fields.source_uri === right.fields.source_uri
    && left.fields.sha256 === right.fields.sha256
    && left.body === right.body
}

export function latestRawPages(files: readonly RavenWorkspaceFile[]): ReadonlyMap<string, RavenWorkspaceFile> {
  const latest = new Map<string, { readonly file: RavenWorkspaceFile; readonly date: string }>()
  for (const file of files) {
    if (!file.path.startsWith('wiki/raw/')) continue
    const parsed = parsePage(file.content)
    const uri = unquote(parsed?.fields.source_uri)
    if (uri === undefined) continue
    const date = unquote(parsed?.fields.ingested_at) ?? parsed?.fields.ingested ?? ''
    const current = latest.get(uri)
    if (current === undefined || date.localeCompare(current.date) > 0
      || (date === current.date && file.path.localeCompare(current.file.path) > 0)) {
      latest.set(uri, { file, date })
    }
  }
  return new Map([...latest].map(([uri, value]) => [uri, value.file]))
}

export function documentIdentity(document: RavenWorkspaceDocument): string {
  const representation = document.representation
  return JSON.stringify([
    document.resource,
    representation?.derivation ?? null,
    representation?.coverage ?? null,
    representation?.producedBy ?? null,
    representation?.markdown ?? null,
    document.asOf ?? null,
  ])
}

function resourceSlug(resource: RavenSourceResource, fallback: string): string {
  try {
    const segment = decodeURIComponent(new URL(resource.uri).pathname.split('/').filter(Boolean).at(-1) ?? '')
      .replace(/\.[^.]+$/, '')
    return wikiSlug(segment.length > 0 ? segment : fallback)
  } catch {
    return wikiSlug(fallback)
  }
}

export function renderDocumentPage(
  value: VerifiedDocument,
  latestByUri: ReadonlyMap<string, RavenWorkspaceFile>,
  at: string,
): RavenWorkspaceFile {
  const { document, check } = value
  const representation = document.representation
  if (representation?.markdown === undefined) throw new Error('verified document lost its Markdown representation')
  const identity = documentIdentity(document)
  const path = `wiki/raw/documents/${resourceSlug(document.resource, document.title)}-${sha256Hex(identity).slice(0, 16)}.md`
  const previous = latestByUri.get(document.resource.uri)
  const prior = previous?.path === path ? undefined : previous
  const frontmatter = [
    `title: ${wikiYamlString(document.title)}`,
    'type: source',
    `source_url: ${wikiYamlString(document.resource.uri)}`,
    `source_origin: ${document.resource.origin}`,
    `source_uri: ${wikiYamlString(document.resource.uri)}`,
    ...(document.resource.mediaType === undefined ? [] : [`source_media_type: ${wikiYamlString(document.resource.mediaType)}`]),
    ...(document.resource.sourceName === undefined ? [] : [`source_name: ${wikiYamlString(document.resource.sourceName)}`]),
    `representation: ${representation.derivation}`,
    `representation_coverage: ${representation.coverage}`,
    `representation_produced_by: ${wikiYamlString(representation.producedBy)}`,
    ...(representation.inspectionCallId === undefined
      ? []
      : [`inspection_call_id: ${wikiYamlString(representation.inspectionCallId)}`]),
    `inspection_sha256: ${sourceInspectionSha256(document.resource, representation).slice('sha256:'.length)}`,
    `ingested: ${at.slice(0, 10)}`,
    `ingested_at: ${wikiYamlString(at)}`,
    `sha256: ${sha256Hex(representation.markdown)}`,
    'capture: normalized-markdown',
    `verification: ${check.status}`,
    `verified_at: ${check.checkedAt}`,
    ...(document.asOf === undefined ? [] : [`as_of: ${wikiYamlString(document.asOf)}`]),
    ...(prior === undefined ? [] : [`supersedes: ${wikiYamlString(relativeWikiPath(prior.path))}`]),
  ]
  return { path, content: renderWikiPage(frontmatter, representation.markdown) }
}

function mergeConfidence(left: string | undefined, right: 'high' | 'medium' | 'low'): 'high' | 'medium' | 'low' {
  const ranks = { low: 0, medium: 1, high: 2 } as const
  if (left !== 'high' && left !== 'medium' && left !== 'low') return right
  return ranks[left] <= ranks[right] ? left : right
}

function contradictionIds(state: RavenTaskState): string[] {
  const pairs = new Set<string>()
  for (const claim of state.claims) {
    for (const other of claim.contradicts ?? []) {
      const pair = [claim.claimId, other].sort().join('<->')
      pairs.add(`${state.taskId}:${pair}`)
    }
  }
  return [...pairs].sort()
}

export function replaceRawCollision(
  pageValue: RavenWorkspaceFile,
  existing: ReadonlyMap<string, string>,
): RavenWorkspaceFile {
  const current = existing.get(pageValue.path)
  if (current === undefined || current === pageValue.content) return pageValue
  const replacement = pageValue.path.replace(/\.md$/, `-${sha256Hex(pageValue.content).slice(0, 12)}.md`)
  const replacementCurrent = existing.get(replacement)
  if (replacementCurrent !== undefined && replacementCurrent !== pageValue.content) {
    throw new RavenTypeError('invalid-value', `immutable raw page collision at ${pageValue.path} and ${replacement}`)
  }
  return { path: replacement, content: pageValue.content }
}

export function growWorkspacePage(
  pageType: RavenWorkspacePageType,
  title: string,
  tags: readonly string[],
  files: readonly RavenWorkspaceFile[],
  contribution: { readonly state: RavenTaskState; readonly renderedArtifact: string },
  at: string,
): { readonly pages: RavenWorkspaceFile[]; readonly operationId: string; readonly subject: string } {
  const directory = PAGE_DIRECTORIES[pageType]
  const targetPath = `wiki/${directory}/${wikiSlug(title)}.md`
  const byPath = fileMap(files)
  const existingTarget = byPath.get(targetPath)
  const parsedExisting = existingTarget === undefined ? undefined : parsePage(existingTarget)
  if (existingTarget !== undefined && parsedExisting === undefined) {
    throw new RavenTypeError('invalid-value', `existing target ${targetPath} has no parseable frontmatter`)
  }
  if (parsedExisting?.fields.type !== undefined && parsedExisting.fields.type !== pageType) {
    throw new RavenTypeError('evidence-conflict', `existing target ${targetPath} has type ${parsedExisting.fields.type}, not ${pageType}`)
  }
  const existingTitle = unquote(parsedExisting?.fields.title)
  if (existingTitle !== undefined && existingTitle !== title) {
    throw new RavenTypeError(
      'evidence-conflict',
      `existing target ${targetPath} already belongs to title ${JSON.stringify(existingTitle)}, not ${JSON.stringify(title)}`,
    )
  }
  const rawPages = renderWikiRawPages(contribution.state)
    .map(pageValue => replaceRawCollision(pageValue, byPath))
  const sourcePaths = rawPages.map(pageValue => relativeWikiPath(pageValue.path))
  const confidence = wikiConfidence(contribution.state)
  const contradictions = contradictionIds(contribution.state)
  const operationId = sha256Hex([
    'grow', targetPath, contribution.state.taskId,
    contribution.state.finalArtifactSha256 ?? sha256Hex(contribution.renderedArtifact),
  ].join('\0')).slice(0, 24)
  const marker = operationMarker(operationId)
  const existingBody = parsedExisting?.body ?? ''
  const existingTasks = pageList(parsedExisting, 'raven_tasks')
  if (existingBody.includes(marker) || existingTasks.includes(contribution.state.taskId)) {
    return {
      pages: rawPages.filter(pageValue => !byPath.has(pageValue.path)),
      operationId,
      subject: `${pageType} ${title}`,
    }
  }
  const allTags = [...new Set([...pageList(parsedExisting, 'tags'), ...(tags.length > 0 ? tags : [contribution.state.outcome])])]
  const allSources = [...new Set([...pageList(parsedExisting, 'sources'), ...sourcePaths])]
  const allTasks = [...new Set([...existingTasks, contribution.state.taskId])]
  const allContradictions = [...new Set([...pageList(parsedExisting, 'contradictions'), ...contradictions])]
  const contested = parsedExisting?.fields.contested === 'true' || contradictions.length > 0
  const update = [
    `## Raven update ${at.slice(0, 10)} — Raven Task ${contribution.state.taskId}`,
    '',
    contribution.renderedArtifact.trimEnd(),
    '',
    `- Confidence at this update: ${confidence}`,
    `- Task phase: ${contribution.state.phase}`,
    ...(contradictions.length === 0
      ? []
      : ['', '### Contradictions retained', '', ...contradictions.map(value => `- ${value}`)]),
    marker,
    '',
  ].join('\n')
  const created = parsedExisting?.fields.created ?? contribution.state.startedAt.slice(0, 10)
  const fields = {
    title: wikiYamlString(title),
    created,
    updated: at.slice(0, 10),
    type: pageType,
    tags: wikiYamlList(allTags),
    sources: wikiYamlList(allSources),
    confidence: mergeConfidence(parsedExisting?.fields.confidence, confidence),
    ...(contested ? { contested: 'true' } : {}),
    raven_tasks: wikiYamlList(allTasks),
    ...(allContradictions.length === 0 ? {} : { contradictions: wikiYamlList(allContradictions) }),
  }
  const targetContent = existingTarget === undefined
    ? renderWikiPage(Object.entries(fields).map(([key, value]) => `${key}: ${value}`), `# ${markdownText(title)}\n\n${update}`)
    : updateFrontmatter(existingTarget, fields).trimEnd() + `\n\n${update}`
  return {
    pages: [
      { path: targetPath, content: targetContent },
      ...rawPages.filter(pageValue => byPath.get(pageValue.path) !== pageValue.content),
    ],
    operationId,
    subject: `${pageType} ${title}`,
  }
}

export async function verifyWorkspaceDocuments(
  documents: readonly RavenWorkspaceDocument[],
  verifier: SourceVerifier,
  execution: RavenExecution,
  validateResults: (requests: readonly SourceCheckRequest[], value: unknown) => SourceCheckResult[],
): Promise<{ readonly verified: VerifiedDocument[]; readonly issues: RavenWorkspaceIssue[] }> {
  const issues: RavenWorkspaceIssue[] = []
  const requests: SourceCheckRequest[] = []
  const byId = new Map<string, RavenWorkspaceDocument>()
  for (const document of documents) {
    const markdown = document.representation?.markdown
    if (markdown === undefined || markdown.trim().length === 0) {
      issues.push(workspaceIssue(
        'error',
        'normalization-unavailable',
        `No normalized Markdown is available for ${document.resource.uri}; the Original Resource was not changed`,
      ))
      continue
    }
    const sourceId = `W${sha256Hex(documentIdentity(document)).slice(0, 31)}`
    byId.set(sourceId, document)
    requests.push({
      sourceId,
      url: document.resource.uri,
      resource: document.resource,
      representation: document.representation,
      locator: 'full normalized Markdown',
      excerpt: markdown.trim().slice(0, Math.min(1_000, RAVEN_LIMITS.sourceExcerptChars)),
    })
  }
  let checks: readonly SourceCheckResult[] = []
  if (requests.length > 0) {
    try {
      const raw: unknown = await settleWithAbort(
        verifier.verify(requests, execution.signal, execution),
        execution.signal,
      )
      execution.signal.throwIfAborted()
      checks = validateResults(requests, raw)
    } catch (error) {
      execution.signal.throwIfAborted()
      const detail = (error instanceof Error ? error.message : String(error))
        .replaceAll(/\s+/g, ' ')
        .slice(0, RAVEN_LIMITS.limitationDetailChars)
      issues.push(...requests.map(request => workspaceIssue(
        'error',
        'normalization-unverified',
        `Normalized Markdown for ${request.resource.uri} could not be verified: source verifier unavailable: ${detail}`,
      )))
      return { verified: [], issues }
    }
  }
  execution.signal.throwIfAborted()
  const checkedById = new Map(checks.map(check => [check.sourceId, check]))
  const verified: VerifiedDocument[] = []
  for (const request of requests) {
    const check = checkedById.get(request.sourceId)
    const document = byId.get(request.sourceId)
    if (document === undefined || check === undefined) {
      issues.push(workspaceIssue('error', 'verification-missing', `Source verifier returned no result for ${request.resource.uri}`))
      continue
    }
    if (check.status !== 'reachable') {
      issues.push(workspaceIssue(
        'error',
        'normalization-unverified',
        `Normalized Markdown for ${request.resource.uri} was not accepted: ${check.detail ?? check.status}`,
      ))
      continue
    }
    verified.push({ document, check })
  }
  return { verified, issues }
}
