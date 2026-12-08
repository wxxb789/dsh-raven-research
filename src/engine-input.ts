import { createHash } from 'node:crypto'

import {
  RavenError,
  RavenTypeError,
  type RavenTaskState,
} from './domain.js'

export function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new RavenTypeError('invalid-value', `${label} must be an object`)
  }
  return value as Record<string, unknown>
}

export function assertOnlyKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key))
  if (unknown.length > 0) {
    throw new RavenTypeError(
      'unknown-field',
      `${label} contains unknown field(s): ${unknown.join(', ')}. `
      + `Accepted field(s): ${allowed.join(', ')}`,
    )
  }
}

export function requiredText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new RavenTypeError('invalid-value', `${label} must be a non-empty string`)
  }
  return value.trim()
}

export function boundedText(value: unknown, label: string, maximum: number): string {
  const text = requiredText(value, label)
  if (text.length > maximum) throw new RavenTypeError('limit-exceeded', `${label} must be at most ${maximum} characters`)
  return text
}

export function optionalBoundedText(value: unknown, label: string, maximum: number): string | undefined {
  if (value === undefined) return undefined
  return boundedText(value, label, maximum)
}

export function member<T extends string>(value: unknown, values: readonly T[], label: string): T {
  if (typeof value !== 'string' || !values.includes(value as T)) {
    throw new RavenTypeError(
      'invalid-enum',
      `${label} must be one of: ${values.join(', ')}. Received: ${typeof value === 'string' ? JSON.stringify(value) : typeof value}`,
    )
  }
  return value as T
}

export function optionalArray(value: unknown, label: string): unknown[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new RavenTypeError('invalid-value', `${label} must be an array`)
  return value
}

export function optionalNonnegativeInteger(value: unknown, label: string): number {
  if (value === undefined) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new RavenTypeError('invalid-value', `${label} must be a nonnegative safe integer`)
  }
  return value
}

export function requiredArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new RavenTypeError('invalid-value', `${label} must be an array`)
  return value
}

export function stableId(value: unknown, label: string): string {
  const id = requiredText(value, label)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(id)) {
    throw new RavenTypeError('invalid-value', `${label} must use 1-64 letters, digits, dot, underscore, or hyphen`)
  }
  return id
}

export function sha256(value: string): string {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

export function requireTask(previous: RavenTaskState | null, requestedTaskId: unknown): RavenTaskState {
  if (previous === null) throw new RavenError('task-not-found', 'No Raven Task exists in this session')
  const requested = requiredText(requestedTaskId, 'taskId')
  if (requested !== previous.taskId) {
    throw new RavenError('task-not-found', `Raven Task ${requested} was not found in this session`)
  }
  return previous
}

export function requireActiveTask(previous: RavenTaskState | null, requestedTaskId: unknown): RavenTaskState {
  const state = requireTask(previous, requestedTaskId)
  if (state.phase !== 'active') throw new RavenError('task-phase', `Raven Task ${state.taskId} is ${state.phase}`)
  return state
}

const COMPACT_ERROR_HEAD = 300
const COMPACT_ERROR_TAIL = 700

/** Retain both leading diagnosis and trailing repair guidance on long error messages. */
export function compactError(error: unknown): string {
  const message = (error instanceof Error ? error.message : String(error)).replaceAll(/\s+/g, ' ')
  if (message.length <= COMPACT_ERROR_HEAD + COMPACT_ERROR_TAIL) return message
  return `${message.slice(0, COMPACT_ERROR_HEAD)} […] ${message.slice(-COMPACT_ERROR_TAIL)}`
}
