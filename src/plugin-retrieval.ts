import type { Context } from '@deepseek-ai/cordis'
import { BlockAssembler, createUserMessage, type LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { WebFetchResult, WebRuntime, WebSearchResult } from '@deepseek-ai/dsh-web'

import { settleWithAbort } from './abort.js'
import type { RavenConfig } from './config.js'
import {
  RAVEN_LIMITS,
  type DraftGenerator,
  type DraftRequest,
  type DraftResult,
  type LeadSearchFailure,
  type LeadSearchRequest,
  type LeadSearchResult,
  type RavenExecution,
  type RavenLead,
  type SourceCheckRequest,
  type SourceCheckResult,
  type SourceSearcher,
  type SourceVerifier,
} from './domain.js'
import { createDraftGenerator } from './drafting.js'
import { assertPublicDestination, SourceNetworkPolicyError } from './network-policy.js'
import {
  asRecord,
  classifyMarkdownRepresentation,
  excerptMismatchDetail,
  normalizedEvidence,
} from './plugin-inspection.js'
import { canonicalSourceUrl, redactedLeadUrl, sameSourceIdentity } from './url.js'

export function compactError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.replaceAll(/\s+/g, ' ').slice(0, 300)
}

export function webHalf<K extends 'fetch' | 'search'>(ctx: Context, method: K): Pick<WebRuntime, K> | undefined {
  const service: unknown = ctx.get('web')
  const candidate = asRecord(service)
  return typeof candidate?.[method] === 'function' ? service as Pick<WebRuntime, K> : undefined
}

export const WEB_FETCH_ABSENT_DETAIL = 'DeepSeek Harness web capability is not composed'

export type WebCapabilityState =
  | 'usable'
  | 'no-provider'
  | 'ambiguous'
  | 'configured-missing'
  | 'configured-unavailable'
  | 'absent'
  | 'unknown'

export function webCapabilityState(ctx: Context, half: 'fetch' | 'search'): WebCapabilityState {
  const service = webHalf(ctx, half)
  if (service === undefined) return 'absent'
  try {
    const runtime = asRecord(service)
    const registry = runtime?.[half === 'fetch' ? 'fetchProviders' : 'searchProviders']
    if (!(registry instanceof Map)) return 'unknown'
    const available = (provider: unknown): boolean => {
      const probe = asRecord(provider)?.available
      return typeof probe !== 'function' || (probe as () => unknown).call(provider) !== false
    }
    const configured = runtime?.[half === 'fetch' ? 'fetchProviderId' : 'searchProviderId']
    if (configured !== undefined) {
      if (typeof configured !== 'string') return 'unknown'
      const provider = registry.get(configured)
      if (provider === undefined) return 'configured-missing'
      return available(provider) ? 'usable' : 'configured-unavailable'
    }
    let usable = 0
    for (const provider of registry.values()) {
      if (!available(provider)) continue
      usable += 1
      if (usable > 1) return 'ambiguous'
    }
    return usable === 1 ? 'usable' : 'no-provider'
  } catch {
    return 'unknown'
  }
}

export function webCapabilityAdvice(state: WebCapabilityState, half: 'fetch' | 'search'): string | undefined {
  const capability = half === 'fetch' ? 'web fetch' : 'web search'
  if (state === 'absent') {
    return 'the DeepSeek Harness ' + capability + ' capability is not composed at all: add the'
      + ' @deepseek-ai/dsh-web service to this profile and register a ' + half + ' provider'
  }
  if (state === 'no-provider') {
    return 'the DeepSeek Harness ' + capability + ' seam is composed but no usable provider is'
      + ' registered: compose a ' + half + ' provider plugin and give it the credentials it needs'
      + ' (a provider whose API key is missing reports itself unavailable)'
  }
  if (state === 'ambiguous') {
    return 'the DeepSeek Harness ' + capability + ' seam has multiple usable providers and no selected one:'
      + ' set the web service\'s ' + half + 'Provider field to exactly one registered provider id'
  }
  if (state === 'configured-missing') {
    return 'the DeepSeek Harness ' + capability + ' seam selects a provider id that is not registered:'
      + ' correct the web service\'s ' + half + 'Provider field or compose that provider plugin'
  }
  if (state === 'configured-unavailable') {
    return 'the DeepSeek Harness ' + capability + ' seam selects a provider that reports unavailable:'
      + ' fix its credentials or configuration, or select another registered provider'
  }
  return undefined
}

function leadKey(url: string): string {
  try {
    return canonicalSourceUrl(url)
  } catch {
    return url
  }
}

function boundedField(value: unknown, maximum: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length === 0 ? undefined : text.slice(0, maximum)
}

interface MutableLead {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
  readonly publishedAt?: string
  readonly queries: string[]
}

type QueryOutcome =
  | { readonly query: string; readonly result: WebSearchResult }
  | { readonly query: string; readonly detail: string }

function mergeLeads(outcomes: readonly QueryOutcome[], cap: number): {
  readonly leads: readonly RavenLead[]
  readonly dropped: boolean
} {
  const byKey = new Map<string, MutableLead>()
  const order: string[] = []
  let dropped = false
  for (let rank = 0; ; rank += 1) {
    let seen = false
    for (const outcome of outcomes) {
      if (!('result' in outcome)) continue
      const source = outcome.result.sources[rank]
      if (source === undefined) continue
      seen = true
      const safeUrl = redactedLeadUrl(source.url)
      if (safeUrl === undefined) continue
      const key = leadKey(safeUrl)
      const existing = byKey.get(key)
      if (existing !== undefined) {
        if (!existing.queries.includes(outcome.query)) existing.queries.push(outcome.query)
        continue
      }
      if (order.length >= cap) {
        dropped = true
        continue
      }
      const title = boundedField(source.title, RAVEN_LIMITS.leadTitleChars)
      const snippet = boundedField(source.snippet, RAVEN_LIMITS.leadSnippetChars)
      const publishedAt = boundedField(source.publishedAt, RAVEN_LIMITS.sourceAsOfChars)
      byKey.set(key, {
        url: safeUrl.slice(0, 2048),
        ...(title === undefined ? {} : { title }),
        ...(snippet === undefined ? {} : { snippet }),
        ...(publishedAt === undefined ? {} : { publishedAt }),
        queries: [outcome.query],
      })
      order.push(key)
    }
    if (!seen) break
  }
  const leads = order
    .map(key => byKey.get(key))
    .filter((lead): lead is MutableLead => lead !== undefined)
    .map(lead => ({ ...lead, queries: [...lead.queries] }))
  return { leads, dropped }
}

const SEARCH_CONCURRENCY = 4

async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = Array.from<R>({ length: items.length })
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      const item = items[index] as T
      results[index] = await run(item)
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker))
  return results
}

export function sourceSearcher(ctx: Context, settings: () => RavenConfig): SourceSearcher {
  return {
    async search(request: LeadSearchRequest, signal: AbortSignal): Promise<LeadSearchResult> {
      const config = settings()
      const unavailable = (detail: string): LeadSearchResult => ({
        leads: [],
        failures: [],
        truncated: false,
        notes: [],
        unavailable: detail,
      })
      if ((config.sourceDiscovery ?? 'seam') === 'disabled') {
        return unavailable(
          'Lead discovery is disabled for this deployment'
          + ' (raven-research.sourceDiscovery=disabled)',
        )
      }
      const capability = webCapabilityState(ctx, 'search')
      if (capability !== 'usable' && capability !== 'unknown') {
        return unavailable(webCapabilityAdvice(capability, 'search') ?? 'DeepSeek Harness web search capability is not composed')
      }
      const web = webHalf(ctx, 'search')
      if (web === undefined) return unavailable('DeepSeek Harness web search capability is not composed')
      const timeoutMs = config.searchTimeoutMs ?? 0
      signal.throwIfAborted()
      const outcomes = await mapBounded(request.queries, SEARCH_CONCURRENCY, async (query): Promise<QueryOutcome> => {
        const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
        const attempt = deadline === undefined ? signal : AbortSignal.any([signal, deadline])
        try {
          const result = await settleWithAbort(
            web.search({ query, maxResults: request.maxResults }, attempt),
            attempt,
          )
          return { query, result }
        } catch (error) {
          signal.throwIfAborted()
          return {
            query,
            detail: deadline?.aborted === true
              ? `the query exceeded the configured ${timeoutMs}ms deadline`
              : compactError(error),
          }
        }
      })
      signal.throwIfAborted()
      const cap = Math.min(request.queries.length * request.maxResults, RAVEN_LIMITS.leads)
      const { leads, dropped } = mergeLeads(outcomes, cap)
      const failures: LeadSearchFailure[] = []
      const notes: { query: string; content: string }[] = []
      let truncated = dropped
      for (const outcome of outcomes) {
        if (!('result' in outcome)) {
          failures.push({ query: outcome.query, detail: outcome.detail })
          continue
        }
        if (outcome.result.truncated) truncated = true
        const content = boundedField(outcome.result.content, RAVEN_LIMITS.leadNoteChars)
        if (content !== undefined) notes.push({ query: outcome.query, content })
      }
      return { leads, failures, truncated, notes }
    },
  }
}

export function draftGenerator(
  ctx: Context,
  settings: () => RavenConfig,
  pluginName: string,
): DraftGenerator {
  return {
    async generate(request: DraftRequest, signal: AbortSignal): Promise<DraftResult> {
      const service: unknown = ctx.get('llm')
      const candidate = asRecord(service)
      if (typeof candidate?.stream !== 'function') {
        return {
          path: 'main-agent',
          variants: [],
          unavailable: 'DeepSeek Harness model capability is not composed',
        }
      }
      const llm = service as LlmRuntime
      const timeoutMs = settings().draftTimeoutMs ?? 0
      const generated = createDraftGenerator(async (call, callerSignal) => {
        const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
        const attempt = deadline === undefined ? callerSignal : AbortSignal.any([callerSignal, deadline])
        try {
          const operation = (async (): Promise<{ readonly text: string; readonly detail?: string }> => {
            const assembler = new BlockAssembler()
            for await (const chunk of llm.stream({
              provider: call.route.provider,
              model: call.route.model,
              system: call.system,
              maxTokens: call.maxTokens,
              signal: attempt,
              messages: [createUserMessage({
                content: [{ type: 'text', text: call.prompt }],
                source: { kind: 'plugin', plugin: pluginName },
              })],
            })) {
              attempt.throwIfAborted()
              assembler.push(chunk)
            }
            const finish = assembler.finish
            if (finish.kind === 'error' || finish.kind === 'aborted') {
              callerSignal.throwIfAborted()
              throw new Error(compactError(finish.failure.message))
            }
            const text = assembler.blocks()
              .filter(block => block.type === 'text')
              .map(block => (block as { readonly text: string }).text)
              .join('')
              .trim()
            if (text.length === 0) throw new Error('the route returned no prose')
            return {
              text,
              ...(finish.kind === 'max-tokens' ? { detail: 'truncated at the configured token bound' } : {}),
            }
          })()
          return await settleWithAbort(operation, attempt)
        } catch (error) {
          callerSignal.throwIfAborted()
          if (deadline?.aborted === true) {
            throw new Error(`the route exceeded the configured ${timeoutMs}ms deadline`)
          }
          throw error
        }
      })
      return generated.generate(request, signal)
    },
  }
}

const BLOCK_LEVEL_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'br', 'caption', 'dd', 'details', 'dialog',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3',
  'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
  'summary', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
])

function fetchedVisibleText(result: WebFetchResult): string {
  if (result.body.kind === 'text') return result.body.content
  return result.body.content
    .replaceAll(/<!--[\s\S]*?-->/g, ' ')
    .replaceAll(/<(script|style|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replaceAll(
      /<\/?([a-z][a-z0-9-]*)\b[^>]*>/gi,
      (_tag, tagName: string) => BLOCK_LEVEL_TAGS.has(tagName.toLowerCase()) ? ' ' : '',
    )
    .replaceAll(/<[^>]*>/g, ' ')
}

const VERIFICATION_PASS_BUDGET_MS = 180_000
const HOST_THROTTLE_MS = 250
const SOURCE_RETRY_BACKOFF_MS = 500

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const aborted = (): void => {
      clearTimeout(timer)
      reject(signal.reason as Error)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', aborted)
      resolve()
    }, ms)
    signal.addEventListener('abort', aborted, { once: true })
  })
}

interface HttpStatusOutcome {
  readonly status: 'failed' | 'unavailable'
  readonly detail: string
  readonly retryable: boolean
}

function httpStatusOutcome(statusCode: number): HttpStatusOutcome | undefined {
  if (statusCode >= 200 && statusCode < 400) return undefined
  if (statusCode === 404 || statusCode === 410) {
    return {
      status: 'failed',
      detail: 'HTTP ' + statusCode + ': the cited document is not served at this URL'
        + (statusCode === 410 ? ' and the origin reports it permanently removed' : '')
        + '. This is an evidence defect rather than a retrieval problem: locate the record at its'
        + ' current address and register a new Source, or defer the Claim',
      retryable: false,
    }
  }
  if (statusCode === 401 || statusCode === 403 || statusCode === 407) {
    return {
      status: 'unavailable',
      detail: 'HTTP ' + statusCode + ': the document exists but Raven is not authorized to retrieve it'
        + ' (login, subscription, or proxy authentication). Nothing here disputes the excerpt, and'
        + ' retrying will not clear it: cite an openly retrievable version of the same record, or keep'
        + ' the Claim deferred with a coverage Limitation naming the access barrier',
      retryable: false,
    }
  }
  if (statusCode === 408 || statusCode === 425 || statusCode === 429) {
    return {
      status: 'unavailable',
      detail: 'HTTP ' + statusCode + ': the origin declined this attempt as a timing or rate condition'
        + (statusCode === 429 ? ' (rate limited)' : '')
        + ', not as a statement about the document. Retrying later is sensible;'
        + ' do not weaken the excerpt',
      retryable: true,
    }
  }
  if (statusCode >= 500) {
    return {
      status: 'unavailable',
      detail: 'HTTP ' + statusCode + ': the origin failed to serve the document, which says nothing'
        + ' about the excerpt. Retrying later is sensible; do not weaken the excerpt',
      retryable: true,
    }
  }
  return {
    status: 'unavailable',
    detail: 'HTTP ' + statusCode + ': the retrieval did not produce the document, and the status is not'
      + ' a statement that the citation is wrong. Confirm the URL, then retry or defer the Claim',
    retryable: false,
  }
}

function retryableFetchError(error: unknown): boolean {
  if (error instanceof SourceNetworkPolicyError) return false
  const text = (error instanceof Error ? error.message : String(error)).toLowerCase()
  return /econnreset|etimedout|econnrefused|epipe|enetunreach|eai_again|socket hang up|network|temporarily|timed out/.test(text)
}

const PROSE_FLOOR_CHARS = 24

function unreadableBodyDetail(
  fetched: WebFetchResult,
  extracted: string,
  locator: string,
): string | undefined {
  const raw = fetched.body.content
  if (raw.trimStart().startsWith('%PDF-')) {
    return 'the retrieved body is a PDF, which Raven cannot text-extract, so the excerpt at ' + locator
      + ' could be neither confirmed nor disproved. Cite an HTML or plain-text rendering of the same'
      + ' record, or keep the Claim deferred with a coverage Limitation naming the format;'
      + ' do NOT weaken the excerpt to fit a body Raven never read'
  }
  if (extracted.length >= PROSE_FLOOR_CHARS) return undefined
  const scriptOnly = fetched.body.kind === 'html' && /<script\b/i.test(raw)
  return 'the retrieved body could not be text-extracted: it yielded ' + extracted.length
    + ' usable character(s)'
    + (scriptOnly ? ', being a script-only shell whose text is rendered client-side' : '')
    + ', so the excerpt at ' + locator + ' could be neither confirmed nor disproved.'
    + ' Cite a server-rendered or plain-text version of the same record, retrieve it with a tool that'
    + " runs the page's scripts, or keep the Claim deferred with a coverage Limitation naming the"
    + ' extraction failure; do NOT weaken the excerpt to fit a body Raven never read'
}

function classifyFetched(
  source: SourceCheckRequest,
  fetched: WebFetchResult,
  checkedAt: string,
  retried: boolean,
): SourceCheckResult {
  const statusOutcome = httpStatusOutcome(fetched.statusCode)
  const identityMatched = sameSourceIdentity(source.url, fetched.url)
  const extracted = statusOutcome === undefined && identityMatched
    ? normalizedEvidence(fetchedVisibleText(fetched))
    : ''
  const excerpt = normalizedEvidence(source.excerpt)
  const excerptMatched = extracted.length > 0 && extracted.includes(excerpt)
  const retryNote = retried ? ' (unchanged after one retry)' : ''
  const outcome = ((): { status: 'reachable' | 'failed' | 'unavailable'; detail?: string } => {
    if (excerptMatched) {
      return fetched.truncated === true
        ? {
            status: 'reachable',
            detail: 'confirmed inside a retrieval the provider truncated: the excerpt occurs in the'
              + ' returned bytes, but the document past the cut was never seen, so this confirms the'
              + ' quotation and not its surrounding context' + retryNote,
          }
        : { status: 'reachable' }
    }
    if (!identityMatched) {
      return {
        status: 'failed',
        detail: 'source resolved to a different host: ' + new URL(fetched.url).hostname,
      }
    }
    if (statusOutcome !== undefined) {
      return { status: statusOutcome.status, detail: statusOutcome.detail + retryNote }
    }
    if (fetched.truncated === true) {
      return {
        status: 'unavailable',
        detail: 'the retrieved body was truncated before the excerpt at ' + source.locator
          + ' could be confirmed; narrow the retrieval or cite a passage inside the retrieved range,'
          + ' and do not weaken the excerpt to fit the visible prefix',
      }
    }
    const unreadable = unreadableBodyDetail(fetched, extracted, source.locator)
    if (unreadable !== undefined) return { status: 'unavailable', detail: unreadable }
    return { status: 'failed', detail: excerptMismatchDetail(extracted, excerpt, source.locator) }
  })()
  return {
    sourceId: source.sourceId,
    status: outcome.status,
    checkedAt,
    statusCode: fetched.statusCode,
    resolvedUrl: fetched.url,
    ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
  }
}

async function fetchSource(
  web: Pick<WebRuntime, 'fetch'>,
  url: string,
  signal: AbortSignal,
  policy: RavenConfig['sourceNetworkPolicy'],
): Promise<WebFetchResult> {
  if ((policy ?? 'unrestricted') === 'public-only') {
    await assertPublicDestination(url, { signal })
  }
  const fetched = await settleWithAbort(web.fetch({ url }, signal), signal)
  if ((policy ?? 'unrestricted') === 'public-only' && fetched.url !== url) {
    await assertPublicDestination(fetched.url, { signal })
  }
  return fetched
}

export function sourceVerifier(
  ctx: Context,
  now: () => string,
  settings: () => RavenConfig,
): SourceVerifier {
  return {
    async verify(
      sources: readonly SourceCheckRequest[],
      signal: AbortSignal,
      execution?: RavenExecution,
    ): Promise<readonly SourceCheckResult[]> {
      const config = settings()
      const markdownResults = sources
        .filter(source => source.resource.origin !== 'web')
        .map(source => classifyMarkdownRepresentation(source, now(), execution?.inspectionEvents ?? []))
      const webSources = sources.filter(source => source.resource.origin === 'web')
      const unverifiable = (detail: string): readonly SourceCheckResult[] => {
        const checkedAt = now()
        return webSources.map(source => ({
          sourceId: source.sourceId,
          status: 'unavailable' as const,
          checkedAt,
          detail,
        }))
      }
      if ((config.sourceVerification ?? 'remote') === 'structural-only') {
        return [...markdownResults, ...unverifiable(
          'remote Source verification is disabled for this deployment'
          + ' (raven-research.sourceVerification=structural-only)',
        )]
      }
      if (webSources.length === 0) return markdownResults
      const web = webHalf(ctx, 'fetch')
      if (web === undefined) return [...markdownResults, ...unverifiable(WEB_FETCH_ABSENT_DETAIL)]
      const timeoutMs = config.sourceCheckTimeoutMs ?? 0
      const passDeadline = Date.now() + VERIFICATION_PASS_BUDGET_MS
      const lastHostCheck = new Map<string, number>()
      const results: SourceCheckResult[] = []
      for (const source of webSources) {
        signal.throwIfAborted()
        const checkedAt = now()
        if (Date.now() >= passDeadline) {
          results.push({
            sourceId: source.sourceId,
            status: 'unavailable',
            checkedAt,
            detail: 'the ' + VERIFICATION_PASS_BUDGET_MS + 'ms verification pass budget was exhausted'
              + ' before this Source was checked; re-run the Checkpoint, or record fewer Sources per'
              + ' Checkpoint so one pass can reach all of them',
          })
          continue
        }
        const deadline = timeoutMs > 0 ? AbortSignal.timeout(timeoutMs) : undefined
        const attempt = deadline === undefined ? signal : AbortSignal.any([signal, deadline])
        try {
          const host = new URL(source.url).hostname.toLowerCase()
          const last = lastHostCheck.get(host)
          const wait = last === undefined ? 0 : HOST_THROTTLE_MS - (Date.now() - last)
          if (wait > 0) await sleep(Math.min(wait, HOST_THROTTLE_MS), attempt)
          lastHostCheck.set(host, Date.now())

          let fetched = await fetchSource(web, source.url, attempt, config.sourceNetworkPolicy)
          let retried = false
          if (httpStatusOutcome(fetched.statusCode)?.retryable === true
            && Date.now() + SOURCE_RETRY_BACKOFF_MS < passDeadline) {
            await sleep(SOURCE_RETRY_BACKOFF_MS, attempt)
            fetched = await fetchSource(web, source.url, attempt, config.sourceNetworkPolicy)
            retried = true
          }
          results.push(classifyFetched(source, fetched, checkedAt, retried))
        } catch (error) {
          signal.throwIfAborted()
          if (deadline?.aborted === true) {
            results.push({
              sourceId: source.sourceId,
              status: 'unavailable',
              checkedAt,
              detail: 'the Source check exceeded the configured ' + timeoutMs + 'ms deadline',
            })
            continue
          }
          const recovered = retryableFetchError(error)
            && Date.now() + SOURCE_RETRY_BACKOFF_MS < passDeadline
            ? await sleep(SOURCE_RETRY_BACKOFF_MS, attempt)
              .then(async () => fetchSource(web, source.url, attempt, config.sourceNetworkPolicy))
              .then(fetched => classifyFetched(source, fetched, checkedAt, true))
              .catch(() => undefined)
            : undefined
          signal.throwIfAborted()
          if (recovered !== undefined) {
            results.push(recovered)
            continue
          }
          results.push({
            sourceId: source.sourceId,
            status: 'unavailable',
            checkedAt,
            detail: 'the retrieval did not complete, which is a transport condition rather than a'
              + ' statement about the excerpt: ' + compactError(error),
          })
        }
      }
      return [...markdownResults, ...results]
    },
  }
}
