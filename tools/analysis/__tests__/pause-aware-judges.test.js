/**
 * The judges read a pause.
 *
 * Each of them turned log time into round time with one number per round, so
 * after a pause everything read late by its length: a lead-in two seconds
 * "late" is "missing", and a ring three seconds "late" fails the bar. One of
 * them took the pause for the end of the round and dropped what followed.
 *
 * The clock here: round 1 opens at 10:00:00. It is paused from 10 s to 15 s
 * of its log time. Its lead-in is due 30 s into the round — so it is heard
 * 35 s into the log.
 */
import { roundWindows } from '../observed-timing.mjs'
import { verify } from '../verify-first-round.mjs'
import { ringReport, ringVerdict } from '../../pc/suite/rings.mjs'

const NL = String.fromCharCode(10)
const line = (time, body) => `11-28 ${time} I/ReactNativeJS( 8286): ${body}`
const record = (time, code, fields, message = 'message') => {
  const [first, ...rest] = Object.entries(fields).map(([k, v]) => `${k}: ${typeof v === 'string' ? `'${v}'` : v}`)
  return [line(time, `'[INFO] ${code}', '${message}', { ${first},`), ...rest.map((f) => line(time, `  ${f},`)), line(time, '}')].join(NL)
}
const at = (seconds) => {
  const whole = Math.floor(seconds)
  const ms = Math.round((seconds - whole) * 1000)
  return `10:${String(Math.floor(whole / 60)).padStart(2, '0')}:${String(whole % 60).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}
const boundary = (seconds, transition, roundIndex, over = {}) =>
  record(at(seconds), 'workout.round.boundary', { transition, roundIndex, workElapsedMs: 0, ...over })
const provenance = record('09:59:50.000', 'workout.timeline.provenance', { workout: 'paused', timelineHash: 'v2:abcd', path: 'click' })
const leadIn = (seconds, text) => record(at(seconds), 'workout.voice.play', { kind: 'click-script', text, durationMs: 2000 }, 'click-script playing')
const call = (seconds) => record(at(seconds), 'workout.clickScript.dispatch', { kind: 'call', slot: 'call/1-2', dispatchAtMs: 1000 })

const MANIFEST = {
  formatVersion: 2,
  workoutId: 'paused',
  workoutName: 'Paused',
  bpm: 120,
  identity: { workoutId: 'paused', revision: 1, timelineHash: 'v2:abcd' },
  rounds: [
    {
      roundIndex: 0,
      workDurationMs: 60_000,
      restAfterMs: 0,
      coachEvents: [{ kind: 'lead-in', slot: 'lead-in/paused/r1s2', text: 'Section two.', durationMs: 2000, expectedStartMs: 30_000 }],
      expectedCallBars: 2,
      rest: null,
    },
  ],
}
/** Round 1 with a five-second pause from 10 s; the round then ends at 65 s of the log. */
const paused = ({ pauseRecords = true, leadInAt = 35, heldPhase = 'work' } = {}) =>
  [
    provenance,
    boundary(0, 'work-entered', 0),
    call(5),
    ...(pauseRecords ? [boundary(10, 'paused', 0, { heldPhase, reason: 'script' }), boundary(15, 'resumed', 0)] : []),
    call(20),
    leadIn(leadInAt, 'Section two.'),
    boundary(65, 'completed', 0),
    '',
  ].join(NL)

describe('the correlator, on a round with a pause in it', () => {
  it('takes the paused time off: a lead-in heard five seconds later in the log is on time', () => {
    const r = verify(MANIFEST, paused())
    expect(r.health).toMatchObject({ verdict: 'PASS', matched: 1, late: 0, missing: 0, callsDispatched: 2 })
    expect(Math.round(r.verdicts[0].observed.elapsedMs)).toBe(30_000)
  })

  it('would call the same lead-in missing with the pause unread', () => {
    // The same log with its two pause records taken out: what every judge saw
    // before. Five seconds late is past "late" and into "missing".
    const r = verify(MANIFEST, paused({ pauseRecords: false }))
    expect(r.health).toMatchObject({ verdict: 'FAIL', missing: 1 })
  })

  it('still finds a lead-in that really is late', () => {
    // 2 s after its time on the round's clock, pause or no pause.
    const r = verify(MANIFEST, paused({ leadInAt: 37 }))
    expect(r.health).toMatchObject({ verdict: 'WARN', late: 1 })
  })

  it('says how long the round was paused, and only when it was', () => {
    expect(verify(MANIFEST, paused()).rounds[0].pausedMs).toBe(5_000)
    expect('pausedMs' in verify(MANIFEST, paused({ pauseRecords: false, leadInAt: 30 })).rounds[0]).toBe(false)
  })

  it('takes nothing off for a pause that held a rest or a countdown', () => {
    // Such a pause stops no round's clock; here it is only labelled so.
    const r = verify(MANIFEST, paused({ heldPhase: 'rest' }))
    expect(r.health.missing).toBe(1)
  })
})

describe('roundWindows', () => {
  const b = (transition, monotonicTimeMs, roundIndex = 0) => ({ transition, roundIndex, monotonicTimeMs })

  it('does not end a round at a pause, or at the resume', () => {
    const windows = roundWindows([b('work-entered', 1_000), b('paused', 11_000), b('resumed', 16_000), b('rest-entered', 66_000)])
    expect(windows).toEqual([{ roundIndex: 0, startMs: 1_000, endMs: 66_000, source: 'boundary' }])
  })

  it('still ends it at its rest, as it always did', () => {
    const windows = roundWindows([b('work-entered', 1_000), b('rest-entered', 61_000), b('work-entered', 91_000, 1)])
    expect(windows.map((w) => [w.startMs, w.endMs])).toEqual([
      [1_000, 61_000],
      [91_000, Number.POSITIVE_INFINITY],
    ])
  })
})

describe('the rings, on a round with a pause in it', () => {
  const WORK = 10_000
  const PAUSE_AT = 6_030
  const HELD = 3_000
  const rec = (monoMs, code, fields) => ({ wallMs: 0, monoMs, level: 'info', args: [`[INFO] ${code}`, 'message', fields] })
  /** The app's clock for a moment of the round's: 3 s later once the pause has been. */
  const on = (workMs) => WORK + workMs + (workMs > PAUSE_AT ? HELD : 0)
  const due = (cueId, ordinal, scheduledMs) =>
    rec(on(scheduledMs) + 40, 'workout.cue.tokenDue', { roundIndex: 0, cueId, ordinal, tokenIndex: ordinal, scheduledMs, workElapsedMs: scheduledMs + 40, monotonicTimeMs: on(scheduledMs) + 40 })
  const painted = (cueId, ordinal, scheduledMs, lateMs = 5) => rec(on(scheduledMs) + lateMs, 'workout.ring.visual', { cueId, ordinal })
  const edge = (transition, monoMs, over = {}) => rec(monoMs, 'workout.round.boundary', { transition, roundIndex: 0, monotonicTimeMs: monoMs, ...over })
  const viz = rec(WORK + 100, 'workout.viz.batch', { count: 1, records: JSON.stringify([{ kind: 'token', cueId: 'a', tokenIndex: 0, ordinal: 0, source: 'token-due', workElapsedMs: 4_040, monotonicMs: WORK + 4_040 }]) })
  const records = ({ pause = true } = {}) =>
    [
      edge('work-entered', WORK, { workElapsedMs: 0 }),
      viz,
      due('a', 0, 4_000),
      due('a', 1, 4_500),
      painted('a', 0, 4_000),
      painted('a', 1, 4_500),
      ...(pause ? [edge('paused', WORK + PAUSE_AT, { workElapsedMs: PAUSE_AT, heldPhase: 'work' }), edge('resumed', WORK + PAUSE_AT + HELD, { workElapsedMs: PAUSE_AT })] : []),
      due('b', 0, 8_000),
      due('b', 1, 8_500),
      painted('b', 0, 8_000),
      painted('b', 1, 8_500),
      edge('rest-entered', WORK + 60_000 + HELD, { workElapsedMs: 60_000 }),
    ].sort((x, y) => x.monoMs - y.monoMs)

  it('times a ring after the pause from where the round took up again', () => {
    const report = ringReport(records())
    expect(report.late).toEqual([])
    expect(report.unlit).toEqual([])
    expect(report.paintedLate).toMatchObject({ n: 4, maxMs: 5 })
    expect(ringVerdict(report).hard).toEqual([])
  })

  it('would read the same rings three seconds late with the pause unread', () => {
    // The same records without the two pause boundaries. One offset for the
    // round is then the median of two that are three seconds apart.
    const report = ringReport(records({ pause: false }))
    expect(report.late.length).toBeGreaterThan(0)
  })
})
