// Reading a pause.
//
// Every judge turns "when did the log say this happened" into "how far into
// the round was that", and each did it with one number per round — the
// moment the round began. A pause breaks that: the round's clock stops, the
// log's does not, and everything after the pause reads late by its length.
// None of 624 stored captures held a pause when this was written, which is
// how every judge got away with it.
//
// The app says when it paused and resumed: a `workout.round.boundary` record
// for each, with the app's clock (`monotonicTimeMs`), the round's clock
// (`workElapsedMs`, frozen through the pause), and — since 2026-11-28 — what
// the pause is holding (`heldPhase`) and who asked for it (`reason`). This
// file turns those into the two things a judge needs:
//
//   - how much of a stretch of time was spent paused (`pausedBetween`), for a
//     judge that works on one clock and subtracts;
//   - the round as STRETCHES between pauses, each with its own offset between
//     the round's clock and the app's (`workAxisSegments`), for a judge that
//     asks when a scheduled moment fell on the app's clock.
//
// A capture with no pause has one stretch per round, and its offset is the
// one `fitWorkAxis` has always given. That is the property every change that
// uses this file is held to.
import { median, percentile } from './observed-summary.mjs'

const r1 = (/** @type {number} */ v) => Math.round(v * 10) / 10

/**
 * @typedef {object} Boundary a `workout.round.boundary` record
 * @property {string} [transition]
 * @property {number} [roundIndex]
 * @property {number} [workElapsedMs]
 * @property {number} [monotonicTimeMs]
 * @property {string | null} [heldPhase]
 * @property {string | null} [reason]
 * @property {number} [ts] the log line's own clock, where the judge has one
 */

/**
 * @typedef {object} PauseSpan one pause, from the record that began it to the one that ended it
 * @property {number | null} roundIndex the round it was in
 * @property {string | null} heldPhase `work`, `rest`, `countdown`; null on a capture from before the field
 * @property {string | null} reason `athlete`, `script`, `away`; null likewise
 * @property {number} from when it began, on the clock asked for
 * @property {number} to when it ended; Infinity if the capture ends inside it
 * @property {number | null} workElapsedMs the round's clock as it was held
 */

/**
 * The pauses of a capture, on one clock.
 *
 * @param {Boundary[]} boundaries in the order logged
 * @param {'monotonicTimeMs' | 'ts'} clock which stamp to read
 * @returns {PauseSpan[]}
 */
export function pauseSpans(boundaries, clock = 'monotonicTimeMs') {
  /** @type {PauseSpan[]} */
  const spans = []
  /** @type {PauseSpan | null} */
  let open = null
  for (const b of boundaries) {
    const at = b[clock]
    if (typeof at !== 'number' || !Number.isFinite(at)) continue
    if (b.transition === 'paused') {
      // A second `paused` with none between cannot happen in the app; if a
      // log lost the `resumed`, the first pause ends where the next begins.
      if (open) open.to = at
      open = {
        roundIndex: typeof b.roundIndex === 'number' ? b.roundIndex : null,
        heldPhase: b.heldPhase ?? null,
        reason: b.reason ?? null,
        from: at,
        to: Number.POSITIVE_INFINITY,
        workElapsedMs: typeof b.workElapsedMs === 'number' ? b.workElapsedMs : null,
      }
      spans.push(open)
    } else if (open && b.transition !== undefined) {
      // `resumed` ends it. So does anything else: a workout stopped while
      // paused logs `cancelled` and no `resumed`.
      open.to = at
      open = null
    }
  }
  return spans
}

/**
 * How much of the stretch from `from` to `to` was spent paused.
 *
 * @param {PauseSpan[]} spans
 * @param {number} from
 * @param {number} to
 */
export function pausedBetween(spans, from, to) {
  let total = 0
  for (const span of spans) {
    const start = Math.max(span.from, from)
    const end = Math.min(span.to, to)
    if (end > start) total += end - start
  }
  return total
}

/** Whether a moment falls inside a pause. @param {PauseSpan[]} spans @param {number} at */
export const insidePause = (spans, at) => spans.some((span) => at > span.from && at < span.to)

/**
 * @typedef {object} WorkSegment one stretch of a round's work between pauses
 * @property {number} roundIndex
 * @property {number} fromMs when it began, on the app's clock
 * @property {number} toMs when it ended, on the app's clock; Infinity for the last
 * @property {number} fromWorkMs the round's clock when it began
 * @property {number} toWorkMs the round's clock when it ended; Infinity for the last
 * @property {number | null} offsetMs app clock minus round clock, over this stretch
 * @property {number} n how many ring tokens placed it
 * @property {number} spreadMs how far those tokens disagree, 5th to 95th percentile
 * @property {'tokenDue' | 'boundary' | 'none'} source
 */

/**
 * Each round's work as stretches between pauses, each with its own offset
 * between the round's clock and the app's.
 *
 * A stretch's offset is the median of `monotonicTimeMs − workElapsedMs` over
 * the ring tokens STAMPED inside it — a token is placed by its own stamp, not
 * by when it was scheduled: a pause counts the time up to the tap but does
 * not run the tick, so a ring due just before a pause is logged after it.
 * Tokens stamped inside a pause are left out; they carry the frozen clock. A
 * stretch with no token takes the boundary that opened it, which carries both
 * clocks.
 *
 * A pause that held a rest or a countdown does not divide a round's work.
 * On a capture from before pauses said what they held, a pause divides the
 * round it names — the reading that cannot place a ring late by a pause.
 *
 * @param {{ roundIndex?: number, workElapsedMs?: number, monotonicTimeMs?: number }[]} tokenDue
 * @param {Boundary[]} boundaries
 * @returns {Map<number, WorkSegment[]>}
 */
export function workAxisSegments(tokenDue, boundaries) {
  const stamped = boundaries
    .filter((b) => typeof b.monotonicTimeMs === 'number')
    .sort((a, b) => /** @type {number} */ (a.monotonicTimeMs) - /** @type {number} */ (b.monotonicTimeMs))
  const pauses = pauseSpans(stamped).filter((p) => p.heldPhase === null || p.heldPhase === 'work')
  const entered = stamped.filter((b) => b.transition === 'work-entered')
  const roundIndexes = new Set([
    ...tokenDue.map((t) => t.roundIndex).filter((r) => typeof r === 'number'),
    ...entered.map((b) => b.roundIndex).filter((r) => typeof r === 'number'),
  ])
  /** @type {Map<number, WorkSegment[]>} */
  const out = new Map()
  for (const roundIndex of /** @type {Set<number>} */ (roundIndexes)) {
    const opening = entered.find((b) => b.roundIndex === roundIndex)
    const mine = pauses.filter((p) => p.roundIndex === roundIndex && Number.isFinite(p.to))
    /** Where each stretch begins: the round's opening, then each resume. */
    const starts = [
      {
        fromMs: opening ? /** @type {number} */ (opening.monotonicTimeMs) : Number.NEGATIVE_INFINITY,
        fromWorkMs: 0,
        anchorMs: opening ? /** @type {number} */ (opening.monotonicTimeMs) - (opening.workElapsedMs ?? 0) : null,
      },
      ...mine.map((p) => ({
        fromMs: p.to,
        fromWorkMs: p.workElapsedMs ?? 0,
        // The app clock at the resume, less the round clock it resumed at.
        anchorMs: p.workElapsedMs === null ? null : p.to - p.workElapsedMs,
      })),
    ]
    /** @type {WorkSegment[]} */
    const segments = starts.map((start, index) => {
      const pause = mine[index]
      const toMs = pause ? pause.from : Number.POSITIVE_INFINITY
      // The first stretch takes every token up to the first pause, whatever
      // its stamp: with no pause that is every token of the round, which is
      // exactly what `fitWorkAxis` has always fitted.
      const fromMs = index === 0 ? Number.NEGATIVE_INFINITY : start.fromMs
      const offsets = tokenDue
        .filter(
          (t) =>
            t.roundIndex === roundIndex &&
            typeof t.monotonicTimeMs === 'number' &&
            typeof t.workElapsedMs === 'number' &&
            t.monotonicTimeMs >= fromMs &&
            t.monotonicTimeMs <= toMs,
        )
        .map((t) => /** @type {number} */ (t.monotonicTimeMs) - /** @type {number} */ (t.workElapsedMs))
      return {
        roundIndex,
        fromMs: start.fromMs,
        toMs,
        fromWorkMs: start.fromWorkMs,
        toWorkMs: pause ? (pause.workElapsedMs ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY,
        offsetMs: offsets.length > 0 ? median(offsets) : start.anchorMs,
        n: offsets.length,
        spreadMs: offsets.length > 1 ? r1(percentile(offsets, 95) - percentile(offsets, 5)) : 0,
        source: offsets.length > 0 ? 'tokenDue' : start.anchorMs !== null ? 'boundary' : 'none',
      }
    })
    out.set(roundIndex, segments)
  }
  return out
}

/**
 * The offset for a moment SCHEDULED on the round's clock — a ring due at 12 s,
 * a call due at 9.4 s: the stretch whose work time holds it. Null when the
 * round is not in the capture.
 *
 * @param {Map<number, WorkSegment[]>} segments
 * @param {number | undefined} roundIndex
 * @param {number} workMs
 */
export function offsetAtWorkTime(segments, roundIndex, workMs) {
  const mine = roundIndex === undefined ? undefined : segments.get(roundIndex)
  if (!mine || mine.length === 0) return null
  const segment = mine.find((s) => workMs >= s.fromWorkMs && workMs <= s.toWorkMs) ?? mine[mine.length - 1]
  return segment?.offsetMs ?? null
}

/**
 * The offset for a record STAMPED on the app's clock: the stretch that was
 * running then; inside a pause, the stretch the pause ended.
 *
 * @param {Map<number, WorkSegment[]>} segments
 * @param {number | undefined} roundIndex
 * @param {number} monotonicMs
 */
export function offsetAtStamp(segments, roundIndex, monotonicMs) {
  const mine = roundIndex === undefined ? undefined : segments.get(roundIndex)
  if (!mine || mine.length === 0) return null
  let segment = mine[0]
  for (const s of mine) if (monotonicMs >= s.fromMs) segment = s
  return segment?.offsetMs ?? null
}

/**
 * @typedef {object} PhaseStretch the session's phase from one boundary to the next
 * @property {number} fromMs when it began, on the app's clock
 * @property {'countdown' | 'work' | 'rest' | 'paused' | 'ended'} phase
 * @property {number} roundIndex the round it belongs to; -1 before the first
 * @property {string} transition the boundary that began it
 */

/**
 * The session's phase over the capture, read off its boundaries.
 *
 * A `resumed` returns to what the pause was holding — which the `paused`
 * record says (`heldPhase`), and which is otherwise the phase it interrupted.
 *
 * @param {Boundary[]} boundaries in the order logged
 * @returns {PhaseStretch[]}
 */
export function phaseTimeline(boundaries) {
  /** @type {PhaseStretch[]} */
  const stretches = []
  /** @type {PhaseStretch['phase'] | null} */
  let phase = null
  /** @type {PhaseStretch['phase'] | null} */
  let held = null
  let roundIndex = -1
  for (const b of boundaries) {
    if (typeof b.monotonicTimeMs !== 'number' || !Number.isFinite(b.monotonicTimeMs)) continue
    if (typeof b.roundIndex === 'number') roundIndex = b.roundIndex
    if (b.transition === 'countdown-entered') phase = 'countdown'
    else if (b.transition === 'work-entered') phase = 'work'
    else if (b.transition === 'rest-entered') phase = 'rest'
    else if (b.transition === 'paused') {
      const named = b.heldPhase === 'countdown' || b.heldPhase === 'work' || b.heldPhase === 'rest' ? b.heldPhase : null
      held = named ?? (phase === 'paused' ? held : phase)
      phase = 'paused'
    } else if (b.transition === 'resumed') phase = held ?? phase
    else if (b.transition === 'completed' || b.transition === 'cancelled') phase = 'ended'
    else continue
    if (phase !== null) stretches.push({ fromMs: b.monotonicTimeMs, phase, roundIndex, transition: b.transition })
  }
  return stretches
}

/**
 * The stretch a moment falls in; null before the first boundary.
 *
 * @param {PhaseStretch[]} timeline
 * @param {number} atMs on the app's clock
 */
export function phaseAt(timeline, atMs) {
  /** @type {PhaseStretch | null} */
  let found = null
  for (const stretch of timeline) if (atMs >= stretch.fromMs) found = stretch
  return found
}
