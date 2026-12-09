import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, relative, resolve } from 'node:path'

import { SHA256, type EvaluationReviewDimension } from './evaluation-schema.js'

export interface BaselineFile {
  path: string
  sha256: string
}

interface BaselineScenarioV2 {
  scenarioId: string
  pairId: string
  replicate: number
  rawRunRoot: string
  runManifest: BaselineFile
  report: BaselineFile
  reviews: BaselineFile
  unblinding: BaselineFile
  reviewPacket: BaselineFile
  reviewInstructions: BaselineFile
  lifecycleInstructions: BaselineFile
  assessorChecklist: BaselineFile
  examples: Array<BaselineFile & { arm: 'A' | 'B' }>
  eventLogs: Array<BaselineFile & { arm: 'A' | 'B' }>
  modelLogs: Array<BaselineFile & { arm: 'A' | 'B' }>
}

export interface BaselineManifestV2 {
  schemaVersion: 2
  baselineId: string
  status: 'production' | 'protocol'
  createdAt: string
  suiteSha256: string
  harnessCommit: string
  ravenCommit: string
  rawArchiveSha256: string
  rawArchiveUrl: string
  rawArchive: BaselineFile
  promotionDecision: BaselineFile
  scenarios: BaselineScenarioV2[]
}

export interface PromotionDecision {
  schemaVersion: 1
  decisionId: string
  baselineId: string
  decision: 'promote' | 'protocol'
  decidedAt: string
  approverIds: string[]
  suiteSha256: string
  rawArchiveSha256: string
  rawArchiveUrl: string
  files: BaselineFile[]
  disagreements: Array<{
    scenarioId: string
    pairId: string
    dimension: EvaluationReviewDimension
    reviewIds: string[]
    overallReviewIds?: string[]
    disposition: 'resolved' | 'retained'
    rationale: string
  }>
  rationale: string
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const COMMIT = /^[a-f0-9]{40}$/

export function digest(value: string | Buffer): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

export function exactRecord(
  value: unknown,
  keys: readonly string[],
  label: string,
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  const recordValue = value as Record<string, unknown>
  if (Object.keys(recordValue).some(key => !keys.includes(key))
    || keys.some(key => !optional.includes(key) && !(key in recordValue))) {
    throw new Error(`${label} has missing or unknown fields`)
  }
  return recordValue
}

export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as Record<string, unknown>
}

export function sha256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256.test(value)) throw new Error(`${label} is invalid`)
  return value
}

export function archivePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value === ''
    || [...value].some(character => character.charCodeAt(0) <= 31 || character.charCodeAt(0) === 127)
    || value.includes('\\') || value.startsWith('/')
    || value.split('/').some(segment => segment === '' || segment === '.' || segment === '..')) {
    throw new Error(`${label} is invalid`)
  }
  return value
}

function safeId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SAFE_ID.test(value)) throw new Error(`${label} is invalid`)
  return value
}

function timestamp(value: unknown, label: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) throw new Error(`${label} is invalid`)
  return value
}

function positiveInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(`${label} is invalid`)
  return value as number
}

function file(value: unknown, label: string): BaselineFile {
  const item = exactRecord(value, ['path', 'sha256'], label)
  if (typeof item.path !== 'string' || item.path === '') throw new Error(`${label}.path is invalid`)
  return { path: item.path, sha256: sha256(item.sha256, `${label}.sha256`) }
}

function aliasedFiles(value: unknown, label: string): Array<BaselineFile & { arm: 'A' | 'B' }> {
  if (!Array.isArray(value) || value.length !== 2) throw new Error(`${label} must contain exactly A and B`)
  const result = value.map((raw, index) => {
    const item = exactRecord(raw, ['arm', 'path', 'sha256'], `${label}[${index}]`)
    if (item.arm !== 'A' && item.arm !== 'B') throw new Error(`${label}[${index}].arm is invalid`)
    return { arm: item.arm as 'A' | 'B', ...file({ path: item.path, sha256: item.sha256 }, `${label}[${index}]`) }
  })
  if (new Set(result.map(item => item.arm)).size !== 2) throw new Error(`${label} must contain exactly A and B`)
  return result
}

function commonManifest(root: Record<string, unknown>): Omit<BaselineManifestV2, 'schemaVersion' | 'rawArchive' | 'promotionDecision' | 'scenarios'> {
  const status = root.status
  if (status !== 'production' && status !== 'protocol') throw new Error('baseline status is invalid')
  const rawArchiveUrl = root.rawArchiveUrl
  if (typeof rawArchiveUrl !== 'string' || !rawArchiveUrl.startsWith('https://')) throw new Error('baseline rawArchiveUrl is invalid')
  const harnessCommit = root.harnessCommit
  const ravenCommit = root.ravenCommit
  if (typeof harnessCommit !== 'string' || !COMMIT.test(harnessCommit)) throw new Error('baseline harnessCommit is invalid')
  if (typeof ravenCommit !== 'string' || !COMMIT.test(ravenCommit)) throw new Error('baseline ravenCommit is invalid')
  return {
    baselineId: safeId(root.baselineId, 'baselineId'),
    status,
    createdAt: timestamp(root.createdAt, 'baseline createdAt'),
    suiteSha256: sha256(root.suiteSha256, 'baseline suiteSha256'),
    harnessCommit,
    ravenCommit,
    rawArchiveSha256: sha256(root.rawArchiveSha256, 'baseline rawArchiveSha256'),
    rawArchiveUrl,
  }
}

export function decodeBaselineManifestV2(value: unknown): BaselineManifestV2 {
  const root = exactRecord(value, [
    'schemaVersion', 'baselineId', 'status', 'createdAt', 'suiteSha256', 'harnessCommit', 'ravenCommit',
    'rawArchiveSha256', 'rawArchiveUrl', 'rawArchive', 'promotionDecision', 'scenarios',
  ], 'baseline')
  if (root.schemaVersion !== 2) throw new Error('baseline schemaVersion is unsupported')
  if (!Array.isArray(root.scenarios)) throw new Error('baseline scenarios must be an array')
  const scenarios = root.scenarios.map((raw, index): BaselineScenarioV2 => {
    const entry = exactRecord(raw, [
      'scenarioId', 'pairId', 'replicate', 'rawRunRoot', 'runManifest', 'report', 'reviews', 'unblinding', 'reviewPacket',
      'reviewInstructions', 'lifecycleInstructions', 'assessorChecklist', 'examples', 'eventLogs', 'modelLogs',
    ], `baseline.scenarios[${index}]`)
    return {
      scenarioId: safeId(entry.scenarioId, 'baseline scenarioId'),
      pairId: safeId(entry.pairId, 'baseline pairId'),
      replicate: positiveInteger(entry.replicate, 'baseline replicate'),
      rawRunRoot: archivePath(entry.rawRunRoot, 'baseline rawRunRoot'),
      runManifest: file(entry.runManifest, 'runManifest'),
      report: file(entry.report, 'report'),
      reviews: file(entry.reviews, 'reviews'),
      unblinding: file(entry.unblinding, 'unblinding'),
      reviewPacket: file(entry.reviewPacket, 'reviewPacket'),
      reviewInstructions: file(entry.reviewInstructions, 'reviewInstructions'),
      lifecycleInstructions: file(entry.lifecycleInstructions, 'lifecycleInstructions'),
      assessorChecklist: file(entry.assessorChecklist, 'assessorChecklist'),
      examples: aliasedFiles(entry.examples, 'baseline examples'),
      eventLogs: aliasedFiles(entry.eventLogs, 'baseline eventLogs'),
      modelLogs: aliasedFiles(entry.modelLogs, 'baseline modelLogs'),
    }
  })
  return {
    schemaVersion: 2,
    ...commonManifest(root),
    rawArchive: file(root.rawArchive, 'rawArchive'),
    promotionDecision: file(root.promotionDecision, 'promotionDecision'),
    scenarios,
  }
}

export function decodePromotionDecision(value: unknown): PromotionDecision {
  const root = exactRecord(value, [
    'schemaVersion', 'decisionId', 'baselineId', 'decision', 'decidedAt', 'approverIds', 'suiteSha256',
    'rawArchiveSha256', 'rawArchiveUrl', 'files', 'disagreements', 'rationale',
  ], 'promotion decision')
  if (root.schemaVersion !== 1) throw new Error('promotion decision schemaVersion is unsupported')
  if (root.decision !== 'promote' && root.decision !== 'protocol') throw new Error('promotion decision is invalid')
  if (!Array.isArray(root.approverIds) || root.approverIds.length < 2) throw new Error('promotion decision requires two approvers')
  const approverIds = root.approverIds.map(item => safeId(item, 'promotion approver id'))
  if (new Set(approverIds).size !== approverIds.length) throw new Error('promotion approver IDs are not unique')
  if (!Array.isArray(root.files)) throw new Error('promotion decision files must be an array')
  if (!Array.isArray(root.disagreements)) throw new Error('promotion decision disagreements must be an array')
  const disagreements = root.disagreements.map((raw, index) => {
    const item = exactRecord(raw, [
      'scenarioId', 'pairId', 'dimension', 'reviewIds', 'overallReviewIds', 'disposition', 'rationale',
    ], `promotion disagreement ${index}`, ['overallReviewIds'])
    if (!Array.isArray(item.reviewIds) || item.reviewIds.length < 2) throw new Error('promotion disagreement reviewIds are invalid')
    if (item.overallReviewIds !== undefined
      && (!Array.isArray(item.overallReviewIds) || item.overallReviewIds.length === 0)) {
      throw new Error('promotion disagreement overallReviewIds are invalid')
    }
    if (item.disposition !== 'resolved' && item.disposition !== 'retained') throw new Error('promotion disagreement disposition is invalid')
    const overallReviewIds = item.overallReviewIds === undefined
      ? undefined
      : item.overallReviewIds.map(entry => safeId(entry, 'promotion disagreement overall reviewId'))
    if (overallReviewIds !== undefined && new Set(overallReviewIds).size !== overallReviewIds.length) {
      throw new Error('promotion disagreement overallReviewIds are not unique')
    }
    return {
      scenarioId: safeId(item.scenarioId, 'promotion disagreement scenarioId'),
      pairId: safeId(item.pairId, 'promotion disagreement pairId'),
      dimension: item.dimension as EvaluationReviewDimension,
      reviewIds: item.reviewIds.map(entry => safeId(entry, 'promotion disagreement reviewId')),
      ...(overallReviewIds === undefined ? {} : { overallReviewIds }),
      disposition: item.disposition as 'resolved' | 'retained',
      rationale: typeof item.rationale === 'string' ? item.rationale : '',
    }
  })
  const rawArchiveUrl = root.rawArchiveUrl
  if (typeof rawArchiveUrl !== 'string' || !rawArchiveUrl.startsWith('https://')) throw new Error('promotion rawArchiveUrl is invalid')
  return {
    schemaVersion: 1,
    decisionId: safeId(root.decisionId, 'promotion decisionId'),
    baselineId: safeId(root.baselineId, 'promotion baselineId'),
    decision: root.decision,
    decidedAt: timestamp(root.decidedAt, 'promotion decidedAt'),
    approverIds,
    suiteSha256: sha256(root.suiteSha256, 'promotion suiteSha256'),
    rawArchiveSha256: sha256(root.rawArchiveSha256, 'promotion rawArchiveSha256'),
    rawArchiveUrl,
    files: root.files.map((item, index) => file(item, `promotion file ${index}`)),
    disagreements,
    rationale: typeof root.rationale === 'string' ? root.rationale : '',
  }
}

export async function verifiedBaselineFile(root: string, value: BaselineFile, label: string): Promise<Buffer> {
  const full = resolve(root, value.path)
  const fromRoot = relative(root, full)
  if (fromRoot.startsWith('..') || isAbsolute(fromRoot)) throw new Error(`baseline path escapes its root: ${value.path}`)
  const segments = relative(root, full).split(/[\\/]/u).filter(Boolean)
  let cursor = root
  for (const [index, segment] of segments.entries()) {
    cursor = resolve(cursor, segment)
    const info = await lstat(cursor)
    if (info.isSymbolicLink()) throw new Error(`${label} path contains a symlink`)
    if (index < segments.length - 1 && !info.isDirectory()) throw new Error(`${label} path has a non-directory ancestor`)
    if (index === segments.length - 1 && !info.isFile()) throw new Error(`${label} is not a regular file`)
  }
  const [realRoot, realFile] = await Promise.all([realpath(root), realpath(full)])
  const realRelative = relative(realRoot, realFile)
  if (realRelative.startsWith('..') || isAbsolute(realRelative)) throw new Error(`${label} resolves outside its baseline root`)
  const bytes = await readFile(realFile)
  if (digest(bytes) !== value.sha256) throw new Error(`${label} digest mismatch`)
  return bytes
}

export function decodeRawEvaluationArchive(bytes: Buffer): Map<string, Buffer> {
  const root = exactRecord(JSON.parse(bytes.toString('utf8')), ['schemaVersion', 'files'], 'raw archive')
  if (root.schemaVersion !== 1 || !Array.isArray(root.files) || root.files.length === 0) {
    throw new Error('raw archive must contain canonical files')
  }
  const files = new Map<string, Buffer>()
  const suspiciousSecret = /\b(?:sk-[A-Za-z0-9_-]{12,}|rft_[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9_-]{12,}|github_pat_[A-Za-z0-9_-]{12,})\b|\bBearer\s+[A-Za-z0-9._~+/-]{12,}/u
  let previousPath = ''
  for (const [index, raw] of root.files.entries()) {
    const entry = exactRecord(raw, ['path', 'sha256', 'base64'], `raw archive file ${index}`)
    const path = archivePath(entry.path, `raw archive file ${index}.path`)
    if (files.has(path) || (previousPath !== '' && path.localeCompare(previousPath) <= 0)) {
      throw new Error(`raw archive paths are duplicate or not canonically sorted: ${path}`)
    }
    previousPath = path
    if (typeof entry.base64 !== 'string') throw new Error(`raw archive file ${path} has invalid base64`)
    const content = Buffer.from(entry.base64, 'base64')
    if (content.toString('base64') !== entry.base64 || digest(content) !== sha256(entry.sha256, `raw archive file ${path}.sha256`)) {
      throw new Error(`raw archive file ${path} digest or base64 mismatch`)
    }
    const text = content.toString('utf8')
    if (content.includes(0) || text.includes('\uFFFD') || suspiciousSecret.test(text)) {
      throw new Error(`raw archive file ${path} is binary or contains a credential-shaped secret`)
    }
    files.set(path, content)
  }
  return files
}

export async function writeRawEvaluationArchive(runRoots: readonly string[], outputPath: string): Promise<string> {
  if (runRoots.length === 0) throw new Error('raw archive requires at least one run root')
  const roots = runRoots.map(value => resolve(value))
  const rootNames = roots.map(value => basename(value))
  if (new Set(rootNames).size !== rootNames.length) throw new Error('raw archive run root names must be unique')
  for (const root of roots) {
    const info = await lstat(root)
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`raw archive rejects non-directory or symlink run root: ${root}`)
  }
  const files: Array<{ path: string; sha256: string; base64: string }> = []
  const visit = async (root: string, directory: string): Promise<void> => {
    for (const name of (await readdir(directory)).sort()) {
      const path = resolve(directory, name)
      const info = await lstat(path)
      if (info.isSymbolicLink()) throw new Error(`raw archive rejects symlink: ${path}`)
      if (info.isDirectory()) await visit(root, path)
      else if (info.isFile()) {
        const bytes = await readFile(path)
        const archiveName = `${basename(root)}/${relative(root, path).replaceAll('\\', '/')}`
        files.push({ path: archivePath(archiveName, 'raw archive path'), sha256: digest(bytes), base64: bytes.toString('base64') })
      } else throw new Error(`raw archive rejects special file: ${path}`)
    }
  }
  for (const root of roots) await visit(root, root)
  files.sort((left, right) => left.path.localeCompare(right.path))
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, files }) + '\n')
  decodeRawEvaluationArchive(bytes)
  await writeFile(resolve(outputPath), bytes)
  return digest(bytes)
}

export function rawArchiveFile(files: Map<string, Buffer>, path: string): Buffer {
  const value = files.get(path)
  if (value === undefined) throw new Error(`raw archive is missing ${path}`)
  return value
}

export function compareArchiveTreeTraversalOrder(left: string, right: string): number {
  const leftSegments = left.split('/')
  const rightSegments = right.split('/')
  for (let index = 0; index < Math.min(leftSegments.length, rightSegments.length); index += 1) {
    const leftSegment = leftSegments[index]!
    const rightSegment = rightSegments[index]!
    if (leftSegment < rightSegment) return -1
    if (leftSegment > rightSegment) return 1
  }
  return leftSegments.length - rightSegments.length
}

export function archiveTreeEntries(files: Map<string, Buffer>, prefix: string): Array<{ path: string; bytes: Buffer }> {
  const normalized = prefix.endsWith('/') ? prefix : `${prefix}/`
  return [...files.entries()].flatMap(([path, bytes]) => path.startsWith(normalized)
    ? [{ path: path.slice(normalized.length), bytes }]
    : []).sort((left, right) => compareArchiveTreeTraversalOrder(left.path, right.path))
}

export function archiveTreeDigest(files: Map<string, Buffer>, prefix: string): string {
  const entries = archiveTreeEntries(files, prefix)
  if (entries.length === 0) throw new Error(`raw archive tree is empty: ${prefix}`)
  return digest(entries.map(entry => `${entry.path}\0${digest(entry.bytes)}`).join('\n'))
}
