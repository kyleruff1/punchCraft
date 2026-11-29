/**
 * Each call checked by name.
 *
 * A round's calls used to be counted: "78 of 78". A round could send the
 * wrong 78 — a call twice and another never — and pass. The manifest now
 * lists every call the plan holds (slot, and when it is sent), the runner
 * logs each dispatch with the plan's own slot and time, and each call it
 * drops with why. So a planned call is matched, skipped or missing.
 *
 * The clock in these fixtures: round 1 opens at 10:00:00; its plan holds
 * three calls, sent 2.6 s, 6.6 s and 10.6 s into it.
 */
import { CALLS_MISSING_DEVICE_LIMIT, matchCallsByName, verify } from '../verify-first-round.mjs'

const NL = String.fromCharCode(10)
const HASH = 'p1:0badf00d'
const CALLS = [
  { slot: 'call/1-2', dispatchAtMs: 2_602, firstNodeMs: 4_000 },
  { slot: 'call/1-2', dispatchAtMs: 6_602, firstNodeMs: 8_000 },
  { slot: 'call/1-1-2', dispatchAtMs: 10_602.5, firstNodeMs: 12_000 },
]

/** A log line, as a device writes it, or the PC under its own process name. */
const at = (ms) => {
  const s = Math.floor(ms / 1000)
  return `10:00:${String(s).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`
}
const record = (tag) => (ms, code, fields, message = 'message') => {
  const show = (v) => (typeof v === 'string' ? `'${v}'` : String(v))
  const line = (body) => `11-28 ${at(ms)} I/${tag}( 8286): ${body}`
  const [first, ...rest] = Object.entries(fields)
  return [line(`'[INFO] ${code}', '${message}', { ${first[0]}: ${show(first[1])},`), ...rest.map(([k, v]) => line(`  ${k}: ${show(v)},`)), line('}')].join(NL)
}

const MANIFEST = {
  formatVersion: 2,
  workoutId: 'named',
  workoutName: 'Named',
  bpm: 120,
  identity: { workoutId: 'named', revision: 1, timelineHash: 'v2:abcd' },
  rounds: [{ roundIndex: 0, workDurationMs: 30_000, restAfterMs: 0, coachEvents: [], expectedCallBars: CALLS.length, calls: CALLS, planHash: HASH, rest: null }],
}

/**
 * Round 1 with its plan record and the calls given, sent as planned.
 *
 * @param {object} [o]
 * @param {'device' | 'pc'} [o.on]
 * @param {typeof CALLS} [o.sent]
 * @param {{ slot: string, dispatchAtMs: number }[]} [o.skipped]
 * @param {string | null} [o.planHash] null: a build from before the plan record
 */
const capture = ({ on = 'device', sent = CALLS, skipped = [], planHash = HASH } = {}) => {
  const rec = record(on === 'pc' ? 'PunchCraftWeb' : 'ReactNativeJS')
  return (
    [
      rec(0, 'workout.timeline.provenance', { workout: 'named', timelineHash: 'v2:abcd', path: 'click' }),
      rec(1_000, 'workout.round.boundary', { transition: 'work-entered', roundIndex: 0, workElapsedMs: 0 }),
      ...(planHash === null ? [] : [rec(1_000, 'workout.round.plan', { roundIndex: 0, vocabulary: 'numbers', leadIns: 0, calls: CALLS.length, planHash })]),
      ...sent.map((c) => rec(1_000 + Math.round(c.dispatchAtMs), 'workout.clickScript.dispatch', { kind: 'call', slot: c.slot, dispatchAtMs: c.dispatchAtMs, lateMs: 20 })),
      ...skipped.map((c) => rec(1_000 + Math.round(c.dispatchAtMs) + 300, 'workout.clickScript.skipped', { kind: 'call', slot: c.slot, dispatchAtMs: c.dispatchAtMs, reason: 'window-passed' })),
      rec(31_000, 'workout.round.boundary', { transition: 'completed', roundIndex: 0, workElapsedMs: 30_000 }),
      '',
    ].join(NL)
  )
}
const judged = (o) => verify(MANIFEST, capture(o)).health

describe('matchCallsByName', () => {
  it('matches each planned call to the dispatch with its slot and time, in any order', () => {
    const sent = [CALLS[1], CALLS[0], CALLS[2]]
    expect(matchCallsByName(CALLS, sent, [])).toEqual({ planned: 3, matched: 3, skipped: [], missing: [], extra: [] })
  })

  it('takes a logged time within a millisecond for the plan’s: it is the plan’s own number, rounded', () => {
    expect(matchCallsByName(CALLS, [CALLS[0], CALLS[1], { slot: 'call/1-1-2', dispatchAtMs: 10_603 }], []).matched).toBe(3)
    expect(matchCallsByName(CALLS, [CALLS[0], CALLS[1], { slot: 'call/1-1-2', dispatchAtMs: 10_604 }], []).matched).toBe(2)
  })

  it('tells a call skipped, with why, from one that is simply missing', () => {
    const r = matchCallsByName(CALLS, [CALLS[0]], [{ ...CALLS[1], reason: 'window-passed' }])
    expect(r.skipped).toEqual([{ slot: 'call/1-2', dispatchAtMs: 6_602, reason: 'window-passed' }])
    expect(r.missing).toEqual([{ slot: 'call/1-1-2', dispatchAtMs: 10_602.5 }])
  })

  it('names a dispatch the plan does not hold — the same call twice, and another never, no longer reads as all of them', () => {
    const r = matchCallsByName(CALLS, [CALLS[0], CALLS[0], CALLS[1]], [])
    expect(r).toMatchObject({ matched: 2, missing: [{ slot: 'call/1-1-2' }], extra: [{ slot: 'call/1-2', dispatchAtMs: 2_602 }] })
  })
})

describe('the correlator, by name', () => {
  it('passes a round that sent every planned call', () => {
    expect(judged()).toMatchObject({ verdict: 'PASS', callsNamed: { planned: 3, matched: 3, skipped: 0, missing: 0, extra: 0, planStale: false } })
  })

  it('warns of a call the coach said it skipped: it drops a call when its lane is busy, by design', () => {
    expect(judged({ sent: [CALLS[0], CALLS[2]], skipped: [CALLS[1]] })).toMatchObject({ verdict: 'WARN', callsNamed: { matched: 2, skipped: 1, missing: 0 } })
  })

  it('fails one call missing on the PC, where nothing loses a log line', () => {
    expect(judged({ on: 'pc', sent: [CALLS[0], CALLS[2]] })).toMatchObject({ verdict: 'FAIL', callsNamed: { missing: 1 } })
  })

  it(`warns of up to ${CALLS_MISSING_DEVICE_LIMIT} missing on a device, whose log drops lines, and fails more`, () => {
    expect(judged({ on: 'device', sent: [CALLS[0], CALLS[2]] }).verdict).toBe('WARN')
    expect(judged({ on: 'device', sent: [CALLS[0]] }).verdict).toBe('WARN')
    expect(judged({ on: 'device', sent: [] }).verdict).toBe('FAIL')
  })

  it('warns of a call the plan does not hold, even when the count comes out right', () => {
    const r = judged({ on: 'pc', sent: [CALLS[0], CALLS[0], CALLS[1]] })
    // One missing and one extra: three sent of three planned, and not the three planned.
    expect(r).toMatchObject({ callsDispatched: 3, callsExpected: 3, verdict: 'FAIL', callsNamed: { missing: 1, extra: 1 } })
  })

  it('is STALE, not FAIL, when the build ran another plan', () => {
    const r = judged({ planHash: 'p1:feedface', sent: [CALLS[0]] })
    expect(r).toMatchObject({ verdict: 'STALE', stale: true, callsNamed: { planStale: true, missing: 0 } })
  })

  it('judges a capture from before the plan record by count, as it always was', () => {
    const r = judged({ planHash: null, sent: [CALLS[0], CALLS[0], CALLS[1]] })
    expect('callsNamed' in r).toBe(false)
    expect(r).toMatchObject({ verdict: 'PASS', callsDispatched: 3, callsExpected: 3 })
  })
})
