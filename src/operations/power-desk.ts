import { identifier, requireCondition, textCompare } from '../domain.js'
import { type Action, VenueState } from '../service-state.js'
import { roleIs, type Role } from '../turnover/handoff.js'
import { admission, type Gate } from '../visitors/gate.js'
import type { WriteView } from '../storage/ledger.js'
import {
  applyReliefHold, approveRelief, buildAllocation, cancelRequest, computeBusPower, createRequest,
  invalidateForRewire, releaseReliefHold, recallAllocation, recordGearDown, recordRecheck,
  reliefCertified, restoreRelief, proposeRelief, reliefRemainingWatts,
  type PowerAllocation, type PowerRelief, type PowerRequest, type PowerRewire,
} from '../power/relief.js'
import type {
  AllocateCommand, ApproveCommand, CancelRequestCommand, GearCommand, ProposeCommand,
  RecallCommand, RequestCommand, RecheckCommand, RestoreCommand, RewireCommand,
} from '../transport/power-input.js'

const STAFF: Role[] = ['facilities', 'electrical', 'inspector']

export class PowerDesk {
  constructor(private readonly service: VenueState) {}

  // -- 1. Plan proposed -----------------------------------------------------

  propose(action: Action, input: ProposeCommand) {
    return this.service.run(action, 'power-relief-propose', input, db => {
      const event = this.service.event(db, input.eventId)
      const zone = this.service.agenda.zone(event.zoneId)
      const bus = this.service.agenda.powerBus(zone.powerBus)
      const existing = [...db.list<PowerRelief>('powerReliefs').values()]
        .filter(item => item.eventId === event.id && item.stage !== 'restored')
      requireCondition(existing.length === 0, 'POWER_RELIEF_ACTIVE', 'The event already has an open load relief',
        { reliefId: existing[0]?.id })
      const relief = proposeRelief({
        reliefId: input.reliefId, event, busId: bus.id, actor: action.actor, minute: action.minute,
        targetWatts: input.targetWatts, reason: input.reason, circuit: input.circuit,
        holdId: input.holdId ?? undefined,
      })
      db.set('powerReliefs', relief.id, relief)
      let gate: Gate | undefined
      if (input.restrictEntry) {
        const current = this.service.gate(db, event)
        gate = applyReliefHold(current, relief, action.actor, action.minute,
          'Shared power line anomaly: temporary load reduction in progress')
        db.set('gates', event.id, gate)
        db.emit('gate.hold-recorded', event.id, { holdId: relief.holdId, source: 'power-relief' })
        this.service.send(db, event, 'admissions-held', action.minute,
          'Entry is temporarily restricted while the shared power line is reduced; exits remain open')
      }
      db.emit('power.relief-proposed', event.id, {
        reliefId: relief.id, busId: bus.id, originalWatts: relief.originalWatts, targetWatts: relief.targetWatts,
      })
      const gateAfter = gate ?? this.service.gate(db, event)
      return { ...relief, relief, gate: gateAfter }
    })
  }

  // -- 2. Gear lowered (or gear-down failure registered) --------------------

  gear(action: Action, input: GearCommand) {
    return this.service.run(action, 'power-relief-lower', input, db => {
      const relief = this.requireRelief(db, input.reliefId)
      const next = recordGearDown(relief, action.actor, action.minute, {
        ok: input.ok, watts: input.watts, level: input.level, note: input.note,
      })
      db.set('powerReliefs', next.id, next)
      db.emit(input.ok ? 'power.gear-lowered' : 'power.gear-failed', next.eventId, {
        reliefId: next.id, attempt: next.gearAttempts.at(-1), stage: next.stage,
      })
      return { ...next, relief: next }
    })
  }

  // -- 3. Re-measurement / re-verification ----------------------------------

  recheck(action: Action, input: RecheckCommand) {
    return this.service.run(action, 'power-relief-measure', input, db => {
      const relief = this.requireRelief(db, input.reliefId)
      const outcome = recordRecheck(relief, action.actor, action.minute, input.measuredWatts, input.circuit)
      db.set('powerReliefs', outcome.relief.id, outcome.relief)
      db.emit('power.recheck-recorded', outcome.relief.eventId, {
        reliefId: outcome.relief.id, recheck: outcome.recheck, stage: outcome.relief.stage,
      })
      let recalled: string[] = []
      if (outcome.certificationLost) {
        recalled = this.recallReliefAllocations(db, outcome.relief, action.actor, action.minute,
          'RECHECK_FAILED', 'A failed re-measurement invalidated the reduced quota')
      }
      return { ...outcome.relief, relief: outcome.relief, recheck: outcome.recheck, recalledAllocations: recalled }
    })
  }

  // -- 4. Authority allows lowering the original quota ----------------------

  approve(action: Action, input: ApproveCommand) {
    return this.service.run(action, 'power-relief-approve', input, db => {
      const relief = this.requireRelief(db, input.reliefId)
      const next = approveRelief(relief, action.actor, action.minute, {
        approvedWatts: input.approvedWatts, reductionWatts: input.reductionWatts, reason: input.reason,
      })
      db.set('powerReliefs', next.id, next)
      db.emit('power.quota-approved', next.eventId, {
        reliefId: next.id, approval: next.approvals.at(-1),
        allocatableWatts: reliefRemainingWatts(next, db.list<PowerAllocation>('powerAllocations').values()),
      })
      return { ...next, relief: next }
    })
  }

  // -- Neighbouring event applies for the freed commitment -----------------

  request(action: Action, input: RequestCommand) {
    return this.service.run(action, 'power-request', input, db => {
      const event = this.service.event(db, input.eventId)
      this.authorizeRequest(action.actor, event)
      const busId = this.service.agenda.zone(event.zoneId).powerBus
      this.service.agenda.powerBus(busId)
      requireCondition(!db.get('powerRequests', input.requestId), 'REQUEST_EXISTS', 'Power request identifier already exists')
      const request = createRequest({
        id: input.requestId, busId, event, actor: action.actor, minute: action.minute,
        demandWatts: input.demandWatts, circuit: input.circuit, purpose: input.purpose,
      })
      db.set('powerRequests', request.id, request)
      db.emit('power.requested', event.id, {
        requestId: request.id, busId, demandWatts: request.demandWatts,
      })
      return { ...request, request }
    })
  }

  cancelRequest(action: Action, input: CancelRequestCommand) {
    return this.service.run(action, 'power-request-cancel', input, db => {
      const request = db.get<PowerRequest>('powerRequests', input.requestId)
      requireCondition(request, 'UNKNOWN_REQUEST', 'Power request does not exist', { requestId: input.requestId })
      const event = this.service.event(db, request.eventId)
      this.authorizeRequest(action.actor, event)
      const next = cancelRequest(request, action.actor, action.minute)
      db.set('powerRequests', next.id, next)
      db.emit('power.request-cancelled', event.id, { requestId: next.id })
      return { ...next, request: next }
    })
  }

  // -- Actual quota transfer (the only moment commitment moves) ------------

  allocate(action: Action, input: AllocateCommand) {
    return this.service.run(action, 'power-allocate', input, db => {
      roleIs(action.actor, ...STAFF)
      const relief = this.requireRelief(db, input.reliefId)
      const target = this.service.event(db, input.toEventId)
      const reliefBus = this.service.agenda.zone(this.service.event(db, relief.eventId).zoneId).powerBus
      const targetBus = this.service.agenda.zone(target.zoneId).powerBus
      const allocations = db.list<PowerAllocation>('powerAllocations')
      const requests = db.list<PowerRequest>('powerRequests')
      const built = buildAllocation({
        allocationId: input.allocationId, relief, target, sameBus: reliefBus === targetBus,
        actor: action.actor, minute: action.minute, watts: input.watts,
        requestId: input.requestId, allocations: allocations.values(), requests,
      })
      db.set('powerAllocations', built.allocation.id, built.allocation)
      if (built.request) db.set('powerRequests', built.request.id, built.request)
      db.emit('power.allocated', target.id, {
        allocationId: built.allocation.id, reliefId: relief.id,
        fromEventId: relief.eventId, toEventId: target.id, watts: input.watts,
        requestId: built.request?.id ?? null,
      })
      this.service.send(db, target, 'power-allocation-granted', action.minute,
        'Shared power commitment of ' + input.watts + ' W has been transferred from relief ' + relief.id)
      const snapshot = this.busSnapshot(db, relief.busId, action.minute)
      const reliefView = this.reliefView(db, relief.id)
      return {
        ...built.allocation,
        allocation: built.allocation, request: built.request, relief: reliefView, power: snapshot,
      }
    })
  }

  recall(action: Action, input: RecallCommand) {
    return this.service.run(action, 'power-allocation-recall', input, db => {
      roleIs(action.actor, ...STAFF)
      const allocation = db.get<PowerAllocation>('powerAllocations', input.allocationId)
      requireCondition(allocation, 'UNKNOWN_ALLOCATION', 'Power allocation does not exist', { allocationId: input.allocationId })
      const next = recallAllocation(allocation, action.actor, action.minute, input.reason)
      db.set('powerAllocations', next.id, next)
      if (next.requestId) {
        const request = db.get<PowerRequest>('powerRequests', next.requestId)
        if (request && request.state === 'fulfilled') {
          db.set('powerRequests', request.id, { ...request, state: 'recalled' })
        }
      }
      const target = this.service.event(db, next.toEventId)
      this.service.send(db, target, 'power-allocation-recalled', action.minute,
        'The transferred power commitment ' + next.watts + ' W was recalled: ' + input.reason)
      db.emit('power.allocation-recalled', next.toEventId, { allocationId: next.id, reliefId: next.reliefId, reason: input.reason })
      return { ...next, allocation: next }
    })
  }

  // -- Later line rewiring supersedes the recheck evidence ------------------

  rewire(action: Action, input: RewireCommand) {
    return this.service.run(action, 'power-rewire', input, db => {
      roleIs(action.actor, ...STAFF)
      let busId = input.busId
      let targeted: PowerRelief[] = []
      if (input.reliefId) {
        const relief = this.requireRelief(db, input.reliefId)
        busId = relief.busId
        targeted = [relief]
      }
      requireCondition(busId, 'POWER_BUS_REQUIRED', 'Provide busId or reliefId for the rewiring')
      const bus = this.service.agenda.powerBus(identifier(busId, 'power bus'))
      const rewireId = identifier(input.rewireId, 'rewire id')
      requireCondition(!db.get('powerRewires', rewireId), 'REWIRE_EXISTS', 'Rewiring record already exists')
      if (targeted.length === 0) {
        targeted = [...db.list<PowerRelief>('powerReliefs').values()]
          .filter(item => item.busId === bus.id && item.stage !== 'restored')
          .sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id))
      }
      const invalidatedKeys: string[] = []
      const recalledAllocations: string[] = []
      const updatedReliefs: PowerRelief[] = []
      for (const current of targeted) {
        const cascade = invalidateForRewire(current, rewireId, action.actor.id, action.minute, input.circuit)
        if (cascade.invalidatedKeys.length === 0) continue
        db.set('powerReliefs', cascade.relief.id, cascade.relief)
        updatedReliefs.push(cascade.relief)
        invalidatedKeys.push(...cascade.invalidatedKeys)
        recalledAllocations.push(...this.recallReliefAllocations(db, cascade.relief, action.actor, action.minute,
          'REWIRE_INVALIDATED:' + rewireId, 'Recheck evidence was superseded by rewiring ' + rewireId))
        db.emit('power.recheck-invalidated', cascade.relief.eventId, {
          reliefId: cascade.relief.id, rewireId, rechecks: cascade.invalidatedKeys,
        })
      }
      const record: PowerRewire = {
        id: rewireId, busId: bus.id, reliefId: input.reliefId ?? null,
        circuit: input.circuit, description: input.description, actor: action.actor.id,
        minute: action.minute, invalidatedRechecks: invalidatedKeys, recalledAllocations,
      }
      db.set('powerRewires', record.id, record)
      db.emit('power.rewired', null, {
        rewireId, busId: bus.id, circuit: input.circuit,
        invalidatedRechecks: invalidatedKeys, recalledAllocations,
      })
      return { ...record, rewire: record, reliefs: updatedReliefs, power: this.busSnapshot(db, bus.id, action.minute) }
    })
  }

  // -- Restore the original activity ----------------------------------------

  restore(action: Action, input: RestoreCommand) {
    return this.service.run(action, 'power-relief-restore', input, db => {
      const relief = this.requireRelief(db, input.reliefId)
      const active = db.list<PowerAllocation>('powerAllocations').values()
      const activeIds = [...active].filter(item => item.reliefId === relief.id && item.state === 'active')
        .map(item => item.id).sort()
      const next = restoreRelief(relief, action.actor, action.minute, {
        restoredWatts: input.restoredWatts, note: input.note,
      }, activeIds)
      db.set('powerReliefs', next.id, next)

      const event = this.service.event(db, next.eventId)
      const gate = this.service.gate(db, event)
      const updatedGate = releaseReliefHold(gate, next, action.actor, action.minute)
      db.set('gates', event.id, updatedGate)
      db.emit('gate.hold-cleared', event.id, { holdId: next.holdId, source: 'power-relief' })

      const previous = this.service.predecessorBlock(db, event, action.minute)
      const verdict = admission(updatedGate, event, previous, action.minute)
      if (verdict.allowed) {
        this.service.send(db, event, 'admissions-restored', action.minute,
          'Entry has resumed after the power load relief was lifted')
      }
      db.emit('power.relief-restored', event.id, {
        reliefId: next.id, kind: next.restore?.kind, restoredWatts: next.restore?.restoredWatts,
        admission: verdict,
      })
      return { ...next, relief: next, gate: updatedGate, admission: verdict }
    })
  }

  // -- helpers --------------------------------------------------------------

  private requireRelief(db: WriteView, id: string): PowerRelief {
    const relief = db.get<PowerRelief>('powerReliefs', identifier(id, 'relief id'))
    requireCondition(relief, 'UNKNOWN_RELIEF', 'Power relief case does not exist', { reliefId: id })
    return relief
  }

  private authorizeRequest(actor: Action['actor'], event: { organizerId: string }): void {
    if (actor.role === 'organizer') {
      requireCondition(actor.id === event.organizerId, 'ROLE_REQUIRED', 'Only the event organizer can file its power request')
      return
    }
    roleIs(actor, ...STAFF)
  }

  /**
   * Recall every active allocation funded by a relief whose certification was
   * lost. Linked requests are closed as recalled and the recipient organizer is
   * notified. Everything runs in the caller's transaction.
   */
  private recallReliefAllocations(db: WriteView, relief: PowerRelief, actor: Action['actor'], minute: number,
    reasonCode: string, publicReason: string): string[] {
    const allocations = db.list<PowerAllocation>('powerAllocations')
    const recalled: string[] = []
    for (const allocation of allocations.values()) {
      if (allocation.reliefId !== relief.id || allocation.state !== 'active') continue
      const next = recallAllocation(allocation, actor, minute, reasonCode + ':' + relief.id)
      db.set('powerAllocations', next.id, next)
      recalled.push(next.id)
      if (next.requestId) {
        const request = db.get<PowerRequest>('powerRequests', next.requestId)
        if (request && request.state === 'fulfilled') {
          db.set('powerRequests', request.id, { ...request, state: 'recalled' })
        }
      }
      const target = this.service.event(db, next.toEventId)
      this.service.send(db, target, 'power-allocation-recalled', minute,
        'The transferred power commitment ' + next.watts + ' W was recalled: ' + publicReason,
        'recall-' + next.id)
      db.emit('power.allocation-recalled', next.toEventId, {
        allocationId: next.id, reliefId: relief.id, reason: reasonCode,
      })
    }
    return recalled.sort()
  }

  private reliefView(db: WriteView, reliefId: string): PowerRelief & {
    certified: boolean
    allocatedWatts: number
    remainingWatts: number
  } {
    const relief = this.requireRelief(db, reliefId)
    const allocations = db.list<PowerAllocation>('powerAllocations').values()
    return {
      ...relief,
      certified: reliefCertified(relief),
      allocatedWatts: [...allocations].filter(a => a.reliefId === relief.id && a.state === 'active')
        .reduce((sum, a) => sum + a.watts, 0),
      remainingWatts: reliefRemainingWatts(relief, allocations),
    }
  }

  private busSnapshot(db: WriteView, busId: string, minute: number) {
    const bus = this.service.agenda.powerBus(busId)
    const events = this.service.events(db).filter(e => this.service.agenda.zone(e.zoneId).powerBus === bus.id)
    return computeBusPower({
      busId: bus.id, capacity: bus.capacity, minute, events,
      reliefs: [...db.list<PowerRelief>('powerReliefs').values()].filter(r => r.busId === bus.id),
      allocations: [...db.list<PowerAllocation>('powerAllocations').values()].filter(a => a.busId === bus.id),
      requests: [...db.list<PowerRequest>('powerRequests').values()].filter(r => r.busId === bus.id),
    })
  }
}
