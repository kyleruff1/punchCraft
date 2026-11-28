/**
 * What the PC hears on a drive that pauses: the rules only a listener can
 * hold, each passing on a drive that did it right and failing with the one
 * thing wrong.
 *
 * The clock in these fixtures is the page's. Round 1 opens at 10 s. It is
 * paused 5.4 s into its work, for 3 s, and its 20 s of work end at 33 s.
 */
import { ceremoniesOf } from '../ceremonies.mjs'
import { clickFindings, clickReport } from '../click.mjs'
import { appStopTimes, clipKind, sessionPauseTimes } from '../plays.mjs'
import { SOUND_IN_PAUSE_MS, playsFrom, soundReport, soundVerdict } from '../sound.mjs'

const HASH = '0123456789abcdef0123456789abcdef'
const WORK = 10_000
const PAUSE_AT = 5_400
const HELD = 3_000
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
/** A ring token `work` ms into the round, placed on the page's clock by the pause before it. */
const token = (work) => {
  const monoMs = WORK + work + (work > PAUSE_AT ? HELD : 0)
  return line(
    'workout.cue.tokenDue',
    'token due',
    { roundIndex: 0, cueId: 'a', ordinal: 0, workElapsedMs: work, monotonicTimeMs: monoMs },
    monoMs,
  )
}
const ROUND = [
  boundary('work-entered', WORK, { workElapsedMs: 0 }),
  ...[1_000, 3_000, 5_000].map(token),
  boundary('paused', WORK + PAUSE_AT, { workElapsedMs: PAUSE_AT, heldPhase: 'work' }),
  boundary('resumed', WORK + PAUSE_AT + HELD, { workElapsedMs: PAUSE_AT }),
  ...[7_000, 9_000].map(token),
  boundary('rest-entered', 33_000, { workElapsedMs: 20_000 }),
]
const TAP = { type: 'tap-ready', atMs: 0, state: 'running', sampleRate: 48_000 }

describe('clipKind', () => {
  it('knows a pass of the click’s loop', () => {
    expect(clipKind(`metronome-b60-d2-s50.${HASH}.wav`)).toBe('click')
  })
})

describe('the click', () => {
  const LOOP = `metronome-b60-d2-s50.${HASH}.wav`
  /** A run of the loop on one element: `passes` of it, each ten milliseconds slow, as a browser plays them. */
  const run = (id, startMs, passes, fromMs = 0, volume = 0.6) =>
    Array.from({ length: passes }, (_, i) => ({
      id,
      type: 'play',
      atMs: startMs + i * 1_010,
      src: LOOP,
      volume,
      positionMs: i === 0 ? fromMs : 0,
      durationMs: 1_000,
    })).concat([{ id, type: 'pause', atMs: startMs + passes * 1_010, positionMs: 0 }])
  /** The round's click: from its bell to the pause, then from the resume — started `resumedFrom` ms into the loop. */
  const roundClick = (resumedFrom) => [
    ...run(5, WORK + 5, 5),
    ...run(6, WORK + PAUSE_AT + HELD + 5, 10, resumedFrom),
  ]
  const report = (events, records = ROUND) => clickReport(records, playsFrom(events))

  it('is nothing on a drive that played none, and nothing when it was muted', () => {
    expect(report([])).toBeNull()
    expect(report(run(5, WORK + 5, 5, 0, 0))).toBeNull()
  })

  it('passes a click started with the round, and again in its place after a pause', () => {
    // 5.4 s into the round a loop of one second is 400 ms in.
    const click = report(roundClick(400))
    expect(click).toMatchObject({
      runs: 2,
      passes: 15,
      outsideWork: [],
      offPlace: [],
      worstOffMs: 5,
    })
    expect(clickFindings(click)).toEqual([])
  })

  it('fails a click started again from its top, wherever the round was', () => {
    const click = report(roundClick(0))
    expect(click.offPlace).toEqual([
      { roundIndex: 0, workMs: 5_405, fromMs: 0, loopMs: 1_000, offMs: 405 },
    ])
    expect(clickFindings(click)).toEqual([
      'the click was started 1 time(s) out of its place in the round — worst: 405 ms off the rings, 5.4 s into round 1 (a loop of 1000 ms started at 0 ms)',
    ])
  })

  it('fails a click that sounded in a rest, and says for how long', () => {
    const records = [
      ...ROUND,
      boundary('paused', 35_000, { heldPhase: 'rest' }),
      boundary('resumed', 36_000),
    ]
    const click = report([...roundClick(400), ...run(7, 36_005, 3)], records)
    expect(click.outsideWork).toEqual([{ phase: 'rest', roundIndex: 0, forMs: 3_000 }])
    expect(clickFindings(click)).toEqual([
      'the click sounded outside a round 1 time(s), 3 s in all — first: 3 s in the rest after round 1',
    ])
  })

  it('fails a click that ran on from the round into its rest', () => {
    // Started in work and never stopped: its last passes fall after the bell.
    const click = report([...run(5, WORK + 5, 5), ...run(6, 31_000, 4, 600)])
    expect(click.outsideWork).toEqual([{ phase: 'work', roundIndex: 0, forMs: 2_000 }])
  })

  it('reports how slow this browser plays a loop, and judges nothing by it', () => {
    const click = report(roundClick(400))
    expect(click.passOverMs).toMatchObject({ n: 13, medianMs: 10 })
    expect(clickFindings(click)).toEqual([])
  })
})

describe('a voice nothing started', () => {
  const src = `rr-aaaa1111.${HASH}.wav`
  const records = [
    ...ROUND,
    line(
      'workout.recovery',
      'recovery loaded',
      { scriptId: 'rr-aaaa1111', tracks: 1, plannedMs: 4_000 },
      33_500,
    ),
    line('workout.recovery', 'recovery playing', { scriptId: 'rr-aaaa1111' }, 34_000),
  ]
  /** The rest line, said once; and — `again` — played from its end by something that logged nothing. */
  const events = (again) => [
    TAP,
    { id: 7, type: 'play', atMs: 34_000, src, volume: 1, positionMs: 0, durationMs: 4_000 },
    { id: 7, type: 'sound-start', atMs: 34_060 },
    { id: 7, type: 'sound-end', atMs: 37_950, peak: 0.5 },
    { id: 7, type: 'ended', atMs: 38_000, positionMs: 4_000, durationMs: 4_000 },
    ...(again
      ? [
          {
            id: 7,
            type: 'play',
            atMs: 50_000,
            src,
            volume: 1,
            positionMs: 4_000,
            durationMs: 4_000,
          },
          { id: 7, type: 'sound-start', atMs: 50_060 },
          { id: 7, type: 'sound-end', atMs: 53_950, peak: 0.5 },
          { id: 7, type: 'ended', atMs: 54_000, positionMs: 4_000, durationMs: 4_000 },
        ]
      : []),
  ]
  const judged = (again) => {
    const report = soundReport(records, events(again), { floorMs: 150, truncationMs: 150 })
    // These fixtures ring no bells, which the gate says too; that is not what is tested here.
    const { hard } = soundVerdict(report, { floorRatio: 0.02 })
    return { report, hard: hard.filter((finding) => !finding.includes('had no bell')) }
  }

  it('is not in the report of a drive that had none', () => {
    const { report, hard } = judged(false)
    expect('unaccounted' in report.clips).toBe(false)
    expect(hard).toEqual([])
  })

  it('fails the drive: a line that had finished, heard again', () => {
    const { report, hard } = judged(true)
    expect(report.clips.unaccounted).toEqual([
      { clip: 'rr-aaaa1111', kind: 'rest-line', fromMs: 4_000, heardMs: 3_890 },
    ])
    expect(hard).toEqual([
      '1 spoken clip(s) were heard that nothing in the log started — first: rest-line rr-aaaa1111, heard for 3890 ms, taken up at 4000 ms',
    ])
  })
})

describe('sound while the workout is paused', () => {
  /** A clip that is not the coach's and not a bell, sounding until `untilMs`. */
  const clip = (name, untilMs) => [
    TAP,
    {
      id: 9,
      type: 'play',
      atMs: 14_000,
      src: `${name}.${HASH}.wav`,
      volume: 1,
      positionMs: 0,
      durationMs: 9_000,
    },
    { id: 9, type: 'sound-start', atMs: 14_050 },
    { id: 9, type: 'sound-end', atMs: untilMs, peak: 0.5 },
    { id: 9, type: 'pause', atMs: untilMs, positionMs: untilMs - 14_000, durationMs: 9_000 },
  ]
  const judged = (events) => {
    const report = soundReport(ROUND, events, { floorMs: 150, truncationMs: 150 })
    return { report, ...soundVerdict(report, { floorRatio: 0.02 }) }
  }
  const pausedAt = WORK + PAUSE_AT

  it('allows a clip its tail: the pause stops it and the listener hears it out', () => {
    const { report } = judged(clip('whistle', pausedAt + SOUND_IN_PAUSE_MS))
    expect('inPause' in report.clips).toBe(false)
  })

  it('fails a clip that sounded on into the pause', () => {
    const { report, hard } = judged(clip('whistle', pausedAt + 1_200))
    expect(report.clips.inPause).toEqual([{ clip: 'whistle', kind: 'other', forMs: 1_200 }])
    expect(hard).toContain(
      '1 clip(s) sounded while the workout was paused — first: other whistle, for 1200 ms of a pause',
    )
  })

  it('leaves a bell alone: a pause that ends a round rings it', () => {
    const { report } = judged(clip('bell', pausedAt + 1_200))
    expect('inPause' in report.clips).toBe(false)
  })
})

describe('a countdown paused in the last milliseconds of a clip', () => {
  // The lead-in inside a countdown is 8 s long and is paused 11 ms from its
  // end. That reads as ended — but the app plays those 11 ms out on resume,
  // on the same element, and only then starts the next clip. Meanwhile a rest
  // line that finished long ago is "resumed" too, a few milliseconds earlier.
  const lead = `li-af76bc31.${HASH}.wav`
  const last = `warn-round-2.${HASH}.wav`
  const stale = `rr-aaaa1111.${HASH}.wav`
  const records = [
    line(
      'workout.warn',
      'round warning prepared',
      { round: 2, tracks: 2, plannedMs: 13_000 },
      39_000,
    ),
    line('workout.warn', 'round warning playing', { round: 2 }, 40_000),
    boundary('paused', 47_990, { heldPhase: 'rest' }),
    line('workout.warn', 'round warning paused in place', { round: 2 }, 47_992),
    boundary('resumed', 50_000),
  ]
  const events = [
    { id: 3, type: 'play', atMs: 40_000, src: lead, volume: 1, positionMs: 0, durationMs: 8_000 },
    { id: 3, type: 'sound-start', atMs: 40_060 },
    { id: 3, type: 'pause', atMs: 47_995, positionMs: 7_989, durationMs: 8_000 },
    { id: 3, type: 'sound-end', atMs: 48_030, peak: 0.5 },
    // The stale rest line, taken up at its end, 15 ms before the chain's next clip.
    {
      id: 8,
      type: 'play',
      atMs: 50_002,
      src: stale,
      volume: 1,
      positionMs: 14_000,
      durationMs: 14_000,
    },
    { id: 8, type: 'sound-start', atMs: 50_100 },
    {
      id: 3,
      type: 'play',
      atMs: 50_005,
      src: lead,
      volume: 1,
      positionMs: 7_989,
      durationMs: 8_000,
    },
    { id: 3, type: 'ended', atMs: 50_017, positionMs: 8_000, durationMs: 8_000 },
    { id: 4, type: 'play', atMs: 50_017, src: last, volume: 1, positionMs: 0, durationMs: 5_000 },
    { id: 4, type: 'sound-start', atMs: 50_080 },
    { id: 4, type: 'sound-end', atMs: 54_950, peak: 0.5 },
    { id: 4, type: 'ended', atMs: 55_017, positionMs: 5_000, durationMs: 5_000 },
    { id: 8, type: 'sound-end', atMs: 56_000, peak: 0.5 },
    { id: 8, type: 'ended', atMs: 64_002, positionMs: 14_000, durationMs: 14_000 },
  ]
  const plays = playsFrom(events)
  const claimed = new Set()
  const [countdown] = ceremoniesOf(records, plays, {
    claimed,
    appStops: appStopTimes(records),
    truncationMs: 150,
    pauses: sessionPauseTimes(records),
  })

  it('is whole: the clip in two plays, then the one that followed it', () => {
    expect(countdown).toMatchObject({ name: 'countdown', outcome: 'complete', why: null })
    expect(countdown.tracks.map((t) => [t.name, t.stop, t.parts?.length ?? 1])).toEqual([
      ['li-af76bc31', 'ended', 2],
      ['warn-round-2', 'ended', 1],
    ])
  })

  it('does not take the stale rest line for its next clip: that one was not started from its top', () => {
    const restLine = plays.find((p) => p.src === stale)
    expect(restLine.fromMs).toBe(14_000)
    expect(claimed.has(restLine)).toBe(false)
  })
})
