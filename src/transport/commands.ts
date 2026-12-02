import { BusinessError, identifier, quantity, requireCondition } from '../domain.js'
import { Bookings } from '../planning/bookings.js'
import { TurnoverDesk } from '../turnover/desk.js'
import { CommissioningDesk } from '../turnover/commissioning.js'
import { DockDesk } from '../operations/dock-desk.js'
import { AdmissionDesk } from '../visitors/admission-desk.js'
import { ControlBoard } from '../operations/control-board.js'
import { PowerDesk } from '../operations/power-desk.js'
import { PowerBoard } from '../operations/power-board.js'
import { steps } from '../turnover/handoff.js'
import { type Action, VenueState } from '../service-state.js'
import { eventProposal, fields, fitoutReport, freightInput, integer, known, option, string, ticketInput } from './input.js'
import {
  parseAllocate, parseApprove, parseCancelRequest, parseGear, parsePropose, parseRecall,
  parseRequest, parseRecheck, parseRestore, parseRewire,
} from './power-input.js'

type Handler = (action: Action, raw: unknown) => unknown

export interface IncomingAction {
  body: unknown
  actor: Action['actor']
  minute: number
}

export class CommandRouter {
  private readonly commands: ReadonlyMap<string, Handler>
  readonly board: ControlBoard
  readonly powerBoard: PowerBoard

  constructor(state: VenueState) {
    const agenda = new Bookings(state)
    const turnover = new TurnoverDesk(state)
    const freight = new DockDesk(state)
    const fitout = new CommissioningDesk(state)
    const admissions = new AdmissionDesk(state)
    const power = new PowerDesk(state)
    const board = this.board = new ControlBoard(state)
    this.powerBoard = new PowerBoard(state)
    const commands = new Map<string, Handler>()
    const register = (types: readonly string[], handler: Handler) => {
      for (const type of types) commands.set(type, handler)
    }
    this.commands = commands
    register(['schedule'], (action, raw) => agenda.schedule(action, eventProposal(raw)))
    register(['revise'], (action, raw) => {
      const data = known(fields(raw), ['proposal', 'revision', 'reason'])
      return agenda.revise(action, eventProposal(data.proposal), integer(data, 'revision'), string(data, 'reason'))
    })
    register(['cancel'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'revision', 'reason'])
      return agenda.cancel(action, string(data, 'eventId'), integer(data, 'revision'), string(data, 'reason'))
    })
    register(['close-zone'], (action, raw) => {
      const data = known(fields(raw), ['id', 'zoneId', 'start', 'end', 'reason'])
      return agenda.closeZone(action, {
        id: string(data, 'id'), zoneId: string(data, 'zoneId'),
        start: integer(data, 'start'), end: integer(data, 'end'), reason: string(data, 'reason'),
      })
    })
    register(['handoff-start'], (action, raw) => {
      const data = known(fields(raw), ['eventId'])
      return turnover.start(action, string(data, 'eventId'))
    })
    register(['handoff-sign'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'step', 'receipt'])
      return turnover.sign(action, string(data, 'eventId'), option(data, 'step', steps), string(data, 'receipt'))
    })
    register(['handoff-block'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'obstructionId', 'description'])
      return turnover.block(action, string(data, 'eventId'), string(data, 'obstructionId'), string(data, 'description'))
    })
    register(['handoff-resolve'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'obstructionId'])
      return turnover.resolve(action, string(data, 'eventId'), string(data, 'obstructionId'))
    })
    register(['handoff-release'], (action, raw) => {
      const data = known(fields(raw), ['eventId'])
      return turnover.complete(action, string(data, 'eventId'))
    })
    register(['fitout-start'], (action, raw) => {
      const data = known(fields(raw), ['eventId'])
      return fitout.start(action, string(data, 'eventId'))
    })
    register(['fitout-measure'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'report'])
      return fitout.measure(action, string(data, 'eventId'), fitoutReport(data.report))
    })
    register(['fitout-accept'], (action, raw) => {
      const data = known(fields(raw), ['eventId'])
      return fitout.accept(action, string(data, 'eventId'))
    })
    register(['dock-reserve'], (action, raw) => freight.reserve(action, freightInput(raw)))
    register(['dock-withdraw'], (action, raw) => {
      const data = known(fields(raw), ['bookingId', 'reason'])
      return freight.withdraw(action, string(data, 'bookingId'), string(data, 'reason'))
    })
    register(['dock-arrive'], (action, raw) => {
      const data = known(fields(raw), ['bookingId', 'vehicle'])
      return freight.arrive(action, string(data, 'bookingId'), string(data, 'vehicle'))
    })
    register(['dock-depart'], (action, raw) => {
      const data = known(fields(raw), ['bookingId', 'dockId'])
      return freight.depart(action, string(data, 'bookingId'), string(data, 'dockId'))
    })
    register(['dock-expire'], (action, raw) => {
      known(fields(raw), [])
      return freight.expire(action)
    })
    register(['ticket-issue'], (action, raw) => admissions.issue(action, ticketInput(raw)))
    register(['ticket-void'], (action, raw) => {
      const data = known(fields(raw), ['ticketId', 'reason'])
      return admissions.void(action, string(data, 'ticketId'), string(data, 'reason'))
    })
    register(['gate-open'], (action, raw) => {
      const data = known(fields(raw), ['eventId'])
      return admissions.open(action, string(data, 'eventId'))
    })
    register(['gate-close'], (action, raw) => {
      const data = known(fields(raw), ['eventId'])
      return admissions.close(action, string(data, 'eventId'))
    })
    register(['gate-hold'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'holdId', 'reason'])
      return admissions.hold(action, string(data, 'eventId'), string(data, 'holdId'), string(data, 'reason'))
    })
    register(['gate-lift'], (action, raw) => {
      const data = known(fields(raw), ['eventId', 'holdId'])
      return admissions.lift(action, string(data, 'eventId'), string(data, 'holdId'))
    })
    register(['gate-scan'], (action, raw) => {
      const data = known(fields(raw), ['ticketId', 'eventId'])
      return admissions.scan(action, string(data, 'ticketId'), string(data, 'eventId'))
    })
    register(['gate-exit'], (action, raw) => {
      const data = known(fields(raw), ['ticketId', 'eventId'])
      return admissions.exit(action, string(data, 'ticketId'), string(data, 'eventId'))
    })
    register(['notice-acknowledge'], (action, raw) => {
      const data = known(fields(raw), ['deliveryId'])
      return board.acknowledge(action, string(data, 'deliveryId'))
    })

    // -- Shared power-line load relief and quota transfer -------------------
    register(['power-relief-propose', 'power-relief-start', 'power-reduction-propose',
      'power-load-relief', 'relief-propose', 'power-shed-propose', 'power-shed-start',
      'load-shed-propose', 'load-reduction', 'power-relief-create', 'power-relief-register'],
      (action, raw) => power.propose(action, parsePropose(raw)))
    register(['power-relief-lower', 'power-relief-gear-down', 'power-gear-down',
      'power-load-lower', 'relief-lower', 'power-shed-lower', 'load-shed-lower', 'power-lower',
      'power-relief-lower-gear', 'power-low-gear', 'power-set-low-gear'],
      (action, raw) => power.gear(action, parseGear(raw)))
    register(['power-relief-measure', 'power-relief-recheck', 'power-recheck',
      'power-relief-verify', 'power-reverify', 'power-shed-measure', 'power-shed-recheck',
      'load-shed-measure', 'power-relief-retest'],
      (action, raw) => power.recheck(action, parseRecheck(raw)))
    register(['power-relief-approve', 'power-relief-accept', 'power-relief-confirm',
      'power-quota-approve', 'power-shed-approve', 'load-shed-approve',
      'power-relief-release', 'power-quota-release', 'power-reduction-approve'],
      (action, raw) => power.approve(action, parseApprove(raw)))
    register(['power-request', 'power-apply', 'power-resource-request', 'power-demand',
      'power-application', 'power-resource-apply'],
      (action, raw) => power.request(action, parseRequest(raw)))
    register(['power-request-cancel', 'power-request-withdraw', 'power-application-cancel'],
      (action, raw) => power.cancelRequest(action, parseCancelRequest(raw)))
    register(['power-allocate', 'power-grant', 'power-transfer', 'power-quota-transfer',
      'power-assign', 'power-allocation', 'power-quota-grant'],
      (action, raw) => power.allocate(action, parseAllocate(raw)))
    register(['power-allocation-recall', 'power-allocation-revoke', 'power-allocation-return',
      'power-quota-return', 'power-transfer-revoke', 'power-grant-revoke'],
      (action, raw) => power.recall(action, parseRecall(raw)))
    register(['power-rewire', 'line-rewire', 'power-line-rewire', 'circuit-rewire',
      'power-reconnect', 'power-rewiring', 'line-rewiring', 'power-line-change', 'line-change'],
      (action, raw) => power.rewire(action, parseRewire(raw)))
    register(['power-relief-restore', 'power-restore', 'power-relief-recover', 'power-load-restore',
      'power-shed-restore', 'load-shed-restore', 'power-relief-resume', 'power-resume-load'],
      (action, raw) => power.restore(action, parseRestore(raw)))
  }

  dispatch(incoming: IncomingAction) {
    const body = known(fields(incoming.body), ['commandId', 'expectedVersion', 'type', 'data'])
    const type = string(body, 'type')
    const commandId = identifier(string(body, 'commandId'))
    const expectedVersion = body.expectedVersion === undefined ? undefined
      : quantity(integer(body, 'expectedVersion'), 'expectedVersion', 0, Number.MAX_SAFE_INTEGER)
    const handler = this.commands.get(type)
    if (!handler) throw new BusinessError('UNKNOWN_COMMAND', 'Command is not supported')
    requireCondition(body.data !== undefined, 'INVALID_BODY', 'data is required')
    return handler({ actor: incoming.actor, envelope: { commandId, expectedVersion }, minute: incoming.minute }, body.data)
  }
}

