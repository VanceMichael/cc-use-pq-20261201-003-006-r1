import { clock, identifier, requireCondition, textCompare } from '../domain.js'
import type { Agenda, ResourcePool, ScheduledEvent } from '../planning/agenda.js'
import { VenueState } from '../service-state.js'
import { roleIs, type Operator } from '../turnover/handoff.js'
import { admission, type Gate } from '../visitors/gate.js'
import type { ReadView } from '../storage/ledger.js'
import {
  computeBusPower, reliefAllocatedWatts, reliefCertified, reliefRemainingWatts,
  type PowerAllocation, type PowerRelief, type PowerRequest, type PowerRewire,
} from '../power/relief.js'

export function reliefView(relief: PowerRelief, allocations: Iterable<PowerAllocation>) {
  return {
    ...relief,
    certified: reliefCertified(relief),
    allocatedWatts: reliefAllocatedWatts(allocations, relief.id),
    remainingWatts: reliefRemainingWatts(relief, allocations),
    latestRecheck: relief.rechecks.at(-1) ?? null,
    currentApproval: relief.approvals.at(-1) ?? null,
  }
}

function eventPowerWindow(event: ScheduledEvent, minute: number): boolean {
  return event.setup.start <= minute && minute < event.publicHours.end
}

export function assembleBusPower(db: ReadView, agenda: Agenda, bus: ResourcePool, minute: number) {
  const now = clock(minute)
  const allEvents = [...db.list<ScheduledEvent>('events').values()]
  const events = allEvents.filter(event => agenda.zone(event.zoneId).powerBus === bus.id)
  const reliefs = [...db.list<PowerRelief>('powerReliefs').values()]
    .filter(item => item.busId === bus.id)
    .sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id))
  const allocations = [...db.list<PowerAllocation>('powerAllocations').values()]
    .filter(item => item.busId === bus.id)
    .sort((a, b) => a.grantedAt - b.grantedAt || textCompare(a.id, b.id))
  const requests = [...db.list<PowerRequest>('powerRequests').values()]
    .filter(item => item.busId === bus.id)
    .sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id))
  const rewires = [...db.list<PowerRewire>('powerRewires').values()]
    .filter(item => item.busId === bus.id)
    .sort((a, b) => a.minute - b.minute || textCompare(a.id, b.id))
  const power = computeBusPower({
    busId: bus.id, capacity: bus.capacity, minute: now,
    events, reliefs, allocations, requests,
  })
  return {
    version: db.version,
    busId: bus.id,
    bus: { id: bus.id, capacity: bus.capacity },
    capacity: bus.capacity,
    asOf: now,
    // Canonical power accounting.
    scheduledWatts: power.scheduledWatts,
    reductionWatts: power.reductionWatts,
    allocatedWatts: power.allocatedWatts,
    occupiedWatts: power.occupiedWatts,
    freeWatts: power.freeWatts,
    allocatableWatts: power.allocatableWatts,
    certifiedReliefs: power.certifiedReliefs,
    activeAllocations: power.activeAllocations,
    pendingRequests: power.pendingRequests,
    // Short aliases for dashboards and scripts.
    occupied: power.occupiedWatts,
    allocatable: power.allocatableWatts,
    free: power.freeWatts,
    reliefs: reliefs.map(relief => reliefView(relief, allocations)),
    allocations,
    requests,
    rewires,
    events: events.map(event => ({
      id: event.id, title: event.title, kind: event.kind, zoneId: event.zoneId,
      organizerId: event.organizerId, watts: event.watts, revision: event.revision,
      state: event.state, publicHours: event.publicHours,
      powerWindow: { start: event.setup.start, end: event.publicHours.end },
      inPowerWindow: eventPowerWindow(event, now),
    })),
  }
}

export function powerOverview(db: ReadView, agenda: Agenda, minute: number) {
  return agenda.site.powerBuses.map(bus => assembleBusPower(db, agenda, bus, minute))
}

const BOARD_ROLES: Operator['role'][] = ['facilities', 'electrical', 'inspector', 'logistics', 'gate']

export class PowerBoard {
  constructor(private readonly service: VenueState) {}

  bus(busId: string, actor: Operator, minute: number) {
    roleIs(actor, ...BOARD_ROLES)
    const id = identifier(busId, 'power bus')
    return this.service.ledger.read(db => {
      const bus = this.service.agenda.powerBus(id)
      return assembleBusPower(db, this.service.agenda, bus, clock(minute))
    })
  }

  allBuses(actor: Operator, minute: number) {
    roleIs(actor, ...BOARD_ROLES)
    return this.service.ledger.read(db => ({
      version: db.version, asOf: clock(minute),
      buses: powerOverview(db, this.service.agenda, clock(minute)),
    }))
  }

  request(requestId: string, actor: Operator, minute: number) {
    const id = identifier(requestId, 'power request id')
    return this.service.ledger.read(db => {
      const request = db.get<PowerRequest>('powerRequests', id)
      requireCondition(request, 'UNKNOWN_REQUEST', 'Power request does not exist', { requestId: id })
      const event = this.service.event(db, request.eventId)
      if (actor.role === 'organizer') this.service.requireOrganizer(actor, event)
      else roleIs(actor, ...BOARD_ROLES)
      const allocation = request.allocationId
        ? db.get<PowerAllocation>('powerAllocations', request.allocationId)
        : undefined
      return { version: db.version, asOf: clock(minute), request, allocation: allocation ?? null }
    })
  }

  relief(reliefId: string, actor: Operator, minute: number) {
    const id = identifier(reliefId, 'relief id')
    return this.service.ledger.read(db => {
      const relief = db.get<PowerRelief>('powerReliefs', id)
      requireCondition(relief, 'UNKNOWN_RELIEF', 'Power relief case does not exist', { reliefId: id })
      const event = this.service.event(db, relief.eventId)
      if (actor.role === 'organizer') {
        this.service.requireOrganizer(actor, event)
      } else {
        roleIs(actor, ...BOARD_ROLES)
      }
      const allocations = [...db.list<PowerAllocation>('powerAllocations').values()]
        .filter(item => item.reliefId === relief.id)
        .sort((a, b) => a.grantedAt - b.grantedAt || textCompare(a.id, b.id))
      const requests = [...db.list<PowerRequest>('powerRequests').values()]
        .filter(item => item.busId === relief.busId)
        .sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id))
      const gate = db.get<Gate>('gates', event.id)
      const previous = event.state === 'scheduled' ? this.service.predecessorBlock(db, event, clock(minute)) : null
      const admissionVerdict = gate ? admission(gate, event, previous, clock(minute)) : null
      const bus = this.service.agenda.powerBus(relief.busId)
      const busBoard = assembleBusPower(db, this.service.agenda, bus, clock(minute))
      const view = reliefView(relief, allocations)
      return {
        version: db.version, asOf: clock(minute),
        ...view,
        relief: view,
        event: { id: event.id, title: event.title, zoneId: event.zoneId, watts: event.watts, publicHours: event.publicHours },
        allocations,
        requests: requests.sort((a, b) => a.createdAt - b.createdAt || textCompare(a.id, b.id)),
        gate: gate ? { stage: gate.stage, holds: gate.holds, openedAt: gate.openedAt, closedAt: gate.closedAt } : null,
        admission: admissionVerdict,
        power: {
          busId: busBoard.busId, capacity: busBoard.capacity,
          occupiedWatts: busBoard.occupiedWatts, allocatableWatts: busBoard.allocatableWatts,
          allocatedWatts: busBoard.allocatedWatts, reductionWatts: busBoard.reductionWatts,
          freeWatts: busBoard.freeWatts,
        },
      }
    })
  }
}
