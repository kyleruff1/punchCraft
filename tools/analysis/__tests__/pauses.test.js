/**
 * Reading a pause: the spans, how much of a stretch was paused, and a round's
 * work as stretches each with its own offset.
 *
 * The clock in these fixtures: round 1 opens at app time 100,000 (work 0).
 * It is paused at work 20,030 for 3 s, and at work 40,000 for 1 s.
 */
import { fitWorkAxis } from '../observed-timing.mjs'
import { insidePause, offsetAtStamp, offsetAtWorkTime, pauseSpans, pausedBetween, phaseAt, phaseTimeline, workAxisSegments } from '../pauses.mjs'

const OPEN = 100_000
const boundary = (transition, monotonicTimeMs, over = {}) => ({ transition, roundIndex: 0, monotonicTimeMs, ...over })
/** A ring token at work time `work`, logged `late` ms after it, with `paused` ms of pause before it. */
const token = (work, paused = 0, late = 20, roundIndex = 0) => ({
  roundIndex,
  workElapsedMs: work + late,
  scheduledMs: work,
  monotonicTimeMs: OPEN + work + late + paused,
})

const PAUSED_ROUND = [
  boundary('work-entered', OPEN, { workElapsedMs: 0 }),
  boundary('paused', OPEN + 20_030, { workElapsedMs: 20_030, heldPhase: 'work', reason: 'script' }),
  boundary('resumed', OPEN + 23_030, { workElapsedMs: 20_030 }),
  boundary('paused', OPEN + 43_000, { workElapsedMs: 40_000, heldPhase: 'work', reason: 'athlete' }),
  boundary('resumed', OPEN + 44_000, { workElapsedMs: 40_000 }),
  boundary('rest-entered', OPEN + 64_000, { workElapsedMs: 60_000 }),
]

describe('pauseSpans', () => {
  it('reads each pause from the record that began it to the one that ended it', () => {
    expect(pauseSpans(PAUSED_ROUND)).toEqual([
      { roundIndex: 0, heldPhase: 'work', reason: 'script', from: OPEN + 20_030, to: OPEN + 23_030, workElapsedMs: 20_030 },
      { roundIndex: 0, heldPhase: 'work', reason: 'athlete', from: OPEN + 43_000, to: OPEN + 44_000, workElapsedMs: 40_000 },
    ])
  })

  it('reads the log’s own clock when asked, for a judge that has no other', () => {
    const logged = [
      { transition: 'paused', roundIndex: 0, ts: 5_000 },
      { transition: 'resumed', roundIndex: 0, ts: 8_000 },
    ]
    expect(pauseSpans(logged, 'ts').map((s) => [s.from, s.to])).toEqual([[5_000, 8_000]])
  })

  it('ends a pause on whatever comes next: a workout stopped while paused logs no resume', () => {
    const stopped = [boundary('paused', 5_000), boundary('cancelled', 9_000)]
    expect(pauseSpans(stopped)[0]).toMatchObject({ from: 5_000, to: 9_000 })
  })

  it('leaves a pause open when the capture ends inside it', () => {
    expect(pauseSpans([boundary('paused', 5_000)])[0].to).toBe(Number.POSITIVE_INFINITY)
  })

  it('reads a capture from before pauses said what they held', () => {
    expect(pauseSpans([boundary('paused', 5_000), boundary('resumed', 6_000)])[0]).toMatchObject({ heldPhase: null, reason: null })
  })

  it('finds none in a capture with no pause', () => {
    expect(pauseSpans([boundary('work-entered', OPEN), boundary('rest-entered', OPEN + 60_000)])).toEqual([])
  })
})

describe('pausedBetween and insidePause', () => {
  const spans = pauseSpans(PAUSED_ROUND)

  it('adds up the paused time inside a stretch', () => {
    expect(pausedBetween(spans, OPEN, OPEN + 20_000)).toBe(0)
    expect(pausedBetween(spans, OPEN, OPEN + 30_000)).toBe(3_000)
    expect(pausedBetween(spans, OPEN, OPEN + 64_000)).toBe(4_000)
  })

  it('counts only the part of a pause that is inside the stretch', () => {
    // From the middle of the first pause to the middle of the second.
    expect(pausedBetween(spans, OPEN + 21_030, OPEN + 43_400)).toBe(2_000 + 400)
  })

  it('says whether a moment falls inside a pause', () => {
    expect(insidePause(spans, OPEN + 21_000)).toBe(true)
    expect(insidePause(spans, OPEN + 30_000)).toBe(false)
    // The two ends belong to the round, not the pause.
    expect(insidePause(spans, OPEN + 20_030)).toBe(false)
    expect(insidePause(spans, OPEN + 23_030)).toBe(false)
  })
})

describe('workAxisSegments', () => {
  const tokens = [
    token(4_000),
    token(8_000),
    token(12_000),
    token(24_000, 3_000),
    token(28_000, 3_000),
    token(44_000, 4_000),
    token(48_000, 4_000),
  ]
  const segments = workAxisSegments(tokens, PAUSED_ROUND).get(0)

  it('gives a paused round one stretch for each run of work, each with its own offset', () => {
    expect(segments.map((s) => [s.fromWorkMs, s.toWorkMs, s.offsetMs, s.n])).toEqual([
      [0, 20_030, OPEN, 3],
      [20_030, 40_000, OPEN + 3_000, 2],
      [40_000, Number.POSITIVE_INFINITY, OPEN + 4_000, 2],
    ])
  })

  it('places a scheduled moment by the stretch whose work time holds it', () => {
    expect(offsetAtWorkTime(workAxisSegments(tokens, PAUSED_ROUND), 0, 12_000)).toBe(OPEN)
    expect(offsetAtWorkTime(workAxisSegments(tokens, PAUSED_ROUND), 0, 30_000)).toBe(OPEN + 3_000)
    expect(offsetAtWorkTime(workAxisSegments(tokens, PAUSED_ROUND), 0, 55_000)).toBe(OPEN + 4_000)
  })

  it('places a stamped record by the stretch that was running, or the one a pause ended', () => {
    const all = workAxisSegments(tokens, PAUSED_ROUND)
    expect(offsetAtStamp(all, 0, OPEN + 10_000)).toBe(OPEN)
    expect(offsetAtStamp(all, 0, OPEN + 21_500)).toBe(OPEN) // inside the first pause
    expect(offsetAtStamp(all, 0, OPEN + 30_000)).toBe(OPEN + 3_000)
  })

  it('leaves out a token stamped inside a pause: it carries the frozen clock', () => {
    // A ring due just before the pause is logged by the first tick after it —
    // during the pause, 800 ms in, with the round's clock still at 20,030.
    const during = { roundIndex: 0, workElapsedMs: 20_030, scheduledMs: 20_000, monotonicTimeMs: OPEN + 20_830 }
    const withIt = workAxisSegments([...tokens, during], PAUSED_ROUND).get(0)
    expect(withIt.map((s) => s.offsetMs)).toEqual([OPEN, OPEN + 3_000, OPEN + 4_000])
    expect(withIt.map((s) => s.n)).toEqual([3, 2, 2])
  })

  it('takes a stretch with no token from the boundary that opened it', () => {
    const early = workAxisSegments([token(4_000)], PAUSED_ROUND).get(0)
    expect(early[1]).toMatchObject({ offsetMs: OPEN + 3_000, n: 0, source: 'boundary' })
    expect(early[2]).toMatchObject({ offsetMs: OPEN + 4_000, n: 0, source: 'boundary' })
  })

  it('does not divide a round’s work for a pause that held its rest', () => {
    const rest = [
      boundary('work-entered', OPEN, { workElapsedMs: 0 }),
      boundary('rest-entered', OPEN + 60_000, { workElapsedMs: 60_000 }),
      boundary('paused', OPEN + 65_000, { workElapsedMs: 60_000, heldPhase: 'rest' }),
      boundary('resumed', OPEN + 68_000, { workElapsedMs: 60_000 }),
    ]
    expect(workAxisSegments([token(4_000)], rest).get(0)).toHaveLength(1)
  })
})

describe('a round with no pause', () => {
  // The property every change that uses this is held to: one stretch, and the
  // offset `fitWorkAxis` has always given.
  const boundaries = [
    boundary('work-entered', OPEN, { workElapsedMs: 0 }),
    boundary('rest-entered', OPEN + 60_000, { workElapsedMs: 60_000 }),
    boundary('work-entered', OPEN + 90_000, { workElapsedMs: 0, roundIndex: 1 }),
  ]
  const tokens = [token(4_000, 0, 12), token(8_000, 0, 31), token(12_000, 0, 20), token(16_000, 0, 44), token(1_000, 90_000, 9, 1)]

  it('is one stretch whose offset is the fit’s, to the millisecond', () => {
    const fit = fitWorkAxis(tokens, boundaries)
    const segments = workAxisSegments(tokens, boundaries)
    for (const roundIndex of [0, 1]) {
      expect(segments.get(roundIndex)).toHaveLength(1)
      expect(segments.get(roundIndex)[0].offsetMs).toBe(fit.get(roundIndex).offsetMs)
      expect(segments.get(roundIndex)[0].n).toBe(fit.get(roundIndex).n)
      expect(segments.get(roundIndex)[0].spreadMs).toBe(fit.get(roundIndex).spreadMs)
      expect(offsetAtWorkTime(segments, roundIndex, 30_000)).toBe(fit.get(roundIndex).offsetMs)
    }
  })

  it('falls back to the opening boundary when a round has no token, as the fit does', () => {
    const fit = fitWorkAxis([], boundaries)
    const segments = workAxisSegments([], boundaries)
    expect(segments.get(0)[0].offsetMs).toBe(fit.get(0).offsetMs)
    expect(segments.get(0)[0].source).toBe('boundary')
  })

  it('has nothing for a round that is not in the capture', () => {
    expect(offsetAtWorkTime(workAxisSegments(tokens, boundaries), 7, 1_000)).toBeNull()
    expect(offsetAtStamp(workAxisSegments(tokens, boundaries), undefined, 1_000)).toBeNull()
  })
})

describe('phaseTimeline', () => {
  // A countdown paused and resumed, a round paused twice, then its rest — paused once — and round 2.
  const SESSION = [
    { transition: 'countdown-entered', roundIndex: -1, monotonicTimeMs: 1_000 },
    { transition: 'paused', roundIndex: -1, monotonicTimeMs: 4_000, heldPhase: 'countdown' },
    { transition: 'resumed', roundIndex: -1, monotonicTimeMs: 5_500 },
    ...PAUSED_ROUND,
    boundary('paused', OPEN + 70_000, { heldPhase: 'rest' }),
    boundary('resumed', OPEN + 72_000),
    boundary('work-entered', OPEN + 95_000, { roundIndex: 1 }),
    boundary('completed', OPEN + 155_000, { roundIndex: 1 }),
  ]
  const timeline = phaseTimeline(SESSION)
  const at = (ms) => {
    const stretch = phaseAt(timeline, ms)
    return stretch ? [stretch.phase, stretch.roundIndex] : null
  }

  it('is nothing before the first boundary', () => {
    expect(at(500)).toBeNull()
  })

  it('returns from a pause to what the pause was holding', () => {
    expect(at(3_000)).toEqual(['countdown', -1])
    expect(at(4_500)).toEqual(['paused', -1])
    expect(at(6_000)).toEqual(['countdown', -1])
    expect(at(OPEN + 10_000)).toEqual(['work', 0])
    expect(at(OPEN + 21_000)).toEqual(['paused', 0])
    expect(at(OPEN + 30_000)).toEqual(['work', 0])
    expect(at(OPEN + 71_000)).toEqual(['paused', 0])
    expect(at(OPEN + 80_000)).toEqual(['rest', 0])
    expect(at(OPEN + 100_000)).toEqual(['work', 1])
    expect(at(OPEN + 160_000)).toEqual(['ended', 1])
  })

  it('reads what a pause held from the phase it interrupted, on a capture that does not say', () => {
    const old = SESSION.map(({ heldPhase: _held, ...b }) => b)
    const stretch = phaseAt(phaseTimeline(old), OPEN + 80_000)
    expect([stretch.phase, stretch.roundIndex]).toEqual(['rest', 0])
  })

  it('says which boundary began each stretch', () => {
    expect(phaseAt(timeline, OPEN + 30_000).transition).toBe('resumed')
    expect(phaseAt(timeline, OPEN + 10_000).transition).toBe('work-entered')
  })
})
