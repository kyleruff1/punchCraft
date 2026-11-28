/**
 * What the PC hears across a pause of the workout.
 *
 * A pause stops what is sounding. That is not a clip being cut — the app
 * meant it — so a stop at a pause is explained; and a ceremony is paused in
 * place and taken up again on the same element, which is one clip in two
 * plays, not a clip that never finished.
 */
import { ceremoniesOf } from '../ceremonies.mjs'
import { logcatText } from '../capture.mjs'
import { appStopTimes, sessionPauseTimes, stopReasonOf } from '../plays.mjs'
import { scheduleOf } from '../schedule.mjs'
import { playsFrom } from '../sound.mjs'

const HASH = '0123456789abcdef0123456789abcdef'
const line = (code, message, fields, monoMs) => ({
  wallMs: monoMs,
  monoMs,
  level: 'info',
  args: [`[INFO] ${code}`, message, fields],
})
const boundary = (transition, monoMs, over = {}) =>
  line(
    'workout.round.boundary',
    'session phase boundary',
    { transition, roundIndex: 0, monotonicTimeMs: monoMs, ...over },
    monoMs,
  )

describe('sessionPauseTimes', () => {
  it('reads each pause of the workout, and each ceremony saying it was paused in place', () => {
    const records = [
      boundary('work-entered', 1_000),
      boundary('paused', 5_000, { heldPhase: 'work' }),
      boundary('resumed', 8_000),
      line('workout.recovery', 'recovery paused in place', { scriptId: 'rr-1' }, 20_012),
      line('workout.warn', 'round warning stopped', { round: 2 }, 30_000),
    ]
    expect(sessionPauseTimes(records)).toEqual([5_000, 20_012])
    // The line that says a ceremony was STOPPED is a different reason.
    expect(appStopTimes(records)).toEqual([30_000])
  })
})

describe('stopReasonOf', () => {
  const play = {
    error: null,
    stoppedBy: 'pause',
    stoppedAtMs: 5_020,
    durationMs: 8_000,
    stoppedPositionMs: 400,
  }

  it('is `paused` for a clip that stopped as the workout was paused', () => {
    expect(stopReasonOf(play, { appStops: [], truncationMs: 150, pauses: [5_000] })).toBe('paused')
  })

  it('is still `unexplained` when nothing accounts for it', () => {
    expect(stopReasonOf(play, { appStops: [], truncationMs: 150, pauses: [9_000] })).toBe(
      'unexplained',
    )
    // And with no pauses handed in at all, as every caller did before.
    expect(stopReasonOf(play, { appStops: [], truncationMs: 150 })).toBe('unexplained')
  })

  it('is `ended` for a clip that reached its end, pause or no pause', () => {
    const whole = { ...play, stoppedPositionMs: 7_950 }
    expect(stopReasonOf(whole, { appStops: [], truncationMs: 150, pauses: [5_000] })).toBe('ended')
  })
})

describe('a ceremony paused in place', () => {
  // A rest line of 14 s on element 7: played at 10 s, paused 4 s in, taken up
  // again three seconds later on the SAME element, and played to its end.
  const src = `rr-aaaa1111.${HASH}.wav`
  const events = ({ resumed = true } = {}) => [
    { id: 7, type: 'play', atMs: 10_000, src, volume: 1, positionMs: 0, durationMs: 14_000 },
    { id: 7, type: 'sound-start', atMs: 10_070 },
    { id: 7, type: 'sound-end', atMs: 13_980, peak: 0.4 },
    { id: 7, type: 'pause', atMs: 14_000, positionMs: 4_000, durationMs: 14_000 },
    ...(resumed
      ? [
          {
            id: 7,
            type: 'play',
            atMs: 17_000,
            src,
            volume: 1,
            positionMs: 4_000,
            durationMs: 14_000,
          },
          { id: 7, type: 'sound-start', atMs: 17_050 },
          { id: 7, type: 'sound-end', atMs: 26_980, peak: 0.4 },
          { id: 7, type: 'pause', atMs: 27_000, positionMs: 14_000, durationMs: 14_000 },
        ]
      : []),
  ]
  const records = [
    line(
      'workout.recovery',
      'recovery loaded',
      { scriptId: 'rr-aaaa1111', tracks: 1, plannedMs: 14_000 },
      9_000,
    ),
    line('workout.recovery', 'recovery playing', { scriptId: 'rr-aaaa1111' }, 10_000),
    boundary('paused', 13_990, { heldPhase: 'rest' }),
    line('workout.recovery', 'recovery paused in place', { scriptId: 'rr-aaaa1111' }, 14_000),
    boundary('resumed', 16_990),
  ]
  const judge = (ev, pauses) =>
    ceremoniesOf(records, playsFrom(ev), {
      claimed: new Set(),
      appStops: [],
      truncationMs: 150,
      pauses,
    })

  it('is one clip in two plays, and complete', () => {
    const [restLine] = judge(events(), sessionPauseTimes(records))
    expect(restLine).toMatchObject({ name: 'rest-line', outcome: 'complete', why: null })
    expect(restLine.tracks).toHaveLength(1)
    expect(restLine.tracks[0]).toMatchObject({ stop: 'ended', stoppedShortMs: 0 })
    expect(restLine.tracks[0].parts).toHaveLength(2)
    // Heard from the first play's first sound to the second's last.
    expect(restLine).toMatchObject({ firstSoundMs: 10_070, lastSoundMs: 26_980 })
  })

  it('is broken, with the pause unread: stopped ten seconds short and the log does not say why', () => {
    const [restLine] = judge(events(), [])
    expect(restLine.outcome).toBe('broken')
    expect(restLine.why).toMatch(/stopped 10000 ms before its end/)
  })

  it('is the app’s doing when it was paused and never taken up again', () => {
    const [restLine] = judge(events({ resumed: false }), sessionPauseTimes(records))
    expect(restLine).toMatchObject({ outcome: 'app-stopped', why: null })
    expect(restLine.tracks[0].parts).toBeUndefined()
  })
})

describe('parity’s schedule, on a round with a pause in it', () => {
  const WORK = 10_000
  const rec = (code, fields) => ({
    wallMs: fields.monotonicTimeMs,
    monoMs: 0,
    level: 'info',
    args: [`[INFO] ${code}`, 'message', fields],
  })
  const dispatch = (dispatchAtMs, monotonicTimeMs) =>
    rec('workout.clickScript.dispatch', {
      kind: 'call',
      slot: 'call/1-2',
      traceId: `call/1-2#${dispatchAtMs}`,
      dispatchAtMs,
      lateMs: 20,
      durationMs: 900,
      firstNodeMs: dispatchAtMs + 1_400,
      monotonicTimeMs,
    })
  const capture = (withPause) =>
    logcatText(
      [
        rec('workout.round.boundary', {
          transition: 'work-entered',
          roundIndex: 0,
          workElapsedMs: 0,
          monotonicTimeMs: WORK,
        }),
        dispatch(2_600, WORK + 2_620),
        ...(withPause
          ? [
              rec('workout.round.boundary', {
                transition: 'paused',
                roundIndex: 0,
                heldPhase: 'work',
                monotonicTimeMs: WORK + 5_000,
              }),
              rec('workout.round.boundary', {
                transition: 'resumed',
                roundIndex: 0,
                monotonicTimeMs: WORK + 8_000,
              }),
            ]
          : []),
        dispatch(6_600, WORK + 6_620 + (withPause ? 3_000 : 0)),
        rec('workout.round.boundary', {
          transition: 'rest-entered',
          roundIndex: 0,
          monotonicTimeMs: WORK + 60_000 + (withPause ? 3_000 : 0),
        }),
      ].sort((a, b) => a.wallMs - b.wallMs),
    )

  it('holds the round whole, with every dispatch before and after the pause', () => {
    const schedule = scheduleOf(capture(true))
    expect(schedule.rounds.map((r) => [r.whole, r.dispatches.length])).toEqual([[true, 2]])
    // What was scheduled is on the round's clock: the same with or without it.
    expect(schedule.dispatches).toEqual(scheduleOf(capture(false)).dispatches)
  })
})
