import {
  INSIGHT_CONFIDENCE,
  INSIGHT_KINDS,
  INSIGHT_PATTERNS,
  RAVEN_LIMITS,
  SKELETON_SELECTION_ACTORS,
  STRUCTURE_MODES,
  SYNTHESIS_PURPOSES,
} from './domain.js'
import { ACTION_FIELDS } from './engine.js'
import { WORKSPACE_ACTION_FIELDS, WORKSPACE_PAGE_TYPES } from './workspace.js'

/** Render model guidance from the same per-action allow-list the runtime enforces. */
function summarizeActionFields(fieldsByAction: Readonly<Record<string, readonly string[]>>): string {
  return Object.entries(fieldsByAction)
    .map(([action, fields]) => `${action}(${fields.filter(field => field !== 'action').join(', ') || 'no other field'})`)
    .join('; ')
}

const WORKSPACE_ACTION_FIELD_SUMMARY = summarizeActionFields(WORKSPACE_ACTION_FIELDS)
export const ACTION_FIELD_SUMMARY = summarizeActionFields(ACTION_FIELDS)

const SOURCE_RESOURCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['origin', 'uri'],
  properties: {
    origin: { type: 'string', enum: ['web', 'local', 'llm-wiki', 'mcp'] },
    uri: { type: 'string', description: 'Absolute identity of the Original Resource.' },
    mediaType: { type: 'string', description: 'Original media type, bounded by Raven Source limits.' },
    sourceName: { type: 'string', description: 'Required named llm-wiki or MCP source; invalid for web/local.' },
  },
} as const

const SOURCE_REPRESENTATION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['format', 'derivation', 'coverage', 'producedBy'],
  properties: {
    format: { type: 'string', enum: ['markdown'] },
    derivation: { type: 'string', enum: ['original', 'converted'] },
    coverage: { type: 'string', enum: ['full', 'segment', 'unknown'], description: 'Whether Markdown covers the resource, an exact segment, or an unprovable tool projection.' },
    producedBy: { type: 'string', description: 'Harness file/MCP/web tool or converter that produced this Markdown.' },
    inspectionCallId: { type: 'string', description: 'Prior successful ordinary Harness tool call that produced non-web Markdown. Optional for action=checkpoint when Raven can resolve one exact matching direct or PTC inspection receipt from resource identity and Markdown bytes.' },
    markdown: { type: 'string', description: 'Exact canonical Markdown. Required for non-web material.' },
  },
} as const

const SOURCE_POLICY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    allowedWebHosts: { type: 'array', items: { type: 'string' } },
    blockedWebHosts: { type: 'array', items: { type: 'string' } },
    preferPrimary: { type: 'boolean' },
    localRoots: { type: 'array', items: { type: 'string' } },
    llmWikiRoots: { type: 'array', items: { type: 'string' } },
    includedMcpSources: { type: 'array', items: { type: 'string' } },
    excludedMcpSources: { type: 'array', items: { type: 'string' } },
  },
} as const

const SOURCE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['sourceId', 'title', 'locator', 'excerpt'],
  oneOf: [
    {
      required: ['url'],
      not: { anyOf: [{ required: ['resource'] }, { required: ['representation'] }] },
    },
    { required: ['resource', 'representation'] },
  ],
  properties: {
    sourceId: { type: 'string', description: 'Stable Source ID, 1-64 safe identifier characters.' },
    url: { type: 'string', description: 'Legacy web URL or compatibility alias for resource.uri. Required only for legacy web input.' },
    resource: SOURCE_RESOURCE_SCHEMA,
    representation: {
      oneOf: [{ type: 'null' }, SOURCE_REPRESENTATION_SCHEMA],
      description: 'Canonical Markdown kept distinct from the Original Resource. Use null only when inspection/conversion failed.',
    },
    title: { type: 'string', description: `Source title, at most ${RAVEN_LIMITS.sourceTitleChars} characters.` },
    locator: { type: 'string', description: `Evidence locator, at most ${RAVEN_LIMITS.sourceLocatorChars} characters.` },
    excerpt: { type: 'string', description: `Bounded verbatim excerpt, at most ${RAVEN_LIMITS.sourceExcerptChars} characters.` },
    role: { type: 'string', enum: ['primary', 'secondary', 'dataset', 'user-provided'] },
    sourceFamily: { type: 'string', description: `Source-family identity, at most ${RAVEN_LIMITS.sourceFamilyChars} characters.` },
    asOf: { type: 'string', description: `Evidence as-of label, at most ${RAVEN_LIMITS.sourceAsOfChars} characters.` },
  },
} as const

const CLAIM_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['claimId', 'text', 'kind', 'importance', 'disposition', 'sourceIds'],
  properties: {
    claimId: { type: 'string', description: 'Stable Claim ID, 1-64 safe identifier characters.' },
    text: { type: 'string', description: `Claim text, at most ${RAVEN_LIMITS.claimTextChars} characters.` },
    kind: { type: 'string', enum: ['external', 'analysis'] },
    importance: { type: 'string', enum: ['material', 'context'] },
    disposition: { type: 'string', enum: ['supported', 'qualified', 'deferred', 'rejected'] },
    sourceIds: {
      type: 'array',
      items: { type: 'string' },
      description: `Unique registered Source IDs; at most ${RAVEN_LIMITS.sources}. External Claims use Sources; analysis Claims keep this empty and use derivedFromClaimIds.`,
    },
    insightId: {
      type: 'string',
      description: 'Insight Candidate explicitly promoted as this analysis Claim. Invalid for external Claims.',
    },
    derivedFromClaimIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Exact premise Claim IDs retained from the promoted Insight Candidate. Analysis Claims only.',
    },
    assumptions: {
      type: 'array',
      items: { type: 'string' },
      description: `Exact assumptions retained from the promoted Insight Candidate; at most ${RAVEN_LIMITS.insightAssumptions}. Analysis Claims only.`,
    },
    contradicts: {
      type: 'array',
      items: { type: 'string' },
      description: 'Claim IDs this Claim genuinely conflicts with. Preserve disagreement instead of silently choosing a side; the rendered Claim trace marks both as contested.',
    },
  },
} as const

const INSIGHT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'insightId', 'text', 'kind', 'pattern', 'claimIds', 'assumptions', 'rationale',
    'wouldChangeMind', 'confidence',
  ],
  properties: {
    insightId: { type: 'string', description: 'Stable Insight Candidate ID, 1-64 safe identifier characters.' },
    text: { type: 'string', description: `Candidate interpretation, at most ${RAVEN_LIMITS.insightTextChars} characters.` },
    kind: {
      type: 'string',
      enum: [...INSIGHT_KINDS],
    },
    pattern: {
      type: 'string',
      enum: [...INSIGHT_PATTERNS],
    },
    claimIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Recorded premise Claim IDs inside this synthesis scope; an Insight Candidate must name at least one.',
    },
    assumptions: {
      type: 'array',
      items: { type: 'string' },
      description: `Assumptions the interpretation depends on; at most ${RAVEN_LIMITS.insightAssumptions}. An empty array is explicit.`,
    },
    rationale: {
      type: 'string',
      description: `Why the connection or explanation may matter, at most ${RAVEN_LIMITS.insightRationaleChars} characters.`,
    },
    wouldChangeMind: {
      type: 'string',
      description: `Evidence or observation that would reverse or materially weaken the candidate, at most ${RAVEN_LIMITS.insightWouldChangeMindChars} characters.`,
    },
    confidence: { type: 'string', enum: [...INSIGHT_CONFIDENCE] },
    competesWith: {
      type: 'array',
      items: { type: 'string' },
      description: 'Other plausible Insight Candidate IDs explaining the same evidence differently; not the same as contradiction.',
    },
  },
} as const

const SKELETON_COUNTERARGUMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['text', 'claimIds', 'insightIds'],
  properties: {
    text: { type: 'string', description: 'A serious challenge this section must answer.' },
    claimIds: { type: 'array', items: { type: 'string' }, description: 'Recorded Claim links supporting the challenge.' },
    insightIds: { type: 'array', items: { type: 'string' }, description: 'Recorded Insight Candidate links supporting the challenge.' },
  },
} as const

const SKELETON_SECTION_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'sectionId', 'title', 'purpose', 'claimIds', 'insightIds', 'evidenceNeeds', 'counterarguments',
  ],
  properties: {
    sectionId: { type: 'string', description: 'Stable section identifier inside this argument architecture.' },
    title: { type: 'string', description: 'Reader-facing section label; purpose carries the actual structural work.' },
    purpose: { type: 'string', description: 'What this section must establish, complicate, connect, or overturn in the argument.' },
    claimIds: { type: 'array', items: { type: 'string' }, description: 'Relevant recorded external or analysis Claim links.' },
    insightIds: { type: 'array', items: { type: 'string' }, description: 'Relevant durable Insight Candidate links.' },
    evidenceNeeds: { type: 'array', items: { type: 'string' }, description: 'Evidence gaps that constrain what this section may claim.' },
    counterarguments: { type: 'array', items: SKELETON_COUNTERARGUMENT_SCHEMA },
  },
} as const

const ARGUMENT_SKELETON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'frame', 'thesis', 'centralQuestion', 'reasoningFlow', 'sections',
    'unresolvedWeaknesses', 'readerTakeaway',
  ],
  properties: {
    frame: { type: 'string', description: 'Distinct intellectual lens defining what the piece is really explaining.' },
    thesis: { type: 'string', description: 'The architecture’s substantive claim, not a topic or heading list.' },
    centralQuestion: { type: 'string', description: 'Central tension or question the reasoning resolves.' },
    reasoningFlow: { type: 'array', items: { type: 'string' }, description: 'Ordered argumentative moves, not section names.' },
    sections: {
      type: 'array',
      items: SKELETON_SECTION_SCHEMA,
      description: `One to ${RAVEN_LIMITS.skeletonSections} purposeful sections; the complete Skeleton must retain at least one recorded Claim or Insight link.`,
    },
    unresolvedWeaknesses: { type: 'array', items: { type: 'string' }, description: 'Known weaknesses the later draft must not hide.' },
    readerTakeaway: { type: 'string', description: 'Intended conclusion or changed understanding for the reader.' },
  },
} as const

const SKELETON_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['candidateId', 'label', 'skeleton'],
  properties: {
    candidateId: { type: 'string', description: 'Stable Candidate ID within this Structure Studio round.' },
    label: { type: 'string', description: 'Compact human-facing name for this alternative.' },
    skeleton: ARGUMENT_SKELETON_SCHEMA,
  },
} as const

const SKELETON_BATTLE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'candidateId', 'explainsBetter', 'failsToExplain', 'conventionalWisdom', 'evidenceRequired',
    'assumptions', 'nonObviousInsights', 'mergeableElements',
  ],
  properties: {
    candidateId: { type: 'string' },
    explainsBetter: { type: 'array', items: { type: 'string' } },
    failsToExplain: { type: 'array', items: { type: 'string' } },
    conventionalWisdom: { type: 'array', items: { type: 'string' } },
    evidenceRequired: { type: 'array', items: { type: 'string' } },
    assumptions: { type: 'array', items: { type: 'string' } },
    nonObviousInsights: { type: 'array', items: { type: 'string' } },
    mergeableElements: { type: 'array', items: { type: 'string' } },
  },
} as const

const SKELETON_RECOMMENDATION_SCHEMA = {
  oneOf: [{
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'candidateIds', 'rationale'],
    properties: {
      kind: { type: 'string', const: 'candidate' },
      candidateIds: {
        type: 'array',
        items: { type: 'string' },
        description: 'Exactly one Candidate ID; the runtime enforces the Harness schema subset’s missing item-count bound.',
      },
      rationale: { type: 'string' },
    },
  }, {
    type: 'object',
    additionalProperties: false,
    required: ['kind', 'candidateIds', 'rationale'],
    properties: {
      kind: { type: 'string', const: 'hybrid' },
      candidateIds: {
        type: 'array',
        items: { type: 'string' },
        description: `One to ${RAVEN_LIMITS.skeletonCandidates} source Candidate IDs; the runtime enforces the item-count bound.`,
      },
      rationale: { type: 'string' },
    },
  }],
} as const

const FAILURE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['kind', 'detail'],
  properties: {
    kind: { type: 'string', enum: ['source', 'tool', 'coverage'] },
    detail: { type: 'string', description: `Failure detail, at most ${RAVEN_LIMITS.limitationDetailChars} characters.` },
    sourceId: { type: 'string' },
  },
} as const

const WORKSPACE_FILE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['path', 'content'],
  properties: {
    path: { type: 'string', description: 'Slash-separated Markdown path below wiki/.' },
    content: { type: 'string', description: 'Exact current Markdown bytes inspected with ordinary Harness file tools.' },
  },
} as const

const WORKSPACE_RESOURCE_SCHEMA = {
  ...SOURCE_RESOURCE_SCHEMA,
  properties: {
    ...SOURCE_RESOURCE_SCHEMA.properties,
    origin: { type: 'string', enum: ['local', 'llm-wiki', 'mcp'] },
  },
} as const

const WORKSPACE_REPRESENTATION_SCHEMA = {
  ...SOURCE_REPRESENTATION_SCHEMA,
  required: ['format', 'derivation', 'coverage', 'producedBy', 'markdown'],
  properties: {
    ...SOURCE_REPRESENTATION_SCHEMA.properties,
    inspectionCallId: {
      type: 'string',
      description: 'Prior successful ordinary Harness tool call that produced these Markdown bytes. Omit when Raven can resolve an exact matching direct or PTC receipt from resource identity, coverage, and Markdown.',
    },
  },
} as const

const WORKSPACE_DOCUMENT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'resource', 'representation'],
  properties: {
    title: { type: 'string', description: 'Human-readable title for this adopted or ingested document.' },
    resource: WORKSPACE_RESOURCE_SCHEMA,
    representation: {
      oneOf: [{ type: 'null' }, WORKSPACE_REPRESENTATION_SCHEMA],
      description: 'Exact Source-layer Markdown normalization, or null when normalization failed.',
    },
    asOf: { type: 'string', description: 'Optional evidence currency label retained on the immutable raw page.' },
  },
} as const

const WORKSPACE_TOOL_PARAMETERS_TEMPLATE = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: Object.keys(WORKSPACE_ACTION_FIELDS),
      description: `Workspace action. Each action accepts only its own fields — ${WORKSPACE_ACTION_FIELD_SUMMARY}.`,
    },
    files: {
      type: 'array',
      items: WORKSPACE_FILE_SCHEMA,
      description: 'Current Workspace Markdown snapshots for action=initialize, action=adopt, action=ingest, action=grow, action=maintain, action=health, or action=reuse. Supply files read with ordinary Harness tools; empty is valid for a new Workspace.',
    },
    kind: {
      type: 'string',
      enum: ['wiki', 'folder'],
      description: 'Whether action=adopt is adopting an existing llm-wiki or a regular document folder.',
    },
    documents: {
      type: 'array',
      items: WORKSPACE_DOCUMENT_SCHEMA,
      description: 'Non-web Source-layer normalized documents for action=adopt with kind=folder or action=ingest. Add web material through a completed Raven Task with action=grow; never invent another conversion pipeline.',
    },
    taskId: {
      type: 'string',
      description: 'Completed Raven Task to contribute with action=grow. The Task is read without changing its lifecycle or revision.',
    },
    pageType: {
      type: 'string',
      enum: WORKSPACE_PAGE_TYPES,
      description: 'Knowledge page type for action=grow.',
    },
    title: { type: 'string', description: 'Knowledge page title for action=grow.' },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'llm-wiki tags for action=grow; lowercase letters, digits, and hyphens.',
    },
    query: { type: 'string', description: 'Lexical knowledge query for action=reuse.' },
    freshness: {
      type: 'string',
      enum: ['durable', 'current'],
      description: 'Whether action=reuse is for durable background knowledge or a claim requiring current verification.',
    },
    maxAgeDays: { type: 'number', description: 'Age after which action=reuse labels stored knowledge stale.' },
    maxResults: { type: 'number', description: 'Maximum lexical candidates returned by action=reuse.' },
    complete: {
      type: 'boolean',
      description: 'Completeness attestation for action=health or action=maintain. May be true only after the agent inspected the complete Workspace Markdown snapshot with ordinary Harness tools.',
    },
  },
} as const

export function createWorkspaceToolParameters() {
  return structuredClone(WORKSPACE_TOOL_PARAMETERS_TEMPLATE)
}

const RAVEN_TOOL_PARAMETERS_TEMPLATE = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: Object.keys(ACTION_FIELDS),
      description: `Requested Task action. Use only the fields listed for that action: ${summarizeActionFields(ACTION_FIELDS)}. Any other field fails the call.`,
    },
    taskId: { type: 'string', description: 'Existing Raven Task ID. Required by every action except start.' },
    insightOffset: {
      type: 'integer',
      minimum: 0,
      description: `Zero-based offset into unpromoted Insight Candidate IDs, returning at most ${RAVEN_LIMITS.insightInspectionIds} IDs. Only with action=status; omit for the first page.`,
    },
    title: { type: 'string', description: `Wiki page title for export, at most ${RAVEN_LIMITS.summaryChars} characters; defaults to the Task request. Only with action=export.` },
    tags: {
      type: 'array',
      items: { type: 'string' },
      description: 'Wiki tags for export; lowercase letters, digits, and hyphens, and each must exist in the wiki tag taxonomy. Only with action=export.',
    },
    init: { type: 'boolean', description: 'Export also seeds wiki/SCHEMA.md, wiki/index.md, and wiki/log.md for a new repository. Only with action=export.' },
    outcome: {
      type: 'string',
      enum: ['research', 'general-writing', 'academic-writing', 'learning'],
      description: 'Kind of useful result this Task owes the user. Only with action=start.',
    },
    request: { type: 'string', description: `Task request, at most ${RAVEN_LIMITS.requestChars} characters. Only with action=start.` },
    structureMode: {
      type: 'string',
      enum: [...STRUCTURE_MODES],
      description: 'Pre-writing policy with action=start or action=steer: collaborative pauses once for meaningful structural preference, autonomous lets Raven select, and skip keeps research-only, summary, learning, small writing, or explicitly skipped work lightweight.',
    },
    queries: {
      type: 'array',
      items: { type: 'string' },
      description: `Complementary search queries for one discovery batch, at most ${RAVEN_LIMITS.searchQueries} by default and ${RAVEN_LIMITS.searchQueryChars} characters each. Only with action=discover. Send several angles in ONE call — they share a deadline, are deduplicated against each other, and a failing query never cancels the rest. Results are Leads, never Sources: open a Lead and record a verbatim excerpt before it can support a Claim.`,
    },
    scope: {
      type: 'string',
      description: `Artifact or section being assessed, at most ${RAVEN_LIMITS.synthesisScopeChars} characters. Only with action=synthesize.`,
    },
    purpose: {
      type: 'string',
      enum: [...SYNTHESIS_PURPOSES],
      description: 'Intellectual goal for this pass. Only with action=synthesize. Explicit summary and explanation do not accrue summary debt.',
    },
    claimIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Recorded Claims represented in the assessed scope. Only with action=synthesize.',
    },
    insightIds: {
      type: 'array',
      items: { type: 'string' },
      description: `Explicit durable Insight Candidate IDs to recall, 1-${RAVEN_LIMITS.insightInspectionIds} per call. Only with action=inspect; there is no implicit inspect-all operation.`,
    },
    insights: {
      type: 'array',
      items: INSIGHT_SCHEMA,
      description: `Insight Candidate contributions; Task state retains at most ${RAVEN_LIMITS.insightCandidates}. Only with action=synthesize. Empty is valid and exposes summary debt for a synthesis pass that found no interpretation.`,
    },
    candidates: {
      type: 'array',
      items: SKELETON_CANDIDATE_SCHEMA,
      description: `Two to ${RAVEN_LIMITS.skeletonCandidates} materially different argument architectures. Only with action=structure; different labels or reordered headings are insufficient.`,
    },
    battle: {
      type: 'array',
      items: SKELETON_BATTLE_SCHEMA,
      description: 'One complete private comparative critique per Candidate. Only with action=structure; present a compact projection rather than this internal tournament to the user.',
    },
    recommendation: {
      ...SKELETON_RECOMMENDATION_SCHEMA,
      description: 'Raven’s strongest candidate or hybrid recommendation after the battle. Only with action=structure.',
    },
    chosenBy: {
      type: 'string',
      enum: [...SKELETON_SELECTION_ACTORS],
      description: 'Who resolved the collaboration: user for collaborative mode, raven for autonomous mode. Only with action=select-structure.',
    },
    candidateIds: {
      type: 'array',
      items: { type: 'string' },
      description: 'Latest-round Candidates selected, combined, or modified. Only with action=select-structure.',
    },
    hybrid: {
      ...ARGUMENT_SKELETON_SCHEMA,
      description: 'Resolved hybrid or modified architecture. Only with action=select-structure; omit to adopt exactly one Candidate.',
    },
    rationale: {
      type: 'string',
      description: 'Why this architecture was selected or combined. Only with action=select-structure.',
    },
    sectionId: {
      type: 'string',
      description: 'Exact sectionId from the current selected Skeleton. Required with action=draft on Structure Studio Tasks and rejected on the lightweight skip path; Raven drafts one selected section at a time.',
    },
    instruction: {
      type: 'string',
      description: `Narrow emphasis within the selected section contract, at most ${RAVEN_LIMITS.draftInstructionChars} characters. Only with action=draft. On the skip path, name one bounded section, paragraph, or abstract; never outsource the whole Artifact.`,
    },
    routes: {
      type: 'array',
      items: { type: 'string' },
      description: `Which configured "provider/model" routes may generate independent candidates and later critique/synthesize them, at most ${RAVEN_LIMITS.draftRoutes}. Only with action=draft; omit to use every authorized route. Two successful routes enable multi-model refinement. An unconfigured route is refused and the configured set is named.`,
    },
    grounding: {
      type: 'string',
      enum: ['required', 'optional', 'none'],
      description: 'Evidence policy for this Task. Only with action=start; defaults from the outcome.',
    },
    sourcePolicy: {
      ...SOURCE_POLICY_SCHEMA,
      description: 'Task-level Source Policy patch. With action=start it sets sites, local folders, llm-wikis, MCP sources, and primary preference; with action=steer it updates the same Task.',
    },
    stage: {
      type: 'string',
      enum: ['discover', 'read', 'analyze', 'draft', 'verify', 'refine'],
      description: 'Stage this Checkpoint reports. Only with action=checkpoint.',
    },
    summary: { type: 'string', description: `Checkpoint summary, at most ${RAVEN_LIMITS.summaryChars} characters. Only with action=checkpoint; completion carries no summary of its own.` },
    artifact: { type: 'string', description: `Artifact bytes, at most ${RAVEN_LIMITS.artifactChars} characters. With action=checkpoint or action=complete; completion must carry the exact latest Checkpoint bytes.` },
    correction: { type: 'string', description: `Steering correction, at most ${RAVEN_LIMITS.correctionChars} characters. Only with action=steer.` },
    reason: { type: 'string', description: `Optional note for the stop call, at most ${RAVEN_LIMITS.limitationDetailChars} characters. It is validated but not retained in Task state. Only with action=stop.` },
    sources: {
      type: 'array',
      items: SOURCE_SCHEMA,
      description: `Source contributions; Task state retains at most ${RAVEN_LIMITS.sources}. Only with action=checkpoint.`,
    },
    claims: {
      type: 'array',
      items: CLAIM_SCHEMA,
      description: `Claim contributions; Task state retains at most ${RAVEN_LIMITS.claims}. Only with action=checkpoint.`,
    },
    failures: {
      type: 'array',
      items: FAILURE_SCHEMA,
      description: `Failure contributions; Task state retains at most ${RAVEN_LIMITS.limitations} Limitations. Only with action=checkpoint.`,
    },
  },
} as const

export function createRavenToolParameters() {
  return structuredClone(RAVEN_TOOL_PARAMETERS_TEMPLATE)
}
