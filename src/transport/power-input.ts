import { requireCondition } from '../domain.js'
import { fields } from './input.js'

/**
 * Tolerant field normalization for the power workflow. The core handlers use
 * canonical names; the aliases here keep the register usable under the various
 * verb/noun spellings used by site scripts and acceptance scenarios.
 */

type Data = Record<string, unknown>

function data(raw: unknown): Data {
  return fields(raw, 'power command')
}

function first(object: Data, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (object[key] !== undefined && object[key] !== null) return object[key]
  }
  return undefined
}

function text(object: Data, keys: readonly string[], field: string, required = true): string | undefined {
  const value = first(object, keys)
  if (value === undefined) {
    requireCondition(!required, 'INVALID_BODY', field + ' is required')
    return undefined
  }
  requireCondition(typeof value === 'string', 'INVALID_BODY', field + ' must be a string')
  return value
}

function id(object: Data, keys: readonly string[], field: string): string {
  const value = first(object, keys)
  requireCondition(typeof value === 'string' && value.trim().length > 0, 'INVALID_BODY', field + ' must be a string')
  return value as string
}

function int(object: Data, keys: readonly string[], field: string, required = true): number | null {
  const value = first(object, keys)
  if (value === undefined) {
    requireCondition(!required, 'INVALID_BODY', field + ' must be an integer')
    return null
  }
  requireCondition(typeof value === 'number' && Number.isSafeInteger(value), 'INVALID_BODY', field + ' must be an integer')
  return value
}

function bool(object: Data, keys: readonly string[], fallback: boolean): boolean {
  const value = first(object, keys)
  if (value === undefined) return fallback
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['true', 'yes', 'ok', 'success', 'succeeded', 'lowered', 'pass', 'passed'].includes(normalized)) return true
    if (['false', 'no', 'fail', 'failed', 'failure', 'error'].includes(normalized)) return false
  }
  return fallback
}

function optionalText(object: Data, keys: readonly string[]): string | null {
  const value = first(object, keys)
  if (value === undefined) return null
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

export interface ProposeCommand {
  reliefId: string
  eventId: string
  targetWatts: number
  reason: string
  circuit: string
  restrictEntry: boolean
  holdId: string | null
}

export function parsePropose(raw: unknown): ProposeCommand {
  const o = data(raw)
  return {
    reliefId: id(o, ['reliefId', 'id', 'planId', 'caseId', 'relief'], 'reliefId'),
    eventId: id(o, ['eventId', 'event', 'sourceEventId', 'fromEventId'], 'eventId'),
    targetWatts: int(o, ['targetWatts', 'target', 'lowWatts', 'lowGearWatts', 'gearWatts', 'reducedWatts', 'plannedWatts', 'lowGear'], 'targetWatts') as number,
    reason: text(o, ['reason', 'description', 'anomaly', 'cause', 'detail'], 'reason') as string,
    circuit: optionalText(o, ['circuit', 'circuitId', 'line', 'busCircuit']) ?? 'main',
    restrictEntry: bool(o, ['restrictEntry', 'restrict', 'entryHold', 'holdEntry', 'limitEntry'], true),
    holdId: optionalText(o, ['holdId', 'entryHoldId']),
  }
}

export interface GearCommand {
  reliefId: string
  ok: boolean
  watts: number | null
  level: string | null
  note: string | null
}

export function parseGear(raw: unknown): GearCommand {
  const o = data(raw)
  const status = first(o, ['status', 'result', 'state', 'outcome'])
  let ok = bool(o, ['ok', 'success', 'succeeded', 'lowered', 'gearDown', 'completed'], true)
  if (o.failed === true || o.failure === true) ok = false
  if (o.failed === false) ok = true
  if (typeof status === 'string') {
    const normalized = status.toLowerCase()
    if (['failed', 'failure', 'fail', 'error', 'jam'].includes(normalized)) ok = false
    if (['lowered', 'success', 'succeeded', 'ok', 'complete', 'completed'].includes(normalized)) ok = true
  }
  return {
    reliefId: id(o, ['reliefId', 'id', 'caseId', 'relief'], 'reliefId'),
    ok,
    watts: int(o, ['loweredWatts', 'gearWatts', 'actualWatts', 'watts', 'lowWatts'], 'gear watts', false),
    level: optionalText(o, ['level', 'gear', 'gearLevel', 'gearPosition', 'setting']),
    note: optionalText(o, ['note', 'comment', 'reason', 'detail']),
  }
}

export interface RecheckCommand {
  reliefId: string
  measuredWatts: number
  circuit: string | null
}

export function parseRecheck(raw: unknown): RecheckCommand {
  const o = data(raw)
  return {
    reliefId: id(o, ['reliefId', 'id', 'caseId', 'relief'], 'reliefId'),
    measuredWatts: int(o, ['measuredWatts', 'measurementWatts', 'actualWatts', 'watts', 'measured'], 'measuredWatts') as number,
    circuit: optionalText(o, ['circuit', 'circuitId', 'line']),
  }
}

export interface ApproveCommand {
  reliefId: string
  approvedWatts: number | null
  reductionWatts: number | null
  reason: string | null
}

export function parseApprove(raw: unknown): ApproveCommand {
  const o = data(raw)
  return {
    reliefId: id(o, ['reliefId', 'id', 'caseId', 'relief'], 'reliefId'),
    approvedWatts: int(o, ['approvedWatts', 'newQuotaWatts', 'approvedQuotaWatts', 'quotaWatts', 'allowedWatts', 'newLimitWatts'], 'approvedWatts', false),
    reductionWatts: int(o, ['reductionWatts', 'reduceWatts', 'savedWatts', 'freedWatts', 'releasedWatts'], 'reductionWatts', false),
    reason: optionalText(o, ['reason', 'note', 'comment', 'authorization']),
  }
}

export interface RequestCommand {
  requestId: string
  eventId: string
  demandWatts: number
  circuit: string | null
  purpose: string
}

export function parseRequest(raw: unknown): RequestCommand {
  const o = data(raw)
  return {
    requestId: id(o, ['requestId', 'id', 'applicationId', 'demandId'], 'requestId'),
    eventId: id(o, ['eventId', 'event', 'neighborEventId', 'targetEventId'], 'eventId'),
    demandWatts: int(o, ['demandWatts', 'requestedWatts', 'demand', 'watts', 'requiredWatts'], 'demandWatts') as number,
    circuit: optionalText(o, ['circuit', 'circuitId', 'line']),
    purpose: optionalText(o, ['purpose', 'reason', 'description', 'equipment', 'device']) ?? 'New equipment connection',
  }
}

export interface AllocateCommand {
  allocationId: string
  reliefId: string
  toEventId: string
  watts: number
  requestId: string | null
  reason: string | null
}

export function parseAllocate(raw: unknown): AllocateCommand {
  const o = data(raw)
  return {
    allocationId: id(o, ['allocationId', 'id', 'grantId', 'transferId'], 'allocationId'),
    reliefId: id(o, ['reliefId', 'relief', 'caseId'], 'reliefId'),
    toEventId: id(o, ['toEventId', 'targetEventId', 'recipientEventId', 'eventId', 'toEvent', 'target', 'neighborEventId'], 'toEventId'),
    watts: int(o, ['watts', 'allocationWatts', 'amount', 'grantedWatts', 'transferWatts'], 'watts') as number,
    requestId: optionalText(o, ['requestId', 'request', 'applicationId']),
    reason: optionalText(o, ['reason', 'note', 'comment']),
  }
}

export interface RewireCommand {
  rewireId: string
  busId: string | null
  reliefId: string | null
  circuit: string | null
  description: string
}

export function parseRewire(raw: unknown): RewireCommand {
  const o = data(raw)
  return {
    rewireId: id(o, ['rewireId', 'id', 'rewiringId', 'changeId'], 'rewireId'),
    busId: optionalText(o, ['busId', 'powerBus', 'bus', 'powerBusId']),
    reliefId: optionalText(o, ['reliefId', 'relief', 'caseId']),
    circuit: optionalText(o, ['circuit', 'circuitId', 'line', 'affectedCircuit']),
    description: optionalText(o, ['description', 'reason', 'detail', 'note', 'summary']) ?? 'Line rewiring recorded',
  }
}

export interface RestoreCommand {
  reliefId: string
  restoredWatts: number | null
  note: string | null
}

export function parseRestore(raw: unknown): RestoreCommand {
  const o = data(raw)
  return {
    reliefId: id(o, ['reliefId', 'id', 'caseId', 'relief'], 'reliefId'),
    restoredWatts: int(o, ['restoredWatts', 'originalWatts', 'restoredQuotaWatts', 'watts'], 'restoredWatts', false),
    note: optionalText(o, ['note', 'reason', 'comment', 'detail']),
  }
}

export interface RecallCommand {
  allocationId: string
  reason: string
}

export function parseRecall(raw: unknown): RecallCommand {
  const o = data(raw)
  return {
    allocationId: id(o, ['allocationId', 'id', 'grantId', 'transferId'], 'allocationId'),
    reason: optionalText(o, ['reason', 'description', 'note', 'detail']) ?? 'Quota returned to the bus',
  }
}

export interface CancelRequestCommand {
  requestId: string
  reason: string | null
}

export function parseCancelRequest(raw: unknown): CancelRequestCommand {
  const o = data(raw)
  return {
    requestId: id(o, ['requestId', 'id', 'applicationId'], 'requestId'),
    reason: optionalText(o, ['reason', 'note']),
  }
}
