// The click, as the page played it.
//
// The click is a short loop — a bar or two of the tempo — started with the
// round and stopped with it. Two things can go wrong with it that the rings
// cannot show, and both were found by reading, not by a test: it is started
// again when a pause is resumed whatever the pause was holding, so it plays
// through a rest or a countdown (N-25); and it is started from its top
// wherever the round is in the beat, so after a pause it is off the rings by
// however far into the loop the round was (N-29).
//
// It is off by default, and muted it builds no loop: a plain drive plays
// none, and this file has nothing to say of it. A scripted drive asks for it
// aloud (`click=1`).
//
// What is NOT judged here is how well this browser keeps a loop in time. The
// page plays a loop by starting it again each time it ends, and each start
// costs it about ten milliseconds — a second in a hundred, which a round
// would hear and no tablet has been asked about. It is reported
// (`passOverMs`), and it is this PC's.
import { offsetAtStamp, phaseAt, phaseTimeline, workAxisSegments } from '../../analysis/pauses.mjs'
import { CLICK_OFF_RINGS_MS } from '../../analysis/scripted-drive.mjs'
import { fieldsOf, recordsOf } from './capture.mjs'
import { spread } from './stats.mjs'

const r1 = (v) => Math.round(v * 10) / 10

/** How much longer than a loop the wait for its next pass may be, and still be the same run of it. */
const SAME_RUN = 1.5

const PLACES = {
  // Started in a round and never stopped: what played outside it came after.
  work: (round) => `what followed round ${round + 1} — it was never stopped`,
  countdown: () => 'the countdown',
  rest: (round) => `the rest after round ${round + 1}`,
  paused: () => 'a pause',
  ended: () => 'after the workout ended',
}
/** Where a moment outside a round fell, in words. */
export const placeOf = (phase, roundIndex) =>
  (PLACES[phase] ?? (() => 'before the workout began'))(roundIndex)

/**
 * @typedef {object} ClickRun one start of the loop, and every pass of it that followed
 * @property {number} startAtMs when it was started, on the page's clock
 * @property {number} loopMs the loop's own length
 * @property {number} passes how many times it played through
 * @property {string | null} phase the session's phase as it started
 * @property {number} roundIndex
 * @property {number} outsideMs how much of it played outside a round
 * @property {number | null} workMs where the round's clock stood as it started; null outside a round
 * @property {number} fromMs where in the loop it was started
 * @property {number | null} offMs how far that is from the round's place in the loop
 */

/**
 * The click of one drive, or null when the page played none.
 *
 * @param {import('../app/recordTap.mjs').PageRecord[]} records
 * @param {import('./sound.mjs').ElementPlay[]} plays
 */
export function clickReport(records, plays) {
  const passes = plays
    .filter((play) => play.kind === 'click' && play.volume > 0)
    .sort((a, b) => a.playAtMs - b.playAtMs)
  if (passes.length === 0) return null
  const boundaries = recordsOf(records, 'workout.round.boundary').map(fieldsOf)
  const segments = workAxisSegments(
    recordsOf(records, 'workout.cue.tokenDue').map(fieldsOf),
    boundaries,
  )
  const timeline = phaseTimeline(boundaries)

  // A run is one start: the passes that follow each other on one element.
  /** @type {import('./sound.mjs').ElementPlay[][]} */
  const groups = []
  for (const play of passes) {
    const run = groups.at(-1)
    const last = run?.at(-1)
    const loopMs = Math.max(0, ...(run ?? []).map((p) => p.durationMs ?? 0), play.durationMs ?? 0)
    if (
      last &&
      last.id === play.id &&
      loopMs > 0 &&
      play.playAtMs - last.playAtMs <= SAME_RUN * loopMs
    )
      run.push(play)
    else groups.push([play])
  }

  /** @type {number[]} */
  const over = []
  /** @type {ClickRun[]} */
  const runs = groups.map((group) => {
    const first = group[0]
    const loopMs = Math.max(0, ...group.map((p) => p.durationMs ?? 0))
    for (let i = 1; i < group.length; i += 1)
      over.push(group[i].playAtMs - group[i - 1].playAtMs - loopMs)
    const at = phaseAt(timeline, first.playAtMs)
    const outside = group.filter((p) => phaseAt(timeline, p.playAtMs)?.phase !== 'work').length
    const fromMs = first.fromMs ?? 0
    let workMs = null
    let offMs = null
    if (at?.phase === 'work' && loopMs > 0) {
      const offset = offsetAtStamp(segments, at.roundIndex, first.playAtMs)
      if (offset !== null) {
        workMs = first.playAtMs - offset
        const turn = (((workMs - fromMs) % loopMs) + loopMs) % loopMs
        offMs = Math.min(turn, loopMs - turn)
      }
    }
    return {
      startAtMs: first.playAtMs,
      loopMs,
      passes: group.length,
      phase: at?.phase ?? null,
      roundIndex: at?.roundIndex ?? -1,
      outsideMs: outside * loopMs,
      workMs: workMs === null ? null : r1(workMs),
      fromMs: r1(fromMs),
      offMs: offMs === null ? null : r1(offMs),
    }
  })
  const placed = runs.filter((run) => run.offMs !== null)
  return {
    runs: runs.length,
    passes: passes.length,
    /** Runs any of which played outside a round. */
    outsideWork: runs
      .filter((run) => run.outsideMs > 0)
      .map((run) => ({ phase: run.phase, roundIndex: run.roundIndex, forMs: run.outsideMs })),
    /** Runs started away from the round's place in the loop. */
    offPlace: placed
      .filter((run) => run.offMs > CLICK_OFF_RINGS_MS)
      .map(({ roundIndex, workMs, fromMs, loopMs, offMs }) => ({
        roundIndex,
        workMs,
        fromMs,
        loopMs,
        offMs,
      })),
    worstOffMs: placed.length === 0 ? null : Math.max(...placed.map((run) => run.offMs)),
    /** How much longer than the loop each pass of it took here. This browser's; reported, not judged. */
    passOverMs: spread(over),
  }
}

/**
 * The click's findings, for the sound gate. Both are hard: each is the click
 * where the athlete does not expect it.
 *
 * @param {NonNullable<ReturnType<typeof clickReport>>} click
 * @returns {string[]}
 */
export function clickFindings(click) {
  const hard = []
  if (click.outsideWork.length > 0) {
    const first = click.outsideWork[0]
    const total = click.outsideWork.reduce((sum, run) => sum + run.forMs, 0)
    hard.push(
      `the click sounded outside a round ${click.outsideWork.length} time(s), ${Math.round(total / 100) / 10} s in all — first: ${Math.round(first.forMs / 100) / 10} s in ${placeOf(first.phase, first.roundIndex)}`,
    )
  }
  if (click.offPlace.length > 0) {
    const worst = [...click.offPlace].sort((a, b) => b.offMs - a.offMs)[0]
    hard.push(
      `the click was started ${click.offPlace.length} time(s) out of its place in the round — worst: ${worst.offMs} ms off the rings, ${Math.round(worst.workMs / 100) / 10} s into round ${worst.roundIndex + 1} (a loop of ${worst.loopMs} ms started at ${worst.fromMs} ms)`,
    )
  }
  return hard
}
