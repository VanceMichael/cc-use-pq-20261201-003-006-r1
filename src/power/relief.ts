import { BusinessError, clock, identifier, label, quantity, requireCondition } from '../domain.js'
import type { ScheduledEvent } from '../planning/agenda.js'
import { roleIs, type Operator } from '../turnover/handoff.js'
import type { Gate, Hold } from '../visitors/gate.js'

/**
 * Shared power-line load relief.
 *
 * A relief case keeps the four现场结果 strictly separate:
 *  1. proposed        - the reduction plan is registered
 *  2. lowered         - the equipment has actually been switched to its low gear
 *  3. rechecked       - a fresh measurement proves the reduced draw
 *  4. approved        - the original quota is officially lowered, so the saved
 *                        watts become transferable on the bus
 *
 * Quota only moves to a neighbouring event through an explicit allocation.
 * A measurement or an approval alone never transfers commitment.
 *
 * A later line rewiring invalidates the recheck evidence that an approval rests
 * on; the approval is revoked and every allocation funded by the relief is
 * recalled until the crew re-measures and re-approves, or restores the show.
 */

export const reliefStages = [
  'proposed', 'lowered', 'rechecked', 'approved', 'recheck-required', 'failed', 'restored',
] as const
export type ReliefStage = typeof reliefStages[number]

export type GearStatus = 'lowered' | 'failed'
export type RecheckResult = 'pass' | 'fail'
export type PowerRequestState = 'pending' | 'fulfilled' | 'cancelled' | 'recalled'
export type PowerAllocationState = 'active' | 'recalled'

export interface GearAttempt {
  seq: number
  status: GearStatus
  level: string | null
  watts: number | null
  actor: string
  minute: number
  note: string | null
}

export interface Recheck {
  seq: number
  measuredWatts: number
  thresholdWatts: number
  circuit: string
  actor: string
  minute: number
  result: RecheckResult
  valid: boolean
  invalidatedBy: string | null
  invalidatedAt: number | null
}

export interface Approval {
  approvedWatts: number
  reductionWatts: number
  actor: string
  minute: number
  reason: string | null
  valid: boolean
  revokedBy: string | null
  revokedAt: number | null
  revokeReason: string | null
}

export interface RestoreRecord {
  kind: 'restored' | 'aborted'
  actor: string
  minute: number
  restoredWatts: number
  note: string | null
}

export interface PowerRelief {
  id: string
  busId: string
  eventId: string
  eventRevision: number
  /** Confirmed equipment commitment before the anomaly (the original quota). */
  originalWatts: number
  /** Planned low-gear draw from the reduction plan. */
  targetWatts: number
  reductionWatts: number
  reason: string
  circuit: string
  stage: ReliefStage
  createdBy: string
  createdAt: number
  lastAction: number
  /** Gate hold that keeps new visitors out while the relief is in force. */
  holdId: string
  gearAttempts: GearAttempt[]
  rechecks: Recheck[]
  approvals: Approval[]
  restore: RestoreRecord | null
  invalidatedBy: string | null
  closedAt: number | null
}

export interface PowerRequest {
  id: string
  busId: string
  eventId: string
  demandWatts: number
  circuit: string | null
  purpose: string
  state: PowerRequestState
  createdBy: string
  createdAt: number
  resolvedAt: number | null
  allocationId: string | null
  cancelledBy: string | null
}

export interface PowerAllocation {
  id: string
  reliefId: string
  busId: string
  fromEventId: string
  toEventId: string
  watts: number
  requestId: string | null
  state: PowerAllocationState
  grantedBy: string
  grantedAt: number
  recalledBy: string | null
  recalledAt: number | null
  recallReason: string | null
}

export interface PowerRewire {
  id: string
  busId: string
  reliefId: string | null
  circuit: string | null
  description: string
  actor: string
  minute: number
  invalidatedRechecks: string[]
  recalledAllocations: string[]
}

export interface BusPowerSnapshot {
  busId: string
  capacity: number
  minute: number
  /** Confirmed scheduled draw of events currently inside their power window. */
  scheduledWatts: number
  /** Certified reductions still in force on this bus. */
  reductionWatts: number
  /** Watts actually handed to neighbouring events. */
  allocatedWatts: number
  /** Conservative effective occupancy: scheduled minus certified saving plus transfers. */
  occupiedWatts: number
  freeWatts: number
  /** Saved quota that is approved but not yet transferred. */
  allocatableWatts: number
  certifiedReliefs: number
  activeAllocations: number
  pendingRequests: number
}

export function requirePowerStaff(actor: Operator): void {
  roleIs(actor, 'facilities', 'electrical', 'inspector')
}

export function managedHoldId(reliefId: string): string {
  return 'power-' + reliefId
}

export function normalizeCircuit(value: unknown, fallback?: string): string {
  if (typeof value === 'string' && value.trim().length > 0) {
    const circuit = value.trim()
    requireCondition(circuit.length <= 64 && !/[\r\n]/.test(circuit), 'BAD_CIRCUIT', 'Circuit must be a short line identifier')
    return circuit
  }
  if (fallback !== undefined) return fallback
  throw new BusinessError('INVALID_BODY', 'circuit must be a non-empty string')
}

function chronological(record: { lastAction: number | null }, minute: number): void {
  clock(minute)
  requireCondition(record.lastAction === null || minute >= record.lastAction, 'OUT_OF_ORDER', 'Power action predates the previous logged action')
}

export function currentApproval(relief: PowerRelief): Approval | null {
  return relief.approvals.at(-1) ?? null
}

/** The reduction is only dependable when an approval rests on a valid passing recheck. */
export function reliefCertified(relief: PowerRelief): boolean {
  const approval = currentApproval(relief)
  const latest = relief.rechecks.at(-1)
  return relief.stage === 'approved' &&
    approval !== null && approval.valid &&
    latest !== undefined && latest.valid && latest.result === 'pass'
}

export function activeAllocationsFor(allocations: Iterable<PowerAllocation>, reliefId: string): PowerAllocation[] {
  return [...allocations].filter(item => item.reliefId === reliefId && item.state === 'active')
}

export function reliefAllocatedWatts(allocations: Iterable<PowerAllocation>, reliefId: string): number {
  return activeAllocationsFor(allocations, reliefId).reduce((sum, item) => sum + item.watts, 0)
}

/** Watts of an approved reduction that have not yet been transferred. */
export function reliefRemainingWatts(relief: PowerRelief, allocations: Iterable<PowerAllocation>): number {
  const approval = currentApproval(relief)
  if (!reliefCertified(relief) || !approval) return 0
  return Math.max(0, approval.reductionWatts - reliefAllocatedWatts(allocations, relief.id))
}

export function computeBusPower(input: {
  busId: string
  capacity: number
  minute: number
  events: ScheduledEvent[]
  reliefs: PowerRelief[]
  allocations: PowerAllocation[]
  requests: PowerRequest[]
}): BusPowerSnapshot {
  clock(input.minute)
  const inWindow = (event: ScheduledEvent) =>
    event.state === 'scheduled' && event.setup.start <= input.minute && input.minute < event.publicHours.end
  const scheduledWatts = input.events.filter(inWindow).reduce((sum, event) => sum + event.watts, 0)
  const certified = input.reliefs.filter(reliefCertified)
  const reductionWatts = certified.reduce((sum, relief) => sum + (currentApproval(relief)?.reductionWatts ?? 0), 0)
  const active = input.allocations.filter(item => item.state === 'active')
  const allocatedWatts = active.reduce((sum, item) => sum + item.watts, 0)
  const allocatableWatts = certified.reduce((sum, relief) =>
    sum + reliefRemainingWatts(relief, input.allocations), 0)
  const occupiedWatts = scheduledWatts - reductionWatts + allocatedWatts
  return {
    busId: input.busId,
    capacity: input.capacity,
    minute: input.minute,
    scheduledWatts,
    reductionWatts,
    allocatedWatts,
    occupiedWatts,
    freeWatts: input.capacity - occupiedWatts,
    allocatableWatts,
    certifiedReliefs: certified.length,
    activeAllocations: active.length,
    pendingRequests: input.requests.filter(item => item.state === 'pending').length,
  }
}

// ---------------------------------------------------------------------------
// Relief lifecycle transitions
// ---------------------------------------------------------------------------

export interface ProposeInput {
  reliefId: string
  event: ScheduledEvent
  busId: string
  actor: Operator
  minute: number
  targetWatts: number
  reason: string
  circuit: string
  holdId?: string
}

export function proposeRelief(input: ProposeInput): PowerRelief {
  requirePowerStaff(input.actor)
  clock(input.minute)
  const id = identifier(input.reliefId, 'relief id')
  const event = input.event
  requireCondition(event.state === 'scheduled', 'EVENT_UNAVAILABLE', 'Only a scheduled event can run a load relief')
  const targetWatts = quantity(input.targetWatts, 'target watts', 0, event.watts)
  requireCondition(targetWatts < event.watts, 'POWER_REDUCTION_REQUIRED',
    'The low-gear target must be below the confirmed original quota',
    { originalWatts: event.watts, targetWatts })
  const reason = label(input.reason, 'anomaly description')
  const circuit = normalizeCircuit(input.circuit)
  const holdId = input.holdId ?? managedHoldId(id)
  identifier(holdId, 'entry hold id')
  return {
    id, busId: input.busId, eventId: event.id, eventRevision: event.revision,
    originalWatts: event.watts, targetWatts, reductionWatts: event.watts - targetWatts,
    reason, circuit, stage: 'proposed',
    createdBy: input.actor.id, createdAt: input.minute, lastAction: input.minute,
    holdId, gearAttempts: [], rechecks: [], approvals: [], restore: null,
    invalidatedBy: null, closedAt: null,
  }
}

export interface GearDownInput {
  ok: boolean
  watts: number | null
  level: string | null
  note: string | null
}

export function recordGearDown(relief: PowerRelief, actor: Operator, minute: number, input: GearDownInput): PowerRelief {
  requirePowerStaff(actor)
  chronological(relief, minute)
  requireCondition(relief.stage === 'proposed' || relief.stage === 'failed', 'POWER_GEAR_STAGE',
    'Gear-down is registered from the proposed stage or after a failed attempt', { stage: relief.stage })
  const seq = relief.gearAttempts.length + 1
  if (!input.ok) {
    const attempt: GearAttempt = {
      seq, status: 'failed',
      level: input.level ? label(input.level, 'gear level') : null,
      watts: null, actor: actor.id, minute,
      note: input.note ? label(input.note, 'attempt note') : null,
    }
    return { ...relief, stage: 'failed', lastAction: minute, gearAttempts: [...relief.gearAttempts, attempt] }
  }
  const watts = input.watts ?? relief.targetWatts
  quantity(watts, 'low gear watts', 0, relief.originalWatts)
  const attempt: GearAttempt = {
    seq, status: 'lowered',
    level: input.level ? label(input.level, 'gear level') : null,
    watts, actor: actor.id, minute,
    note: input.note ? label(input.note, 'attempt note') : null,
  }
  return { ...relief, stage: 'lowered', lastAction: minute, gearAttempts: [...relief.gearAttempts, attempt] }
}

export interface RecheckResultOutcome {
  relief: PowerRelief
  recheck: Recheck
  certificationLost: boolean
}

export function recordRecheck(relief: PowerRelief, actor: Operator, minute: number,
  measuredWatts: number, circuit: string | null): RecheckResultOutcome {
  requirePowerStaff(actor)
  chronological(relief, minute)
  requireCondition(['lowered', 'rechecked', 'recheck-required', 'approved'].includes(relief.stage),
    'POWER_RECHECK_STAGE', 'A recheck can only be logged after the equipment is lowered', { stage: relief.stage })
  const measured = quantity(measuredWatts, 'measured watts', 0, 1_000_000)
  const circuitValue = normalizeCircuit(circuit ?? relief.circuit, relief.circuit)
  const threshold = relief.targetWatts
  const result: RecheckResult = measured <= threshold ? 'pass' : 'fail'
  const recheck: Recheck = {
    seq: relief.rechecks.length + 1, measuredWatts: measured, thresholdWatts: threshold,
    circuit: circuitValue, actor: actor.id, minute, result, valid: true,
    invalidatedBy: null, invalidatedAt: null,
  }
  const wasCertified = reliefCertified(relief)
  let next: PowerRelief = { ...relief, lastAction: minute, rechecks: [...relief.rechecks, recheck] }
  if (result === 'pass') {
    if (next.stage !== 'approved') next = { ...next, stage: 'rechecked' }
  } else {
    next = { ...next, stage: 'recheck-required' }
    const approval = currentApproval(next)
    if (approval && approval.valid) {
      next = {
        ...next,
        approvals: next.approvals.map(item => item === approval
          ? { ...item, valid: false, revokedAt: minute, revokedBy: actor.id, revokeReason: 'RECHECK_FAILED' }
          : item),
      }
    }
  }
  return { relief: next, recheck, certificationLost: wasCertified && !reliefCertified(next) }
}

export interface ApproveInput {
  approvedWatts: number | null
  reductionWatts: number | null
  reason: string | null
}

export function approveRelief(relief: PowerRelief, actor: Operator, minute: number, input: ApproveInput): PowerRelief {
  requirePowerStaff(actor)
  chronological(relief, minute)
  requireCondition(relief.stage === 'rechecked', 'POWER_RECHECK_PENDING',
    'A valid passing recheck is required before the original quota can be lowered', { stage: relief.stage })
  const latest = relief.rechecks.at(-1)
  requireCondition(latest !== undefined && latest.valid && latest.result === 'pass',
    'POWER_RECHECK_INVALID', 'The latest recheck is not a valid passing measurement')
  let approvedWatts: number
  if (input.approvedWatts !== null && input.approvedWatts !== undefined) {
    approvedWatts = quantity(input.approvedWatts, 'approved watts', 0, relief.originalWatts - 1)
  } else if (input.reductionWatts !== null && input.reductionWatts !== undefined) {
    const reduction = quantity(input.reductionWatts, 'approved reduction', 1, relief.originalWatts)
    approvedWatts = relief.originalWatts - reduction
  } else {
    approvedWatts = relief.targetWatts
  }
  requireCondition(approvedWatts < relief.originalWatts, 'POWER_REDUCTION_REQUIRED',
    'The approved quota must be lower than the original commitment')
  const approval: Approval = {
    approvedWatts,
    reductionWatts: relief.originalWatts - approvedWatts,
    actor: actor.id, minute,
    reason: input.reason ? label(input.reason, 'approval reason') : null,
    valid: true, revokedBy: null, revokedAt: null, revokeReason: null,
  }
  return { ...relief, stage: 'approved', lastAction: minute, approvals: [...relief.approvals, approval] }
}

export interface RewireCascade {
  relief: PowerRelief
  invalidatedKeys: string[]
}

/**
 * A line reconnection supersedes every still-valid recheck on the affected
 * circuit (or on the whole relief when no circuit is given). The approval that
 * depended on the old evidence is revoked and the case returns to
 * `recheck-required`. Active allocations are recalled by the desk afterwards.
 */
export function invalidateForRewire(relief: PowerRelief, rewireId: string, actorId: string,
  minute: number, circuitFilter: string | null): RewireCascade {
  clock(minute)
  const keys: string[] = []
  const rechecks = relief.rechecks.map(item => {
    if (!item.valid) return item
    if (circuitFilter !== null && item.circuit !== circuitFilter) return item
    keys.push(relief.id + '#' + item.seq)
    return { ...item, valid: false, invalidatedBy: rewireId, invalidatedAt: minute }
  })
  let next: PowerRelief = { ...relief, lastAction: minute, rechecks }
  if (keys.length > 0) {
    next = { ...next, stage: 'recheck-required', invalidatedBy: rewireId }
    const approval = currentApproval(next)
    if (approval && approval.valid) {
      next = {
        ...next,
        approvals: next.approvals.map(item => item === approval
          ? { ...item, valid: false, revokedAt: minute, revokedBy: actorId, revokeReason: 'REWIRE_INVALIDATED:' + rewireId }
          : item),
      }
    }
  }
  return { relief: next, invalidatedKeys: keys }
}

export function recallAllocation(allocation: PowerAllocation, actor: Operator, minute: number, reason: string): PowerAllocation {
  clock(minute)
  requireCondition(allocation.state === 'active', 'ALLOCATION_NOT_ACTIVE', 'Allocation is already recalled')
  return {
    ...allocation, state: 'recalled',
    recalledBy: actor.id, recalledAt: minute,
    recallReason: label(reason, 'recall reason'),
  }
}

export interface RestoreInput {
  restoredWatts: number | null
  note: string | null
}

export function restoreRelief(relief: PowerRelief, actor: Operator, minute: number,
  input: RestoreInput, activeAllocationIds: string[]): PowerRelief {
  requirePowerStaff(actor)
  chronological(relief, minute)
  requireCondition(relief.stage !== 'restored', 'POWER_RELIEF_CLOSED', 'The relief case has already been restored')
  requireCondition(activeAllocationIds.length === 0, 'POWER_QUOTA_ALLOCATED',
    'The reduced quota is still transferred to another event; return or recall the allocation before restoring the original activity',
    { allocationIds: activeAllocationIds })
  const restoredWatts = input.restoredWatts ?? relief.originalWatts
  quantity(restoredWatts, 'restored watts', 0, 1_000_000)
  const aborted = relief.stage === 'failed' || relief.stage === 'proposed'
  const record: RestoreRecord = {
    kind: aborted ? 'aborted' : 'restored',
    actor: actor.id, minute, restoredWatts,
    note: input.note ? label(input.note, 'restore note') : null,
  }
  return { ...relief, stage: 'restored', lastAction: minute, closedAt: minute, restore: record }
}

// ---------------------------------------------------------------------------
// Requests and allocations
// ---------------------------------------------------------------------------

export function createRequest(input: {
  id: string
  busId: string
  event: ScheduledEvent
  actor: Operator
  minute: number
  demandWatts: number
  circuit: string | null
  purpose: string
}): PowerRequest {
  clock(input.minute)
  const id = identifier(input.id, 'power request id')
  requireCondition(input.event.state === 'scheduled', 'EVENT_UNAVAILABLE', 'Target event is not scheduled')
  const demandWatts = quantity(input.demandWatts, 'requested watts', 1, 1_000_000)
  const purpose = label(input.purpose || 'New equipment connection', 'request purpose')
  const circuit = input.circuit ? normalizeCircuit(input.circuit) : null
  return {
    id, busId: input.busId, eventId: input.event.id, demandWatts, circuit, purpose,
    state: 'pending', createdBy: input.actor.id, createdAt: input.minute,
    resolvedAt: null, allocationId: null, cancelledBy: null,
  }
}

export function cancelRequest(request: PowerRequest, actor: Operator, minute: number): PowerRequest {
  clock(minute)
  requireCondition(request.state === 'pending', 'POWER_REQUEST_NOT_PENDING', 'Only a pending request can be cancelled', { state: request.state })
  return { ...request, state: 'cancelled', resolvedAt: minute, cancelledBy: actor.id }
}

export interface AllocationBuildInput {
  allocationId: string
  relief: PowerRelief
  target: ScheduledEvent
  sameBus: boolean
  actor: Operator
  minute: number
  watts: number
  requestId: string | null
  allocations: Iterable<PowerAllocation>
  requests: Map<string, PowerRequest>
}

export interface AllocationBuild {
  allocation: PowerAllocation
  request: PowerRequest | null
}

export function buildAllocation(input: AllocationBuildInput): AllocationBuild {
  requirePowerStaff(input.actor)
  clock(input.minute)
  const { relief, target } = input
  requireCondition(relief.stage === 'approved' && reliefCertified(relief), 'POWER_QUOTA_NOT_APPROVED',
    'The reduced quota is not approved and genuinely released; a measurement alone cannot transfer it',
    { stage: relief.stage })
  requireCondition(target.state === 'scheduled', 'EVENT_UNAVAILABLE', 'Recipient event is not scheduled')
  requireCondition(target.id !== relief.eventId, 'POWER_ALLOCATION_TARGET', 'Quota must be transferred to a different event')
  requireCondition(input.sameBus, 'POWER_BUS_MISMATCH', 'Relief and recipient must share the power bus')
  const watts = quantity(input.watts, 'allocation watts', 1, 1_000_000)
  const remaining = reliefRemainingWatts(relief, input.allocations)
  requireCondition(watts <= remaining, 'POWER_QUOTA_INSUFFICIENT',
    'The relief has no that much transferable quota', { requested: watts, available: remaining, reliefId: relief.id })
  let request: PowerRequest | null = null
  if (input.requestId) {
    const linked = input.requests.get(input.requestId)
    requireCondition(linked, 'UNKNOWN_REQUEST', 'Power request does not exist', { requestId: input.requestId })
    requireCondition(linked.state === 'pending', 'POWER_REQUEST_NOT_PENDING', 'Request is not pending', { state: linked.state })
    requireCondition(linked.eventId === target.id, 'POWER_REQUEST_MISMATCH', 'Request belongs to another event')
    requireCondition(linked.busId === relief.busId, 'POWER_BUS_MISMATCH', 'Request is on another power bus')
    requireCondition(watts <= linked.demandWatts, 'POWER_REQUEST_DEMAND',
      'Allocation exceeds the requested demand', { demand: linked.demandWatts, allocated: watts })
    request = { ...linked, state: 'fulfilled', resolvedAt: input.minute, allocationId: input.allocationId }
  }
  const allocation: PowerAllocation = {
    id: identifier(input.allocationId, 'allocation id'),
    reliefId: relief.id, busId: relief.busId,
    fromEventId: relief.eventId, toEventId: target.id, watts,
    requestId: input.requestId, state: 'active',
    grantedBy: input.actor.id, grantedAt: input.minute,
    recalledBy: null, recalledAt: null, recallReason: null,
  }
  return { allocation, request }
}

// ---------------------------------------------------------------------------
// Gate integration: the relief owns a managed entry hold.
// Holds only block admission; gate-exit never consults the admission verdict,
// so people already inside keep leaving normally. Tickets are never rewritten.
// ---------------------------------------------------------------------------

function gateClock(gate: Gate, relief: PowerRelief, minute: number): void {
  clock(minute)
  requireCondition(gate.eventId === relief.eventId && gate.revision === relief.eventRevision && gate.stage !== undefined,
    'STALE_GATE', 'Gate does not belong to the relief event revision')
  requireCondition(gate.lastAction === null || minute >= gate.lastAction, 'OUT_OF_ORDER', 'Gate action predates the previous action')
}

export function applyReliefHold(gate: Gate, relief: PowerRelief, actor: Operator, minute: number, reason: string): Gate {
  gateClock(gate, relief, minute)
  requireCondition(gate.stage !== 'closed', 'GATE_CLOSED', 'A closed event cannot be placed under an entry hold')
  if (gate.holds.some(item => item.id === relief.holdId)) {
    return { ...gate, lastAction: minute }
  }
  const hold: Hold = {
    id: relief.holdId, reason: label(reason, 'hold reason'),
    createdBy: actor.id, openedAt: minute, closedBy: null, closedAt: null,
  }
  return { ...gate, lastAction: minute, holds: [...gate.holds, hold] }
}

export function releaseReliefHold(gate: Gate, relief: PowerRelief, actor: Operator, minute: number): Gate {
  gateClock(gate, relief, minute)
  return {
    ...gate, lastAction: minute,
    holds: gate.holds.map(item => item.id === relief.holdId && item.closedAt === null
      ? { ...item, closedAt: minute, closedBy: actor.id }
      : item),
  }
}
