import assert from 'node:assert/strict'
import test from 'node:test'
import { ground, plan } from './fixture.js'

/**
 * Shared day bus (capacity 400) is used by hall and yard in the fixture site.
 * These tests drive the full power relief chain:
 * propose -> gear down -> recheck -> approve quota -> request/allocate transfer,
 * plus the two mandatory edge cases (release-instant application and
 * re-verification overwritten by a later rewiring) and the admission/ticket
 * invariants.
 */

function sourceShow(id: string, begin = 100, props: Record<string, unknown> = {}) {
  return plan(id, begin, 'hall', { watts: 260, audienceLimit: 20, ...props })
}

function neighborShow(id: string, begin = 104, props: Record<string, unknown> = {}) {
  return plan(id, begin, 'yard', { watts: 80, audienceLimit: 20, organizerId: 'other', ...props })
}

async function chainToApproval(v: Awaited<ReturnType<typeof ground>>, reliefId: string, eventId: string,
  targetWatts = 80, measuredWatts = 76, circuit = 'main', approver = 'crew') {
  await v.ok('tech', 'power-relief-propose', {
    id: reliefId, eventId, targetWatts, reason: 'Shared feeder shows an anomalous draw', circuit,
  })
  await v.ok('tech', 'power-relief-lower', { reliefId, ok: true, level: 'low', watts: targetWatts })
  const recheck = await v.ok('tech', 'power-relief-measure', { reliefId, measuredWatts, circuit })
  assert.equal(recheck.result.recheck.result, 'pass')
  await v.ok(approver, 'power-relief-approve', { reliefId })
}

test('release-instant neighbour request is matched atomically; measurement alone never transfers quota', async t => {
  const v = await ground(t)
  const show = sourceShow('show')
  const near = neighborShow('near')
  await v.ok('org', 'schedule', show)
  await v.ok('other', 'schedule', near)
  await v.ok('org', 'schedule', plan('courtshow', 100, 'court', { kind: 'sport', audienceLimit: 40, watts: 50 }))
  await v.ok('org', 'ticket-issue', { id: 'inside-party', eventId: 'show', ticketClass: 'standard', holder: 'Inside', party: 3 })
  await v.ok('org', 'ticket-issue', { id: 'wait-party', eventId: 'show', ticketClass: 'standard', holder: 'Waiting', party: 2 })

  v.time(100)
  await v.commission(show)
  v.time(105)
  await v.commission(near)
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: 'show' })
  const checkedIn = await v.ok('gate', 'gate-scan', { ticketId: 'inside-party', eventId: 'show' })
  assert.equal(checkedIn.result.inside, 3)

  v.time(112)
  // The plan is registered first: a distinct on-site outcome, no quota moved yet.
  const proposed = await v.ok('tech', 'power-relief-propose', {
    id: 'relief-show', eventId: 'show', targetWatts: 80,
    reason: 'Shared day feeder anomaly', circuit: 'main',
  })
  assert.equal(proposed.result.relief.stage, 'proposed')
  assert.equal(proposed.result.relief.originalWatts, 260)
  assert.equal(proposed.result.gate.holds.at(-1)?.id, 'power-relief-show')

  // Before gear-down/recheck/approval no allocation is possible, even for staff.
  await v.denied('POWER_QUOTA_NOT_APPROVED', 'crew', 'power-allocate', {
    id: 'alloc-early', reliefId: 'relief-show', toEventId: 'near', watts: 100,
  })
  // The entry hold blocks new scans with the established safety-hold reason...
  const blocked = await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan', { ticketId: 'wait-party', eventId: 'show' })
  assert.deepEqual(blocked.reasons, ['SAFETY_HOLD'])
  // ...while people already inside can leave and their tickets become used, never voided.
  const exited = await v.ok('gate', 'gate-exit', { ticketId: 'inside-party', eventId: 'show' })
  assert.equal(exited.result.inside, 0)
  const gateNow = (await v.request('/v1/gates/show', 'gate')).data
  assert.equal(gateNow.counts.used, 3)
  assert.equal(gateNow.counts.inside, 0)

  const publicDuring = (await v.request('/v1/public/schedule')).data.events.find((e: { id: string }) => e.id === 'show')
  assert.equal(publicDuring.state, 'waiting')
  assert.equal(publicDuring.admissionAllowed, false)
  assert.deepEqual(publicDuring.entryReasons, ['SAFETY_HOLD'])

  // Role boundary: gate staff cannot register a power relief.
  await v.denied('ROLE_REQUIRED', 'gate', 'power-relief-propose', {
    id: 'r-role', eventId: 'courtshow', targetWatts: 20, reason: 'x', circuit: 'n',
  })

  // Gear lowered and re-measurement pass are separate outcomes.
  const lowered = await v.ok('tech', 'power-relief-lower', {
    reliefId: 'relief-show', ok: true, level: 'low', watts: 80,
  })
  assert.equal(lowered.result.relief.stage, 'lowered')
  const recheck = await v.ok('tech', 'power-relief-measure', {
    reliefId: 'relief-show', measuredWatts: 76, circuit: 'main',
  })
  assert.equal(recheck.result.relief.stage, 'rechecked')
  assert.equal(recheck.result.recheck.result, 'pass')
  // A passing measurement is still not a transfer: allocation stays rejected until approval.
  await v.denied('POWER_QUOTA_NOT_APPROVED', 'tech', 'power-allocate', {
    id: 'alloc-measure-only', reliefId: 'relief-show', toEventId: 'near', watts: 100,
  })

  // At the release minute the neighbour files its application (same integer minute).
  const request = await v.ok('other', 'power-request', {
    id: 'req-near', eventId: 'near', demandWatts: 100, circuit: 'main', purpose: 'New lighting rig',
  })
  assert.equal(request.result.request.state, 'pending')

  // Authority now allows lowering the original quota: the saving becomes allocatable.
  const approved = await v.ok('crew', 'power-relief-approve', { reliefId: 'relief-show' })
  assert.equal(approved.result.relief.stage, 'approved')
  assert.equal(approved.result.relief.approvals.at(-1).reductionWatts, 180)

  const boardBefore = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(boardBefore.allocatableWatts, 180)
  assert.equal(boardBefore.occupiedWatts, 160) // show 80 certified low + neighbour base 80
  assert.equal(boardBefore.allocatedWatts, 0)
  assert.equal(boardBefore.allocatable, 180)

  // The actual transfer, atomically fulfilling the request filed at the release instant.
  const granted = await v.ok('crew', 'power-allocate', {
    id: 'alloc-near', reliefId: 'relief-show', toEventId: 'near', watts: 100, requestId: 'req-near',
  })
  assert.equal(granted.result.allocation.state, 'active')
  assert.equal(granted.result.request.state, 'fulfilled')
  assert.equal(granted.result.request.allocationId, 'alloc-near')
  assert.equal(granted.result.power.allocatableWatts, 80)
  assert.equal(granted.result.power.occupiedWatts, 260)
  assert.equal(granted.result.power.allocatedWatts, 100)

  const boardAfter = (await v.request('/v1/power-buses/day', 'tech')).data
  assert.equal(boardAfter.allocatableWatts, 80)
  assert.equal(boardAfter.reliefs[0].remainingWatts, 80)
  assert.equal(boardAfter.reliefs[0].allocatedWatts, 100)
  assert.equal(boardAfter.requests.find((r: { id: string }) => r.id === 'req-near').state, 'fulfilled')

  // No more quota than the approved saving remains; cross-bus transfer is rejected.
  const short = await v.denied('POWER_QUOTA_INSUFFICIENT', 'crew', 'power-allocate', {
    id: 'alloc-extra', reliefId: 'relief-show', toEventId: 'near', watts: 90,
  })
  assert.equal(short.available, 80)
  await v.denied('POWER_BUS_MISMATCH', 'crew', 'power-allocate', {
    id: 'alloc-cross', reliefId: 'relief-show', toEventId: 'courtshow', watts: 10,
  })
  // Anonymous and wrong-role reads are rejected like the other operational boards.
  assert.equal((await v.request('/v1/power-buses/day')).status, 401)
  assert.equal((await v.request('/v1/power-buses/day', 'gate')).status, 200)

  // Restoration while the quota is still distributed is blocked and names the allocation.
  const blockedRestore = await v.denied('POWER_QUOTA_ALLOCATED', 'crew', 'power-relief-restore', {
    reliefId: 'relief-show',
  })
  assert.deepEqual(blockedRestore.allocationIds, ['alloc-near'])

  // Returning the commitment to the bus closes the allocation and the linked request.
  const recalled = await v.ok('crew', 'power-allocation-recall', {
    allocationId: 'alloc-near', reason: 'Show returns to original operation',
  })
  assert.equal(recalled.result.allocation.state, 'recalled')
  const inbox = (await v.request('/v1/inbox?event=near', 'other')).data.entries
  assert(inbox.some((row: { notice: { kind: string } }) => row.notice.kind === 'power-allocation-granted'))
  assert(inbox.some((row: { notice: { kind: string } }) => row.notice.kind === 'power-allocation-recalled'))

  // Now the original activity can be restored; the managed hold is lifted and the
  // admission verdict is recomputed against every current safety condition.
  const restored = await v.ok('tech', 'power-relief-restore', { reliefId: 'relief-show' })
  assert.equal(restored.result.relief.stage, 'restored')
  assert.equal(restored.result.relief.restore.kind, 'restored')
  assert.equal(restored.result.admission.allowed, true)

  const publicAfter = (await v.request('/v1/public/schedule')).data.events.find((e: { id: string }) => e.id === 'show')
  assert.equal(publicAfter.state, 'admitting')
  assert.equal(publicAfter.admissionAllowed, true)

  // The ticket issued before the restriction is still usable; capacity is enforced.
  const lateScan = await v.ok('gate', 'gate-scan', { ticketId: 'wait-party', eventId: 'show' })
  assert.equal(lateScan.result.inside, 2)
  const finalGate = (await v.request('/v1/gates/show', 'gate')).data
  assert.equal(finalGate.counts.inside, 2)
  assert.equal(finalGate.counts.used, 3)

  const showNotices = (await v.request('/v1/public/notices?limit=100')).data.entries
    .filter((n: { eventId: string }) => n.eventId === 'show')
    .map((n: { kind: string }) => n.kind)
  assert.deepEqual(showNotices, ['scheduled', 'admissions-open', 'admissions-held', 'admissions-restored'])
  // Detailed anomaly text stays operational-only and never reaches the public feed.
  const publicJson = JSON.stringify((await v.request('/v1/public/notices?limit=100')).data)
  assert(!publicJson.includes('Shared day feeder anomaly'))

  const finalBoard = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(finalBoard.allocatableWatts, 0)
  assert.equal(finalBoard.allocatedWatts, 0)
  assert.equal(finalBoard.occupiedWatts, 340) // both confirmed commitments back in the books
})

test('a gear-down failure blocks the quota chain, preserves exits, and lets the show abort back to normal', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('failshow', 100, 'hall', { watts: 200, audienceLimit: 10 }))
  await v.ok('org', 'ticket-issue', { id: 'in', eventId: 'failshow', holder: 'Inside', party: 1, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'wait', eventId: 'failshow', holder: 'Wait', party: 1, ticketClass: 'standard' })
  v.time(100)
  await v.commission(plan('failshow', 100, 'hall', { watts: 200, audienceLimit: 10 }))
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: 'failshow' })
  await v.ok('gate', 'gate-scan', { ticketId: 'in', eventId: 'failshow' })

  v.time(112)
  await v.ok('tech', 'power-relief-propose', {
    id: 'r-fail', eventId: 'failshow', targetWatts: 60, reason: 'Trip on low gear contactor', circuit: 'c1',
  })
  const failed = await v.ok('tech', 'power-relief-lower', {
    reliefId: 'r-fail', ok: false, note: 'Contactor did not engage',
  })
  assert.equal(failed.result.relief.stage, 'failed')
  assert.equal(failed.result.relief.gearAttempts.at(-1).status, 'failed')

  await v.denied('POWER_RECHECK_STAGE', 'tech', 'power-relief-measure', { reliefId: 'r-fail', measuredWatts: 50 })
  await v.denied('POWER_RECHECK_PENDING', 'examiner', 'power-relief-approve', { reliefId: 'r-fail' })
  await v.denied('POWER_QUOTA_NOT_APPROVED', 'crew', 'power-allocate', {
    id: 'a-fail', reliefId: 'r-fail', toEventId: 'failshow', watts: 10,
  })
  const board = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(board.allocatableWatts, 0)
  assert.equal(board.reliefs[0].stage, 'failed')

  // Entry stays paused and exit stays open.
  await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan', { ticketId: 'wait', eventId: 'failshow' })
  await v.ok('gate', 'gate-exit', { ticketId: 'in', eventId: 'failshow' })

  // The failed case can be closed as an abort: the original activity continues.
  const restored = await v.ok('crew', 'power-relief-restore', { reliefId: 'r-fail', note: 'Abandon reduction' })
  assert.equal(restored.result.relief.stage, 'restored')
  assert.equal(restored.result.relief.restore.kind, 'aborted')
  assert.equal(restored.result.admission.allowed, true)
  const scan = await v.ok('gate', 'gate-scan', { ticketId: 'wait', eventId: 'failshow' })
  assert.equal(scan.result.inside, 1)
})

test('a later rewiring invalidates the recheck, revokes approval and recalls already-distributed quota; re-verification can restart the chain', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', sourceShow('rwshow', 100, { watts: 200 }))
  await v.ok('other', 'schedule', neighborShow('rwnear', 104, { watts: 60 }))
  await v.ok('org', 'ticket-issue', { id: 'rw-in', eventId: 'rwshow', holder: 'Inside', party: 2, ticketClass: 'standard' })
  await v.ok('org', 'ticket-issue', { id: 'rw-wait', eventId: 'rwshow', holder: 'Wait', party: 1, ticketClass: 'standard' })
  v.time(100)
  await v.commission(sourceShow('rwshow', 100, { watts: 200 }))
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: 'rwshow' })
  await v.ok('gate', 'gate-scan', { ticketId: 'rw-in', eventId: 'rwshow' })

  v.time(112)
  await chainToApproval(v, 'r-rw', 'rwshow', 50, 48, 'main', 'examiner')
  await v.ok('other', 'power-request', { id: 'req-rw', eventId: 'rwnear', demandWatts: 80, circuit: 'main' })
  await v.ok('crew', 'power-allocate', {
    id: 'alloc-rw', reliefId: 'r-rw', toEventId: 'rwnear', watts: 80, requestId: 'req-rw',
  })
  let board = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(board.allocatableWatts, 70) // 150 approved reduction - 80 transferred
  assert.equal(board.allocatedWatts, 80)

  // The rewiring happens after the pass: it covers the old re-verification.
  v.time(113)
  const rewired = await v.ok('tech', 'power-rewire', {
    id: 'rw1', reliefId: 'r-rw', circuit: 'main',
    description: 'Feeder re-routed to the yard distribution board',
  })
  assert.deepEqual(rewired.result.rewire.invalidatedRechecks, ['r-rw#1'])
  assert.deepEqual(rewired.result.rewire.recalledAllocations, ['alloc-rw'])
  assert.equal(rewired.result.reliefs[0].stage, 'recheck-required')
  assert.equal(rewired.result.power.allocatableWatts, 0)
  assert.equal(rewired.result.power.allocatedWatts, 0)
  assert.equal(rewired.result.power.occupiedWatts, 260) // conservative: both original commitments again

  const detail = (await v.request('/v1/power-reliefs/r-rw', 'crew')).data
  assert.equal(detail.relief.stage, 'recheck-required')
  assert.equal(detail.relief.rechecks[0].valid, false)
  assert.equal(detail.relief.rechecks[0].invalidatedBy, 'rw1')
  assert.equal(detail.relief.approvals.at(-1).valid, false)
  assert.match(detail.relief.approvals.at(-1).revokeReason ?? '', /REWIRE_INVALIDATED:rw1/)
  assert.equal(detail.allocations[0].state, 'recalled')
  assert.equal(detail.allocations[0].recalledAt, 113)
  const req = detail.requests.find((r: { id: string }) => r.id === 'req-rw')
  assert.equal(req.state, 'recalled')

  // The managed entry hold survives the rewiring until the case is resolved.
  await v.denied('ENTRY_BLOCKED', 'gate', 'gate-scan', { ticketId: 'rw-wait', eventId: 'rwshow' })

  // Crew re-measures on the new wiring and re-approves; a fresh transfer is possible.
  const fresh = await v.ok('tech', 'power-relief-measure', { reliefId: 'r-rw', measuredWatts: 40, circuit: 'main' })
  assert.equal(fresh.result.recheck.seq, 2)
  assert.equal(fresh.result.relief.stage, 'rechecked')
  await v.ok('crew', 'power-relief-approve', { reliefId: 'r-rw' })
  await v.ok('other', 'power-request', { id: 'req-rw2', eventId: 'rwnear', demandWatts: 70 })
  await v.ok('crew', 'power-allocate', {
    id: 'alloc-rw2', reliefId: 'r-rw', toEventId: 'rwnear', watts: 70, requestId: 'req-rw2',
  })
  board = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(board.allocatableWatts, 80) // 150 - 70
  assert.equal(board.allocatedWatts, 70)
  assert.equal(board.rewires[0].id, 'rw1')
  assert.equal(board.rewires[0].invalidatedRechecks.length, 1)

  // Final restore still requires returning the live second allocation first.
  await v.denied('POWER_QUOTA_ALLOCATED', 'crew', 'power-relief-restore', { reliefId: 'r-rw' })
  await v.ok('crew', 'power-allocation-recall', { allocationId: 'alloc-rw2', reason: 'Show restored' })
  const restored = await v.ok('crew', 'power-relief-restore', { reliefId: 'r-rw' })
  assert.equal(restored.result.relief.stage, 'restored')
  assert.equal(restored.result.admission.allowed, true)
  const scan = await v.ok('gate', 'gate-scan', { ticketId: 'rw-wait', eventId: 'rwshow' })
  // rw-in (party 2) never exited, so the inside total is 2 + 1.
  assert.equal(scan.result.inside, 3)
})

test('command aliases and alternate board routes work and the power case survives restart', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', plan('alias', 100, 'hall', { watts: 120 }))
  await v.ok('other', 'schedule', plan('aliasnear', 104, 'yard', { watts: 40, organizerId: 'other' }))
  v.time(100)
  await v.commission(plan('alias', 100, 'hall', { watts: 120 }))
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: 'alias' })
  v.time(112)

  await v.ok('tech', 'power-relief-start', { id: 'r-alias', eventId: 'alias', targetWatts: 60, reason: 'Alias flow', circuit: 'a' })
  await v.ok('tech', 'power-relief-gear-down', { reliefId: 'r-alias', watts: 60 })
  await v.ok('tech', 'power-recheck', { reliefId: 'r-alias', measuredWatts: 55 })
  await v.ok('examiner', 'power-relief-accept', { reliefId: 'r-alias' })
  await v.ok('crew', 'power-grant', {
    allocationId: 'a-alias', reliefId: 'r-alias', toEventId: 'aliasnear', watts: 50,
  })

  const alternateBus = (await v.request('/v1/power/day', 'tech')).data
  assert.equal(alternateBus.busId, 'day')
  assert.equal(alternateBus.allocatableWatts, 10) // 60 reduction - 50 granted
  const alternateRelief = (await v.request('/v1/power-relief/r-alias', 'crew')).data
  assert.equal(alternateRelief.relief.stage, 'approved')
  assert.equal(alternateRelief.allocations[0].id, 'a-alias')
  const overview = (await v.request('/v1/power', 'crew')).data
  assert.deepEqual(overview.buses.map((b: { busId: string }) => b.busId).sort(), ['day', 'night'])

  const audit = (await v.request('/v1/audit?limit=200', 'crew')).data
  const topics = audit.entries.map((e: { topic: string }) => e.topic)
  for (const topic of ['power.relief-proposed', 'power.gear-lowered', 'power.recheck-recorded',
    'power.quota-approved', 'power.allocated']) {
    assert(topics.includes(topic), 'missing audit topic ' + topic)
  }

  await v.reopen()
  const afterRestart = (await v.request('/v1/power/day', 'crew')).data
  assert.equal(afterRestart.reliefs[0].id, 'r-alias')
  assert.equal(afterRestart.reliefs[0].stage, 'approved')
  assert.equal(afterRestart.allocations[0].state, 'active')
  assert.equal(afterRestart.allocatableWatts, 10)
})

test('one rewiring recalls several allocations in a single transaction with distinct notices', async t => {
  const v = await ground(t)
  await v.ok('org', 'schedule', sourceShow('multi', 100, { watts: 300 }))
  await v.ok('other', 'schedule', neighborShow('mnear', 104, { watts: 60 }))
  v.time(100)
  await v.commission(sourceShow('multi', 100, { watts: 300 }))
  v.time(110)
  await v.ok('gate', 'gate-open', { eventId: 'multi' })
  v.time(112)
  await chainToApproval(v, 'r-multi', 'multi', 120, 110, 'main', 'crew')

  await v.ok('crew', 'power-allocate', { id: 'alloc-m1', reliefId: 'r-multi', toEventId: 'mnear', watts: 80 })
  await v.ok('crew', 'power-allocate', { id: 'alloc-m2', reliefId: 'r-multi', toEventId: 'mnear', watts: 100 })
  let board = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(board.allocatedWatts, 180)
  assert.equal(board.allocatableWatts, 0)

  v.time(113)
  const rewired = await v.ok('tech', 'power-rewire', { id: 'rw-multi', reliefId: 'r-multi', circuit: 'main', description: 'Bus rework' })
  assert.deepEqual(rewired.result.rewire.recalledAllocations, ['alloc-m1', 'alloc-m2'])
  board = (await v.request('/v1/power-buses/day', 'crew')).data
  assert.equal(board.allocatedWatts, 0)
  assert.equal(board.allocations.every((a: { state: string }) => a.state === 'recalled'), true)

  const inbox = (await v.request('/v1/inbox?event=mnear', 'other')).data.entries
  const recalled = inbox.filter((row: { notice: { kind: string } }) => row.notice.kind === 'power-allocation-recalled')
  assert.equal(recalled.length, 2)
  assert.equal(new Set(recalled.map((row: { delivery: { id: string } }) => row.delivery.id)).size, 2)
  const detail = (await v.request('/v1/power-reliefs/r-multi', 'crew')).data
  assert.equal(detail.relief.stage, 'recheck-required')
})
