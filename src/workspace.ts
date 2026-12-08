import {
  assertOnlyKeys,
  record,
} from './engine-input.js'
import {
  RAVEN_LIMITS,
  SOURCE_ORIGINS,
  type RavenExecution,
  type RavenSourceRepresentation,
  type RavenSourceResource,
  type RavenTaskState,
  RavenTypeError,
  type SourceCheckRequest,
  type SourceCheckResult,
  type SourceVerifier,
} from './domain.js'
import { canonicalSourceUrl } from './url.js'
import { sha256Hex } from './wiki-format.js'
import {
  documentIdentity,
  fileMap,
  growWorkspacePage,
  latestRawPages,
  logEntry,
  logHas,
  operationMarker,
  PAGE_DIRECTORIES,
  pageList,
  parsePage,
  renderDocumentPage,
  renderIndex,
  sameDocumentRevision,
  STRUCTURE_PATHS,
  structurePages,
  summaryFromBody,
  titleFrom,
  unquote,
  verifyWorkspaceDocuments,
  WORKSPACE_PAGE_TYPES,
  workspaceHealth,
  type RavenWorkspaceDocument,
  type RavenWorkspaceFile,
  type RavenWorkspaceHealth,
  type RavenWorkspaceIssue,
  type RavenWorkspacePageType,
} from './workspace-markdown.js'

export { WORKSPACE_PAGE_TYPES } from './workspace-markdown.js'
export type {
  RavenWorkspaceDocument,
  RavenWorkspaceFile,
  RavenWorkspaceHealth,
  RavenWorkspaceIssue,
  RavenWorkspacePageType,
} from './workspace-markdown.js'

export const WORKSPACE_ACTION_FIELDS = {
  initialize: ['action', 'files'],
  adopt: ['action', 'kind', 'files', 'documents'],
  ingest: ['action', 'files', 'documents'],
  grow: ['action', 'files', 'taskId', 'pageType', 'title', 'tags'],
  maintain: ['action', 'files', 'complete'],
  health: ['action', 'files', 'complete'],
  reuse: ['action', 'files', 'query', 'freshness', 'maxAgeDays', 'maxResults'],
} as const satisfies Readonly<Record<string, readonly string[]>>
export type RavenWorkspaceAction = keyof typeof WORKSPACE_ACTION_FIELDS

export const RAVEN_WORKSPACE_LIMITS = {
  files: 512,
  fileChars: 200_000,
  totalFileChars: 4_000_000,
  documents: 64,
  queryChars: 2_000,
  queryTerms: 32,
  maxResults: 20,
} as const

export interface RavenWorkspaceCandidate {
  readonly path: string
  readonly title: string
  readonly type: RavenWorkspacePageType
  readonly summary: string
  readonly confidence: 'high' | 'medium' | 'low' | 'unknown'
  readonly sources: readonly string[]
  readonly updated?: string
  readonly knowledgeStatus: 'stored'
  readonly freshness: 'current' | 'stale' | 'undated'
  readonly requiresFreshVerification: boolean
  readonly score: number
}

export interface RavenWorkspacePrecondition {
  readonly path: string
  readonly expected: 'absent' | `sha256:${string}`
}

export interface RavenWorkspaceResult {
  readonly status: 'ready' | 'needs-revision'
  readonly action: RavenWorkspaceAction
  readonly message: string
  /** Conditional write plan. Re-read each path and enforce its matching precondition before writing. */
  readonly pages: readonly RavenWorkspaceFile[]
  readonly preconditions: readonly RavenWorkspacePrecondition[]
  /** Append only when its embedded operation marker is absent from wiki/log.md. */
  readonly logEntry?: string
  readonly issues: readonly RavenWorkspaceIssue[]
  readonly health?: RavenWorkspaceHealth
  readonly candidates?: readonly RavenWorkspaceCandidate[]
}

export interface RavenWorkspaceTaskContribution {
  readonly state: RavenTaskState
  readonly renderedArtifact: string
}

export interface RavenWorkspaceEngineOptions {
  readonly now: () => string
  readonly sourceVerifier: SourceVerifier
}

export interface RavenWorkspaceEngine {
  dispatch(
    input: unknown,
    execution: RavenExecution,
    contribution?: RavenWorkspaceTaskContribution,
  ): Promise<RavenWorkspaceResult>
}

const SINGLE_CJK_TOKEN = /^(?:\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}|\p{Script=Bopomofo})$/u

function requiredText(value: unknown, label: string, max: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RavenTypeError('invalid-value', `${label} must be a non-empty string`)
  }
  if (value.length > max) throw new RavenTypeError('limit-exceeded', `${label} must be at most ${max} characters`)
  return value
}

function optionalText(value: unknown, label: string, max: number): string | undefined {
  return value === undefined ? undefined : requiredText(value, label, max)
}

function member<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    throw new RavenTypeError('invalid-value', `${label} must be one of: ${values.join(', ')}`)
  }
  return value as T
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new RavenTypeError('invalid-value', `${label} must be an array`)
  return value
}

function requireCompleteSnapshot(input: Record<string, unknown>, action: 'health' | 'maintain'): void {
  if (input.complete !== true) {
    throw new RavenTypeError('invalid-value', `${action} requires complete=true for the full Workspace Markdown snapshot`)
  }
}

function workspacePath(value: unknown, label = 'file.path'): string {
  const path = requiredText(value, label, 512)
  if (path.includes('\\') || path.includes('\0') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) {
    throw new RavenTypeError('invalid-value', `${label} must be a slash-separated path below wiki/`)
  }
  const segments = path.split('/')
  if (segments[0] !== 'wiki' || segments.some(segment => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new RavenTypeError('invalid-value', `${label} must stay below wiki/ without empty, dot, or parent segments`)
  }
  if (!path.endsWith('.md')) throw new RavenTypeError('invalid-value', `${label} must identify a Markdown file`)
  return path
}

function parseFiles(value: unknown): RavenWorkspaceFile[] {
  const rawFiles = value === undefined ? [] : array(value, 'files')
  if (rawFiles.length > RAVEN_WORKSPACE_LIMITS.files) {
    throw new RavenTypeError('limit-exceeded', `files may contain at most ${RAVEN_WORKSPACE_LIMITS.files} entries`)
  }
  const files: RavenWorkspaceFile[] = []
  const seen = new Set<string>()
  const seenCaseFolded = new Map<string, string>()
  let total = 0
  for (const [index, raw] of rawFiles.entries()) {
    const input = record(raw, `files[${index}]`)
    assertOnlyKeys(input, ['path', 'content'], `files[${index}]`)
    const path = workspacePath(input.path, `files[${index}].path`)
    if (seen.has(path)) throw new RavenTypeError('invalid-value', `files contains duplicate path ${path}`)
    seen.add(path)
    const folded = path.toLowerCase()
    const casePeer = seenCaseFolded.get(folded)
    if (casePeer !== undefined) {
      throw new RavenTypeError('invalid-value', `files contains case-insensitive path collision: ${casePeer} and ${path}`)
    }
    seenCaseFolded.set(folded, path)
    if (typeof input.content !== 'string') {
      throw new RavenTypeError('invalid-value', `files[${index}].content must be a string`)
    }
    if (input.content.length > RAVEN_WORKSPACE_LIMITS.fileChars) {
      throw new RavenTypeError(
        'limit-exceeded',
        `files[${index}].content must be at most ${RAVEN_WORKSPACE_LIMITS.fileChars} characters`,
      )
    }
    total += input.content.length
    if (total > RAVEN_WORKSPACE_LIMITS.totalFileChars) {
      throw new RavenTypeError(
        'limit-exceeded',
        `files content may total at most ${RAVEN_WORKSPACE_LIMITS.totalFileChars} characters`,
      )
    }
    files.push({ path, content: input.content })
  }
  return files
}

function canonicalResource(value: unknown, label: string): RavenSourceResource {
  const input = record(value, label)
  assertOnlyKeys(input, ['origin', 'uri', 'mediaType', 'sourceName'], label)
  const origin = member(input.origin, SOURCE_ORIGINS, `${label}.origin`)
  const uri = requiredText(input.uri, `${label}.uri`, RAVEN_LIMITS.sourcePolicyStringChars)
  let parsed: URL
  try {
    parsed = new URL(uri)
  } catch {
    throw new RavenTypeError('invalid-value', `${label}.uri must be absolute`)
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new RavenTypeError('invalid-value', `${label}.uri must not contain credentials`)
  }
  const schemes: Record<typeof origin, readonly string[]> = {
    web: ['http:', 'https:'],
    local: ['file:'],
    'llm-wiki': ['file:', 'llm-wiki:'],
    mcp: ['mcp:'],
  }
  if (!schemes[origin].includes(parsed.protocol)) {
    throw new RavenTypeError('invalid-value', `${label}.uri has a scheme incompatible with ${origin}`)
  }
  const canonicalUri = origin === 'web' ? canonicalSourceUrl(uri) : parsed.href
  const mediaType = optionalText(input.mediaType, `${label}.mediaType`, RAVEN_LIMITS.sourceMediaTypeChars)
  const sourceName = optionalText(input.sourceName, `${label}.sourceName`, RAVEN_LIMITS.sourceNameChars)
  if ((origin === 'llm-wiki' || origin === 'mcp') && sourceName === undefined) {
    throw new RavenTypeError('invalid-value', `${label}.sourceName is required for ${origin}`)
  }
  if ((origin === 'web' || origin === 'local') && sourceName !== undefined) {
    throw new RavenTypeError('invalid-value', `${label}.sourceName is not valid for ${origin}`)
  }
  return {
    origin,
    uri: canonicalUri,
    ...(mediaType === undefined ? {} : { mediaType }),
    ...(sourceName === undefined ? {} : { sourceName }),
  }
}

function parseRepresentation(value: unknown, resource: RavenSourceResource, label: string): RavenSourceRepresentation | null {
  if (value === null) return null
  const input = record(value, label)
  assertOnlyKeys(input, ['format', 'derivation', 'coverage', 'producedBy', 'inspectionCallId', 'markdown'], label)
  if (input.format !== 'markdown') throw new RavenTypeError('invalid-value', `${label}.format must be markdown`)
  const derivation = member(input.derivation, ['original', 'converted'] as const, `${label}.derivation`)
  const coverage = member(input.coverage, ['full', 'segment', 'unknown'] as const, `${label}.coverage`)
  const producedBy = requiredText(input.producedBy, `${label}.producedBy`, RAVEN_LIMITS.sourceProducedByChars)
  const inspectionCallId = optionalText(
    input.inspectionCallId,
    `${label}.inspectionCallId`,
    RAVEN_LIMITS.sourceInspectionCallIdChars,
  )
  if (typeof input.markdown !== 'string') {
    throw new RavenTypeError('invalid-value', `${label}.markdown must contain the exact normalized Markdown bytes`)
  }
  if (input.markdown.length > RAVEN_LIMITS.sourceMarkdownChars) {
    throw new RavenTypeError(
      'limit-exceeded',
      `${label}.markdown must be at most ${RAVEN_LIMITS.sourceMarkdownChars} characters`,
    )
  }
  if (resource.origin !== 'web' && inspectionCallId === undefined) {
    throw new RavenTypeError('invalid-value', `${label}.inspectionCallId is required for non-web material`)
  }
  const mediaType = resource.mediaType?.split(';', 1)[0]?.trim().toLowerCase()
  if (derivation === 'original' && mediaType !== 'text/markdown') {
    throw new RavenTypeError('invalid-value', `${label}.derivation=original requires resource.mediaType=text/markdown`)
  }
  return {
    format: 'markdown',
    derivation,
    coverage,
    producedBy,
    ...(inspectionCallId === undefined ? {} : { inspectionCallId }),
    markdown: input.markdown,
  }
}

function parseDocuments(value: unknown): RavenWorkspaceDocument[] {
  const rawDocuments = value === undefined ? [] : array(value, 'documents')
  if (rawDocuments.length > RAVEN_WORKSPACE_LIMITS.documents) {
    throw new RavenTypeError('limit-exceeded', `documents may contain at most ${RAVEN_WORKSPACE_LIMITS.documents} entries`)
  }
  const documents: RavenWorkspaceDocument[] = []
  const identities = new Set<string>()
  for (const [index, raw] of rawDocuments.entries()) {
    const label = `documents[${index}]`
    const input = record(raw, label)
    assertOnlyKeys(input, ['title', 'resource', 'representation', 'asOf'], label)
    const resource = canonicalResource(input.resource, `${label}.resource`)
    if (resource.origin === 'web') {
      throw new RavenTypeError(
        'invalid-value',
        `${label}.resource.origin=web is not accepted for direct Workspace adoption or ingest; use grow with a completed Raven Task`,
      )
    }
    if (identities.has(resource.uri)) {
      throw new RavenTypeError('invalid-value', `documents contains duplicate Original Resource ${resource.uri}`)
    }
    identities.add(resource.uri)
    documents.push({
      title: requiredText(input.title, `${label}.title`, RAVEN_LIMITS.sourceTitleChars),
      resource,
      representation: parseRepresentation(input.representation, resource, `${label}.representation`),
      ...(input.asOf === undefined
        ? {}
        : { asOf: requiredText(input.asOf, `${label}.asOf`, RAVEN_LIMITS.sourceAsOfChars) }),
    })
  }
  return documents
}

function validatedDocumentChecks(
  requests: readonly SourceCheckRequest[],
  value: unknown,
): SourceCheckResult[] {
  if (!Array.isArray(value)) throw new Error('source verifier protocol response must be an array')
  const expected = new Set(requests.map(request => request.sourceId))
  const seen = new Set<string>()
  const results: SourceCheckResult[] = []
  for (const raw of value) {
    const result = record(raw, 'source verifier result')
    assertOnlyKeys(result, ['sourceId', 'status', 'checkedAt', 'statusCode', 'resolvedUrl', 'detail'], 'source verifier result')
    const sourceId = requiredText(result.sourceId, 'source verifier result.sourceId', 128)
    if (!expected.has(sourceId)) throw new Error(`source verifier protocol returned unknown source ${sourceId}`)
    if (seen.has(sourceId)) throw new Error(`source verifier protocol returned duplicate source ${sourceId}`)
    seen.add(sourceId)
    const status = member(result.status, ['reachable', 'failed', 'unavailable'] as const, 'source verifier result.status')
    const checkedAt = requiredText(result.checkedAt, 'source verifier result.checkedAt', RAVEN_LIMITS.sourceAsOfChars)
    if (!Number.isFinite(Date.parse(checkedAt))) {
      throw new Error(`source verifier protocol returned invalid checkedAt for ${sourceId}`)
    }
    if (result.statusCode !== undefined || result.resolvedUrl !== undefined) {
      throw new Error(`source verifier protocol returned HTTP identity for non-web source ${sourceId}`)
    }
    const detail = optionalText(result.detail, 'source verifier result.detail', RAVEN_LIMITS.limitationDetailChars)
    if (status !== 'reachable' && detail === undefined) {
      throw new Error(`source verifier protocol omitted failure detail for ${sourceId}`)
    }
    results.push({ sourceId, status, checkedAt, ...(detail === undefined ? {} : { detail }) })
  }
  return results
}

function growPage(
  input: Record<string, unknown>,
  files: readonly RavenWorkspaceFile[],
  contribution: RavenWorkspaceTaskContribution | undefined,
  at: string,
): { readonly pages: RavenWorkspaceFile[]; readonly operationId: string; readonly subject: string } {
  if (contribution === undefined) {
    throw new RavenTypeError('invalid-value', 'grow requires a completed Raven Task contribution from the current Task book')
  }
  const taskId = requiredText(input.taskId, 'taskId', 128)
  if (taskId !== contribution.state.taskId) throw new RavenTypeError('invalid-value', 'taskId does not match the supplied Task')
  if (contribution.state.phase !== 'completed' && contribution.state.phase !== 'completed-with-limits') {
    throw new RavenTypeError('invalid-value', 'grow requires a completed Raven Task; Task and Workspace lifecycles remain separate')
  }
  const pageType = member(input.pageType, WORKSPACE_PAGE_TYPES, 'pageType')
  const title = requiredText(input.title, 'title', RAVEN_LIMITS.summaryChars)
  const rawTags = input.tags === undefined ? [] : array(input.tags, 'tags')
  const tags = rawTags.map((tag, index) => {
    const parsed = requiredText(tag, `tags[${index}]`, 64)
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(parsed)) {
      throw new RavenTypeError('invalid-value', `tags[${index}] must use lowercase letters, digits, or hyphens`)
    }
    return parsed
  })
  if (new Set(tags).size !== tags.length) throw new RavenTypeError('invalid-value', 'tags must not contain duplicates')
  return growWorkspacePage(pageType, title, tags, files, contribution, at)
}

function tokens(value: string): string[] {
  return [...new Set((value.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(token => [...token].length > 1 || SINGLE_CJK_TOKEN.test(token)))]
}

function occurrences(haystack: string, needle: string, limit = Number.POSITIVE_INFINITY): number {
  let count = 0
  let position = 0
  while (count < limit && (position = haystack.indexOf(needle, position)) !== -1) {
    count += 1
    position += needle.length
  }
  return count
}

function reuseCandidates(
  input: Record<string, unknown>,
  files: readonly RavenWorkspaceFile[],
  at: string,
): RavenWorkspaceCandidate[] {
  const query = requiredText(input.query, 'query', RAVEN_WORKSPACE_LIMITS.queryChars)
  const freshnessRequest = input.freshness === undefined
    ? 'durable'
    : member(input.freshness, ['durable', 'current'] as const, 'freshness')
  const maxAgeDays = input.maxAgeDays === undefined ? 30 : input.maxAgeDays
  if (!Number.isSafeInteger(maxAgeDays) || (maxAgeDays as number) < 0 || (maxAgeDays as number) > 36_500) {
    throw new RavenTypeError('invalid-value', 'maxAgeDays must be an integer from 0 to 36500')
  }
  const maxResults = input.maxResults === undefined ? 8 : input.maxResults
  if (!Number.isSafeInteger(maxResults) || (maxResults as number) < 1 || (maxResults as number) > RAVEN_WORKSPACE_LIMITS.maxResults) {
    throw new RavenTypeError('invalid-value', `maxResults must be an integer from 1 to ${RAVEN_WORKSPACE_LIMITS.maxResults}`)
  }
  const queryTokens = tokens(query).slice(0, RAVEN_WORKSPACE_LIMITS.queryTerms)
  const nowMs = Date.parse(at)
  return files.flatMap((file): RavenWorkspaceCandidate[] => {
    const directory = /^wiki\/([^/]+)\/.+\.md$/.exec(file.path)?.[1]
    const type = WORKSPACE_PAGE_TYPES.find(candidate => PAGE_DIRECTORIES[candidate] === directory)
    if (type === undefined) return []
    const parsed = parsePage(file.content)
    if (parsed === undefined) return []
    const title = titleFrom(file, parsed)
    const searchableTitle = title.toLowerCase()
    const searchableBody = parsed.body.toLowerCase()
    const searchableTags = pageList(parsed, 'tags').join(' ').toLowerCase()
    const score = queryTokens.reduce((sum, token) => sum
      + occurrences(searchableTitle, token) * 8
      + occurrences(searchableTags, token) * 3
      + occurrences(searchableBody, token, 5), 0)
    if (score === 0) return []
    const updated = unquote(parsed.fields.updated)
    const updatedMs = updated === undefined ? Number.NaN : Date.parse(updated)
    const ageDays = Number.isNaN(updatedMs) ? Number.POSITIVE_INFINITY : Math.max(0, (nowMs - updatedMs) / 86_400_000)
    const freshness: RavenWorkspaceCandidate['freshness'] = updated === undefined || Number.isNaN(updatedMs)
      ? 'undated'
      : ageDays > (maxAgeDays as number)
        ? 'stale'
        : 'current'
    const confidence = parsed.fields.confidence
    return [{
      path: file.path,
      title,
      type,
      summary: summaryFromBody(parsed.body),
      confidence: confidence === 'high' || confidence === 'medium' || confidence === 'low' ? confidence : 'unknown',
      sources: pageList(parsed, 'sources'),
      ...(updated === undefined ? {} : { updated }),
      knowledgeStatus: 'stored',
      freshness,
      requiresFreshVerification: freshnessRequest === 'current',
      score,
    }]
  }).sort((left, right) => right.score - left.score || left.path.localeCompare(right.path)).slice(0, maxResults as number)
}

interface OperationResultInput extends Pick<RavenWorkspaceResult, 'logEntry' | 'health' | 'candidates'> {
  readonly action: RavenWorkspaceAction
  readonly existing: readonly RavenWorkspaceFile[]
  readonly pages: readonly RavenWorkspaceFile[]
  readonly issues: readonly RavenWorkspaceIssue[]
  readonly message: string
}

function operationResult(input: OperationResultInput): RavenWorkspaceResult {
  const { action, existing, pages, issues, message, ...extra } = input
  const current = fileMap(existing)
  return {
    status: issues.some(item => item.severity === 'error') ? 'needs-revision' : 'ready',
    action,
    message,
    pages,
    preconditions: pages.map((pageValue) => {
      const content = current.get(pageValue.path)
      return {
        path: pageValue.path,
        expected: content === undefined ? 'absent' : `sha256:${sha256Hex(content)}`,
      }
    }),
    issues,
    ...extra,
  }
}

export function createRavenWorkspaceEngine(options: RavenWorkspaceEngineOptions): RavenWorkspaceEngine {
  return {
    async dispatch(
      rawInput: unknown,
      execution: RavenExecution,
      contribution?: RavenWorkspaceTaskContribution,
    ): Promise<RavenWorkspaceResult> {
      const input = record(rawInput, 'Raven Workspace input')
      const action = member(input.action, Object.keys(WORKSPACE_ACTION_FIELDS), 'action') as RavenWorkspaceAction
      assertOnlyKeys(input, WORKSPACE_ACTION_FIELDS[action] ?? [], `Raven Workspace ${action} action`)
      if (action === 'health' || action === 'maintain') requireCompleteSnapshot(input, action)
      const files = parseFiles(input.files)
      const at = options.now()

      if (action === 'health') {
        const report = workspaceHealth(files)
        return operationResult({
          action,
          existing: files,
          pages: [],
          issues: report.issues,
          message: `Workspace health is ${report.status}.`,
          health: report,
        })
      }

      if (action === 'reuse') {
        const candidates = reuseCandidates(input, files, at)
        return operationResult({
          action,
          existing: files,
          pages: [],
          issues: [],
          message: `Found ${candidates.length} stored knowledge candidate(s); current claims still require fresh verification when requested.`,
          candidates,
        })
      }

      if (action === 'initialize') {
        const current = fileMap(files)
        if (STRUCTURE_PATHS.every(path => current.has(path))) {
          return operationResult({
            action,
            existing: files,
            pages: [],
            issues: [],
            message: 'Workspace is already initialized; no files changed.',
          })
        }
        const id = sha256Hex('initialize\0llm-wiki').slice(0, 24)
        const marker = operationMarker(id)
        const entry = logHas(files, marker)
          ? undefined
          : logEntry(at, 'initialize', 'Raven-compatible llm-wiki', id, ['Markdown is authoritative; indexes are derived'])
        const structure = structurePages(files, [], entry)
        return operationResult({
          action,
          existing: files,
          pages: structure.pages,
          issues: [],
          message: structure.pages.length === 0 && structure.logEntry === undefined
            ? 'Workspace is already initialized; no files changed.'
            : 'Initialized Raven Workspace structure without creating a Raven-only repository format.',
          ...(structure.logEntry === undefined ? {} : { logEntry: structure.logEntry }),
        })
      }

      if (action === 'maintain') {
        const generated = renderIndex(files)
        const current = fileMap(files).get('wiki/index.md')
        const indexPages = current === generated ? [] : [{ path: 'wiki/index.md', content: generated }]
        const id = sha256Hex(`maintain\0${sha256Hex(generated)}`).slice(0, 24)
        const marker = operationMarker(id)
        const entry = indexPages.length === 0 || logHas(files, marker)
          ? undefined
          : logEntry(at, 'maintain', 'wiki structure', id, ['Regenerated index.md from Markdown source pages'])
        const structure = structurePages(files, indexPages, entry)
        const pages = [...structure.pages.filter(pageValue => pageValue.path !== 'wiki/index.md'), ...indexPages]
        return operationResult({
          action,
          existing: files,
          pages,
          issues: [],
          message: pages.length === 0 && structure.logEntry === undefined
            ? 'Workspace structure is current; no files changed.'
            : 'Regenerated disposable Workspace structure from Markdown source pages.',
          ...(structure.logEntry === undefined ? {} : { logEntry: structure.logEntry }),
        })
      }

      if (action === 'grow') {
        const grown = growPage(input, files, contribution, at)
        const marker = operationMarker(grown.operationId)
        const entry = logHas(files, marker)
          ? undefined
          : logEntry(at, 'grow', grown.subject, grown.operationId, [
              `Task: ${contribution?.state.taskId ?? 'unavailable'}`,
              `Pages emitted: ${grown.pages.length}`,
            ])
        const structure = structurePages(files, grown.pages, entry)
        return operationResult({
          action,
          existing: files,
          pages: [...structure.pages, ...grown.pages],
          issues: [],
          message: grown.pages.length === 0 && structure.logEntry === undefined
            ? 'This completed Task contribution is already present; no files changed.'
            : `Grew Workspace ${grown.subject} from completed Raven Task ${contribution?.state.taskId}.`,
          ...(structure.logEntry === undefined ? {} : { logEntry: structure.logEntry }),
        })
      }

      const kind = action === 'adopt' ? member(input.kind, ['wiki', 'folder'] as const, 'kind') : undefined
      if (action === 'adopt' && kind === 'wiki') {
        if (input.documents !== undefined) {
          throw new RavenTypeError(
            'invalid-value',
            'documents are accepted only for adopt kind=folder or action=ingest; adopt kind=wiki is byte-preserving',
          )
        }
        const structure = structurePages(files, [])
        return operationResult({
          action,
          existing: files,
          pages: structure.pages,
          issues: [],
          message: structure.pages.length === 0
            ? 'Existing llm-wiki adopted without changing any existing file.'
            : 'Existing llm-wiki adopted by creating only missing standard structure.',
        })
      }
      const documents = parseDocuments(input.documents)
      const verified = await verifyWorkspaceDocuments(documents, options.sourceVerifier, execution, validatedDocumentChecks)
      const latestByUri = verified.verified.length === 0 ? undefined : latestRawPages(files)
      const additions = latestByUri === undefined
        ? []
        : verified.verified.map(value => renderDocumentPage(value, latestByUri, at))
      const existing = fileMap(files)
      const changed = additions.filter((pageValue) => {
        const current = existing.get(pageValue.path)
        if (current === undefined) return true
        if (sameDocumentRevision(current, pageValue.content)) return false
        throw new RavenTypeError('evidence-conflict', `immutable raw page ${pageValue.path} already exists with different source bytes`)
      })
      const acceptedIdentity = verified.verified.map(value => documentIdentity(value.document)).sort()
      const issueIdentity = verified.issues
        .map(item => JSON.stringify([item.severity, item.code, item.detail, item.path ?? null]))
        .sort()
      const outcomeIdentity = JSON.stringify([acceptedIdentity, issueIdentity])
      const id = sha256Hex(`${action}\0${kind ?? ''}\0${outcomeIdentity}`).slice(0, 24)
      const marker = operationMarker(id)
      const actionLabel = action === 'adopt' ? `adopt-${kind}` : 'ingest'
      const entry = logHas(files, marker)
        ? undefined
        : logEntry(at, actionLabel, 'normalized documents', id, [
            `Documents accepted: ${verified.verified.length}`,
            `Documents needing revision: ${verified.issues.length}`,
            'Original Resources were not modified',
          ])
      const structure = structurePages(files, changed, entry)
      const pages = [...structure.pages, ...changed]
      return operationResult({
        action,
        existing: files,
        pages,
        issues: verified.issues,
        message: pages.length === 0 && structure.logEntry === undefined
          ? 'Workspace already contains this material; no files changed.'
          : `${action === 'adopt' ? 'Adopted' : 'Ingested'} ${verified.verified.length} normalized document(s) without modifying originals.`,
        ...(structure.logEntry === undefined ? {} : { logEntry: structure.logEntry }),
      })
    },
  }
}
