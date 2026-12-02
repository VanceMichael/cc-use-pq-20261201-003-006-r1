import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startService } from '../src/main.js'
import type { EventProposal, Site } from '../src/planning/agenda.js'
import type { Credential } from '../src/transport/input.js'

// Two neighbouring halls share one power line (bus 'line-a', capacity 500 W).
const site: Site = {
  zones: [
    { id: 'main-hall', name: 'Main Hall', kind: 'hall', personLimit: 200, dock: 'dock', crewPool: 'crew', powerBus: 'line-a' },
    { id: 'annex-hall', name: 'Annex Hall', kind: 'hall', personLimit: 120, dock: 'dock', crewPool: 'crew', powerBus: 'line-a' },
  ],
  docks: [{ id: 'dock', capacity: 2 }],
  crewPools: [{ id: 'crew', capacity: 8 }],
  powerBuses: [{ id: 'line-a', capacity: 500 }],
}

const credentials = (['organizer', 'logistics', 'facilities', 'electrical', 'inspector', 'gate'] as const)
  .map((role): Credential => ({ id: role, role, token: randomBytes(32).toString('hex') }))
const tokens = new Map(credentials.map(item => [item.id, item.token]))
const directory = await mkdtemp(join(tmpdir(), 'venue-power-'))
let now = 100
let counter = 0
const options = {
  database: join(directory, 'venue.sqlite'), credentials, site, host: '127.0.0.1', port: 0,
  currentMinute: () => now,
}
let service: Awaited<ReturnType<typeof startService>> | undefined

function proposal(id: string, zoneId: string, begin: number, watts: number, audienceLimit = 80): EventProposal {
  return {
    id, title: id === 'gala' ? 'Opening Gala' : 'Annex Equipment Fair', kind: 'concert',
    zoneId, organizerId: 'organizer',
    setup: { start: begin, end: begin + 10 },
    publicHours: { start: begin + 10, end: begin + 20 },
    teardown: { start: begin + 20, end: begin + 25 },
    audienceLimit, crew: 4, watts,
  }
}

async function request(path: string, actor?: string, body?: unknown) {
  assert(service)
  const headers: Record<string, string> = {}
  if (actor) headers.authorization = 'Bearer ' + tokens.get(actor)
  if (body) headers['content-type'] = 'application/json'
  const result = await fetch('http://127.0.0.1:' + service.port + path, {
    method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined,
  })
  return { status: result.status, body: await result.json() }
}

async function send(actor: string, type: string, data: object, expected = 200, commandId = 'power' + ++counter) {
  const r = await request('/v1/commands', actor, { commandId, type, data })
  assert.equal(r.status, expected, JSON.stringify(r.body))
  return r.body
}

async function board() {
  return (await request('/v1/power-buses/line-a', 'facilities')).body
}

try {
  service = await startService(options)

  // Before opening: equipment demand and seating were confirmed and schedules pass
  // the shared-bus peak check (300 W gala + 120 W annex = 420 W <= 500 W).
  await send('organizer', 'schedule', proposal('gala', 'main-hall', 100, 300, 120))
  await send('organizer', 'schedule', proposal('annex', 'annex-hall', 104, 120, 80))
  await send('organizer', 'ticket-issue', { id: 'group', eventId: 'gala', ticketClass: 'standard', holder: 'Group', party: 5 })
  await send('organizer', 'ticket-issue', { id: 'late', eventId: 'gala', ticketClass: 'standard', holder: 'Late party', party: 2 })

  now = 100
  await send('facilities', 'fitout-start', { eventId: 'gala' })
  await send('electrical', 'fitout-measure', { eventId: 'gala', report: { type: 'power', measuredWatts: 299, circuit: 'feeder-main' } })
  await send('facilities', 'fitout-measure', { eventId: 'gala', report: { type: 'layout', installedPlaces: 120, reference: 'Seating map' } })
  await send('inspector', 'fitout-measure', { eventId: 'gala', report: { type: 'egress', clear: true, inspection: 'Aisles clear' } })
  await send('inspector', 'fitout-accept', { eventId: 'gala' })
  now = 110
  await send('gate', 'gate-open', { eventId: 'gala' })
  await send('gate', 'gate-scan', { eventId: 'gala', ticketId: 'group' })

  // ---- Line anomaly during the open show: register the four distinct outcomes.
  now = 112
  const plan = await send('electrical', 'power-relief-propose', {
    id: 'relief-gala', eventId: 'gala', targetWatts: 120, circuit: 'feeder-main',
    reason: 'Measured anomaly on the shared feeder',
  })
  assert.equal(plan.result.relief.stage, 'proposed')
  const publicHeld = (await request('/v1/public/schedule')).body.events.find((e: { id: string }) => e.id === 'gala')
  assert.equal(publicHeld.state, 'waiting')
  const blocked = await send('gate', 'gate-scan', { eventId: 'gala', ticketId: 'late' }, 409)
  assert.equal(blocked.error.code, 'ENTRY_BLOCKED')
  assert.deepEqual(blocked.error.detail.reasons, ['SAFETY_HOLD'])
  // People already inside keep leaving normally.
  const exit = await send('gate', 'gate-exit', { eventId: 'gala', ticketId: 'group' })
  assert.equal(exit.result.inside, 0)
  console.log('降载方案已登记，入口暂停新入场，已在场观众可正常离场。')

  await send('electrical', 'power-relief-lower', { reliefId: 'relief-gala', ok: true, level: 'low', watts: 120 })
  const recheck = await send('electrical', 'power-relief-measure', {
    reliefId: 'relief-gala', measuredWatts: 118, circuit: 'feeder-main',
  })
  assert.equal(recheck.result.recheck.result, 'pass')
  console.log('设备已降到低档，复测通过（118 W <= 120 W 目标）。')

  // ---- Scenario 1: the annex applies at the exact release minute.
  await send('organizer', 'power-request', {
    id: 'req-annex-1', eventId: 'annex', demandWatts: 150, circuit: 'feeder-main', purpose: 'New lighting equipment',
  })
  const approved = await send('inspector', 'power-relief-approve', { reliefId: 'relief-gala' })
  assert.equal(approved.result.relief.stage, 'approved')
  let power = await board()
  assert.equal(power.allocatableWatts, 180) // 300 - 120 officially removed from the gala quota
  assert.equal(power.occupiedWatts, 240)    // gala low 120 + annex base 120
  assert.equal(power.allocatedWatts, 0)
  console.log('原额度降低已批准：母线可分配 180 W，仍被占用 240 W。')

  const granted = await send('facilities', 'power-allocate', {
    id: 'alloc-annex-1', reliefId: 'relief-gala', toEventId: 'annex', watts: 150, requestId: 'req-annex-1',
  })
  assert.equal(granted.result.request.state, 'fulfilled')
  power = await board()
  assert.equal(power.allocatableWatts, 30)
  assert.equal(power.allocatedWatts, 150)
  assert.equal(power.occupiedWatts, 390)
  console.log('释放瞬间的邻场申请已原子匹配：转交 150 W，剩余可分配 30 W。')

  // A measurement-only claim before approval would have been rejected (demonstrated
  // in tests/power-relief.test.ts); here the transfer is the only commitment move.

  // ---- Scenario 2: a later rewiring overrides the re-verification.
  now = 115
  const rewired = await send('electrical', 'power-rewire', {
    id: 'rewire-1', reliefId: 'relief-gala', circuit: 'feeder-main',
    description: 'Feeder re-routed while connecting the annex distribution board',
  })
  assert.deepEqual(rewired.result.rewire.invalidatedRechecks, ['relief-gala#1'])
  assert.deepEqual(rewired.result.rewire.recalledAllocations, ['alloc-annex-1'])
  power = await board()
  assert.equal(power.allocatableWatts, 0)
  assert.equal(power.allocatedWatts, 0)
  assert.equal(power.occupiedWatts, 420) // the reduction can no longer be counted
  const detail = (await request('/v1/power-relief/relief-gala', 'facilities')).body
  assert.equal(detail.relief.stage, 'recheck-required')
  assert.equal(detail.relief.rechecks[0].valid, false)
  assert.equal(detail.allocations[0].state, 'recalled')
  console.log('随后改接线路覆盖了复验数据：批准失效、已分给邻场的 150 W 被收回。')

  // Re-verify on the new wiring and restart the transfer chain.
  await send('electrical', 'power-relief-measure', { reliefId: 'relief-gala', measuredWatts: 110, circuit: 'feeder-main' })
  await send('facilities', 'power-relief-approve', { reliefId: 'relief-gala' })
  await send('organizer', 'power-request', { id: 'req-annex-2', eventId: 'annex', demandWatts: 120 })
  await send('facilities', 'power-allocate', {
    id: 'alloc-annex-2', reliefId: 'relief-gala', toEventId: 'annex', watts: 120, requestId: 'req-annex-2',
  })
  power = await board()
  assert.equal(power.allocatableWatts, 60)
  assert.equal(power.allocatedWatts, 120)
  console.log('新线路复测通过并重新批准，邻场重新获得 120 W 承诺。')

  // ---- Restore the original gala activity: return the distributed quota first.
  const blockedRestore = await send('facilities', 'power-relief-restore', { reliefId: 'relief-gala' }, 409)
  assert.equal(blockedRestore.error.code, 'POWER_QUOTA_ALLOCATED')
  assert.deepEqual(blockedRestore.error.detail.allocationIds, ['alloc-annex-2'])
  await send('facilities', 'power-allocation-recall', { allocationId: 'alloc-annex-2', reason: 'Gala restores original load' })
  const restored = await send('electrical', 'power-relief-restore', { reliefId: 'relief-gala' })
  assert.equal(restored.result.relief.stage, 'restored')
  assert.equal(restored.result.admission.allowed, true)
  const resumed = await send('gate', 'gate-scan', { eventId: 'gala', ticketId: 'late' })
  assert.equal(resumed.result.inside, 2)
  const publicResumed = (await request('/v1/public/schedule')).body.events.find((e: { id: string }) => e.id === 'gala')
  assert.equal(publicResumed.state, 'admitting')
  console.log('原活动恢复：额度先行收回，入口按当前安全条件与容量恢复放行，原票仍然有效。')

  // Durability across restart.
  await service.stop()
  service = await startService(options)
  const persisted = await request('/v1/power-buses/line-a', 'facilities')
  assert.equal(persisted.body.reliefs[0].stage, 'restored')
  assert.equal(persisted.body.allocations[0].state, 'recalled')
  console.log('重启后降载、复测、改接、转交与恢复记录均保留。')
  console.log('Power relief acceptance scenario passed.')
} finally {
  await service?.stop()
  await rm(directory, { recursive: true, force: true })
}
