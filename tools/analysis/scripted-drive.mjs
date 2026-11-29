// What a scripted drive must show.
//
// A plain drive starts a workout and lets it run, and the judges hold it to
// the plan. A scripted drive does what an athlete does — pauses between two
// ticks, leaves by Exit inside the last bell, goes away and comes back
// (`drive-scripts.mjs`) — and these are the rules for that. They are read
// from the app's own log, so they hold on the PC, an emulator and the tablet
// alike. What can only be heard is the PC suite's (`tools/pc/suite/sound.mjs`).
//
//   the script ran           every step the link carried left its record
//   a pause is its length    it takes out of the round exactly what it lasted
//   the click is a round's   it is started in work — never in a rest, never in the countdown
//   …and in its place        a loop started mid-round starts where the round is
//   nothing starts paused    no clip is sent, and none begins to sound, while the workout is held
//   a line is said once      a ceremony that finished is not taken up again
//   away is held             time away is not worked; back, the workout is paused and silent
//   the last bell rings out  left inside it, it is spared, and freed after its ring
//
// No rule here knows how the app does any of it. Each holds two of the app's
// own records against each other: the round's clock against the app's, a
// start against the phase it fell in, a length the app stated against the
// time the app took.
import { extractField, numField, recordTag, stitchLogRecords, withCurrentTag } from './logcat.mjs'
import { median } from './observed-summary.mjs'
import { parseTokenDue } from './observed-timing.mjs'
import { pausedBetween, pauseSpans, workAxisSegments } from './pauses.mjs'

/**
 * How far what a pause took out of a round may differ from how long it
 * lasted. Both are read off ring tokens, which carry the round's clock and
 * the app's from the same instant, and agree to under a millisecond; a pause
 * that drops the part-tick before it loses up to 50 ms, every time.
 */
export const PAUSE_DRIFT_HARD_MS = 10

/**
 * Records logged in one pass of the app are stamped within a few
 * milliseconds of each other. A pause that crosses the bell rings it in the
 * pass that pauses — sent "inside" the pause by a hair, and meant.
 */
export const SAME_PASS_MS = 100

/**
 * A leave later than this after the last bell is no test of the bell: it has
 * all but rung out. The scripts leave 300 ms in.
 */
export const LEAVE_INSIDE_BELL_MS = 1_000

/** The observer's times are whole milliseconds. */
export const OBSERVER_ROUNDING_MS = 1

/** How far short of its end a freed bell's playhead may be and still have rung out: a status update's interval. */
export const BELL_END_ALLOWANCE_MS = 100

/** A ceremony is not "taken up after it finished" until it has been over this long. */
export const FINISHED_MARGIN_MS = 500

/**
 * How far from the round's place a loop may start before it is off the
 * rings. A ring is warned at 50 ms (`RING_LATE_WARN_MS`); a click taken up
 * part-way is started by a seek whose cost on a device has not been
 * measured, so it keeps the ring's old 100 ms until it has been.
 */
export const CLICK_OFF_RINGS_MS = 100

const r1 = (/** @type {number} */ v) => Math.round(v * 10) / 10
const finite = (/** @type {unknown} */ v) => typeof v === 'number' && Number.isFinite(v)

/**
 * @typedef {object} LogEvent one record of the app's log
 * @property {number} ts the log line's own clock
 * @property {string} tag its code: `workout.round.boundary`
 * @property {string} message the words after the code
 * @property {string} body the whole record
 */

/** Every record of the capture, in the order logged. @param {string} logcatText @returns {LogEvent[]} */
export function logEvents(logcatText) {
  /** @type {LogEvent[]} */
  const events = []
  for (const record of stitchLogRecords(logcatText)) {
    const body = withCurrentTag(record.body)
    const tag = recordTag(body)
    if (!tag) continue
    const message = /^'\[[A-Z]+\]\s+[\w.-]+',\s*'([^']*)'/.exec(body)?.[1] ?? ''
    events.push({ ts: record.ts, tag, message, body })
  }
  return events
}

/** @param {LogEvent} e */
const boundaryOf = (e) => ({
  ts: e.ts,
  transition: extractField(e.body, 'transition'),
  roundIndex: numField(e.body, 'roundIndex'),
  workElapsedMs: numField(e.body, 'workElapsedMs'),
  monotonicTimeMs: numField(e.body, 'monotonicTimeMs'),
  heldPhase: extractField(e.body, 'heldPhase') ?? null,
  reason: extractField(e.body, 'reason') ?? null,
})

/** Where a moment fell: `the countdown`, `round 2`, `the rest after round 1`. */
const placeName = (/** @type {string} */ phase, /** @type {number} */ roundIndex) =>
  phase === 'work'
    ? `round ${roundIndex + 1}`
    : phase === 'rest'
      ? `the rest after round ${roundIndex + 1}`
      : phase === 'countdown'
        ? 'the countdown'
        : phase === 'ended'
          ? 'after the workout ended'
          : phase === 'paused'
            ? 'a pause'
            : 'before the workout began'

/**
 * The phase the session is in at each record, read off the boundaries as
 * they pass. A `resumed` returns to what the pause was holding.
 *
 * @param {LogEvent[]} events
 * @param {(event: LogEvent, at: { phase: string, roundIndex: number, last: ReturnType<typeof boundaryOf> | null }) => void} visit
 */
function walkPhases(events, visit) {
  let phase = 'idle'
  let roundIndex = -1
  /** What the pause in force is holding. */
  let held = 'idle'
  /** @type {ReturnType<typeof boundaryOf> | null} */
  let last = null
  for (const event of events) {
    if (event.tag === 'workout.round.boundary') {
      const b = boundaryOf(event)
      if (typeof b.roundIndex === 'number') roundIndex = b.roundIndex
      if (b.transition === 'countdown-entered') phase = 'countdown'
      else if (b.transition === 'work-entered') phase = 'work'
      else if (b.transition === 'rest-entered') phase = 'rest'
      else if (b.transition === 'paused') {
        held = b.heldPhase ?? (phase === 'paused' ? held : phase)
        phase = 'paused'
      } else if (b.transition === 'resumed') phase = held
      else if (b.transition === 'completed' || b.transition === 'cancelled') phase = 'ended'
      last = b
      continue
    }
    visit(event, { phase, roundIndex, last })
  }
}

/**
 * Did the script run? A build from before scripts ignores the parameter and
 * runs the workout plain, which every other judge would pass.
 *
 * @param {LogEvent[]} events
 * @param {string} sent the `script=` value the link carried
 */
function scriptSection(events, sent) {
  const run = events.find((e) => e.tag === 'workout.qa.run')
  const echoed = run ? (extractField(run.body, 'script') ?? null) : null
  const records = events
    .filter((e) => e.tag === 'workout.qa.script' && e.message === 'script step')
    .map((e) => ({ action: extractField(e.body, 'action') ?? '', step: extractField(e.body, 'step') ?? '' }))
  const steps = sent
    .split(',')
    .filter(Boolean)
    .map((step) => {
      const kind = step.split('~')[0]
      const actions = records.filter((r) => r.step === step).map((r) => r.action)
      const ran =
        kind === 'exit'
          ? actions.includes('exit')
          : kind === 'return'
            ? // Answered each time the app came back; whether it did is `away`'s to say.
              true
            : actions.includes('pause') && actions.includes('resume')
      return { step, actions, ran }
    })
  return { sent, echoed, steps }
}

/**
 * What each pause took out of its round, against how long it lasted.
 *
 * A round's work is stretches between pauses, each with its own offset
 * between the round's clock and the app's, read off the ring tokens stamped
 * inside it (`workAxisSegments`). From one stretch to the next the offset
 * grows by what the pause took out. That should be how long the pause was.
 *
 * @param {string} logcatText
 * @param {ReturnType<typeof boundaryOf>[]} boundaries
 */
function pauseSection(logcatText, boundaries) {
  const spans = pauseSpans(boundaries)
  const segments = workAxisSegments(parseTokenDue(logcatText), boundaries)
  return spans.map((span) => {
    const stretches = span.roundIndex === null ? [] : (segments.get(span.roundIndex) ?? [])
    const before = stretches.find((s) => s.toMs === span.from)
    const after = stretches.find((s) => s.fromMs === span.to)
    const measured =
      before?.source === 'tokenDue' && after?.source === 'tokenDue' && before.offsetMs !== null && after.offsetMs !== null
    const lastedMs = Number.isFinite(span.to) ? r1(span.to - span.from) : null
    return {
      roundIndex: span.roundIndex,
      heldPhase: span.heldPhase,
      reason: span.reason,
      lastedMs,
      /** What it took out of the round, less what it lasted; null where no ring token stands on both sides. */
      driftMs: measured && lastedMs !== null ? r1(/** @type {number} */ (after.offsetMs) - /** @type {number} */ (before.offsetMs) - lastedMs) : null,
    }
  })
}

/**
 * Where the click was started, and — for a loop that sounds — where in the
 * loop against where the round was.
 *
 * `transport started` is the click's clock, kept even when the click is
 * muted; `loop started` is the loop that sounds, built only when it is not.
 *
 * @param {LogEvent[]} events
 */
function clickSection(events) {
  /** @type {{ phase: string, roundIndex: number, asResumed: boolean, aloud: boolean }[]} */
  const starts = []
  /** @type {{ roundIndex: number, workMs: number, loopMs: number, fromMs: number, offMs: number, asResumed: boolean }[]} */
  const loops = []
  walkPhases(events, (event, at) => {
    // Started by the resume itself: in its pass. A later start in the same
    // stretch — a section's swap — was not.
    const asResumed = at.last?.transition === 'resumed' && event.ts - at.last.ts <= SAME_PASS_MS
    if (event.tag === 'workout.transport' && event.message === 'transport started') {
      starts.push({ phase: at.phase, roundIndex: at.roundIndex, asResumed, aloud: false })
    }
    // The loop is built by the start that has just been logged.
    if (event.tag === 'workout.metronome' && event.message === 'loop started' && starts.length > 0) {
      starts[starts.length - 1].aloud = true
    }
    if (event.tag === 'workout.metronome' && event.message === 'loop started' && at.phase === 'work' && at.last) {
      const loopMs = numField(event.body, 'durationMs')
      if (!finite(loopMs) || /** @type {number} */ (loopMs) <= 0 || !finite(at.last.workElapsedMs)) return
      // Where the round's clock stood as the loop was started: the boundary
      // that opened this stretch carries it, and the loop is started in its pass.
      const workMs = /** @type {number} */ (at.last.workElapsedMs) + (event.ts - at.last.ts)
      const fromMs = numField(event.body, 'fromMs') ?? 0
      const turn = (((workMs - fromMs) % loopMs) + loopMs) % loopMs
      loops.push({
        roundIndex: at.roundIndex,
        workMs: r1(workMs),
        loopMs: /** @type {number} */ (loopMs),
        fromMs: r1(fromMs),
        offMs: r1(Math.min(turn, loopMs - turn)),
        asResumed,
      })
    }
  })
  return {
    starts: starts.length,
    outsideWork: starts.filter((s) => s.phase !== 'work'),
    /** Loops that sounded: none when the click is muted, which builds no loop. */
    loops: loops.length,
    offRings: loops.filter((l) => l.offMs > CLICK_OFF_RINGS_MS),
    worstOffMs: loops.length === 0 ? null : Math.max(...loops.map((l) => l.offMs)),
  }
}

/**
 * What was sent, or began to sound, while the workout was paused.
 *
 * @param {LogEvent[]} events
 * @param {import('./pauses.mjs').PauseSpan[]} spans on the app's clock
 * @param {ReturnType<typeof boundaryOf>[]} boundaries
 */
function pausedSection(events, spans, boundaries) {
  // The observer logs whole milliseconds, so what the resume itself starts
  // can read a fraction before the resume's own record. Inside means before
  // the last millisecond of the pause.
  const inside = (/** @type {number} */ at) =>
    spans.find((s) => at > s.from && at < s.to - OBSERVER_ROUNDING_MS) ?? null
  /**
   * The boundary a pause crossed as it began, if it did. A pause counts the
   * time up to the tap before it holds, and in a round's last tick that ends
   * the round: the bell is rung in the pass that pauses, and is meant.
   */
  const crossedBy = (/** @type {import('./pauses.mjs').PauseSpan} */ span) =>
    boundaries
      .filter((b) => b.transition === 'work-entered' || b.transition === 'rest-entered' || b.transition === 'completed')
      .map((b) => /** @type {number} */ (b.monotonicTimeMs))
      .find((at) => finite(at) && at <= span.from && span.from - at <= SAME_PASS_MS) ?? null
  /** @type {{ what: string, how: 'sent' | 'began', intoPauseMs: number, soundedMs: number | null }[]} */
  const started = []
  for (const e of events) {
    if (e.tag !== 'workout.voice.observed') continue
    const dispatchMs = numField(e.body, 'dispatchMs')
    const onsetMs = numField(e.body, 'onsetMs')
    const endMs = numField(e.body, 'endMs')
    const what = `${extractField(e.body, 'kind') ?? 'clip'} ${extractField(e.body, 'label') ?? ''}`.trim()
    const sent = finite(dispatchMs) ? /** @type {number} */ (dispatchMs) : null
    const onset = finite(onsetMs) ? /** @type {number} */ (onsetMs) : null
    // The pause it was sent in, or else the one it first sounded in.
    const span = (sent !== null ? inside(sent) : null) ?? (onset !== null ? inside(onset) : null)
    if (!span) continue
    // A bell marks a boundary that has already happened; rung before the
    // pause, it rings out. Bells are judged where bells are.
    if (extractField(e.body, 'label') === 'bell' && sent !== null && sent <= span.from + SAME_PASS_MS) continue
    const edge = crossedBy(span)
    if (edge !== null && sent !== null && sent >= edge - 1 && sent <= span.from + SAME_PASS_MS) continue
    if (sent !== null && sent - span.from > SAME_PASS_MS) {
      started.push({ what, how: 'sent', intoPauseMs: r1(sent - span.from), soundedMs: null })
      continue
    }
    if (onset === null || onset <= span.from) continue
    // Sent before the pause and first heard inside it. A clip the pause
    // caught as it started is stopped at once; one that sounds on was not.
    const soundedMs = Math.min(finite(endMs) ? /** @type {number} */ (endMs) : span.to, span.to) - onset
    if (soundedMs > SAME_PASS_MS) {
      started.push({ what, how: 'began', intoPauseMs: r1(onset - span.from), soundedMs: r1(soundedMs) })
    }
  }
  const stampedIn = (/** @type {string} */ tag) =>
    events.filter((e) => {
      if (e.tag !== tag) return false
      const at = numField(e.body, 'monotonicTimeMs')
      const span = finite(at) ? inside(/** @type {number} */ (at)) : null
      return span !== null && /** @type {number} */ (at) - span.from > SAME_PASS_MS
    }).length
  return {
    started,
    /** Calls and lead-ins the runner sent, and rings that fell due, inside a pause. */
    dispatched: stampedIn('workout.clickScript.dispatch'),
    rings: stampedIn('workout.cue.tokenDue'),
  }
}

/** The ceremonies that say they were resumed in place, and the line that states each one's length. */
const CEREMONIES = [
  { tag: 'workout.recovery', name: 'rest line', playing: 'recovery playing', resumed: 'recovery resumed in place' },
  { tag: 'workout.warn', name: 'countdown', playing: 'round warning playing', resumed: 'round warning resumed in place' },
]

/**
 * Ceremonies taken up again after they had finished.
 *
 * A ceremony says how long it is when it is loaded, when it starts, and when
 * a pause holds it and lets it go. One whose stated length ran out long
 * before a pause was never held by it: "resumed in place" then plays a line
 * the athlete has already heard.
 *
 * @param {LogEvent[]} events
 * @param {import('./pauses.mjs').PauseSpan[]} spans on the log's clock
 */
function retakenSection(events, spans) {
  /** @type {{ name: string, roundIndex: number, afterEndMs: number }[]} */
  const retaken = []
  /** @type {Map<string, { plannedMs: number | null, startedAt: number | null }>} */
  const state = new Map()
  walkPhases(events, (event, at) => {
    const ceremony = CEREMONIES.find((c) => c.tag === event.tag)
    if (!ceremony) return
    const now = state.get(ceremony.tag) ?? { plannedMs: null, startedAt: null }
    const plannedMs = numField(event.body, 'plannedMs')
    if (finite(plannedMs)) state.set(ceremony.tag, { plannedMs: /** @type {number} */ (plannedMs), startedAt: null })
    else if (event.message === ceremony.playing) state.set(ceremony.tag, { ...now, startedAt: event.ts })
    else if (event.message === ceremony.resumed && now.plannedMs !== null && now.startedAt !== null) {
      // Time it has had to play: since it started, less what it was held.
      const playedMs = event.ts - now.startedAt - pausedBetween(spans, now.startedAt, event.ts)
      const afterEndMs = playedMs - now.plannedMs
      if (afterEndMs > FINISHED_MARGIN_MS) retaken.push({ name: ceremony.name, roundIndex: at.roundIndex, afterEndMs: r1(afterEndMs) })
    }
  })
  return retaken
}

const SOUNDING = ['pool', 'oneShots', 'clickScripts', 'metronome', 'walkout', 'countdown', 'restLine']

/**
 * Each time the app went away and came back: what the workout did meanwhile,
 * and what it was doing on return.
 *
 * @param {LogEvent[]} events
 * @param {import('./pauses.mjs').PauseSpan[]} spans on the app's clock
 */
function awaySection(events, spans) {
  const stamp = (/** @type {LogEvent} */ e) => /** @type {number} */ (numField(e.body, 'monotonicTimeMs'))
  const states = events.filter((e) => e.tag === 'workout.qa.appState' && finite(stamp(e)))
  const fired = (/** @type {string} */ tag, /** @type {number} */ from, /** @type {number} */ to) =>
    events.filter((e) => e.tag === tag && stamp(e) > from + SAME_PASS_MS && stamp(e) < to).length
  /** @type {any[]} */
  const absences = []
  /** @type {{ leftAt: number, phase: string } | null} */
  let gone = null
  for (const e of states) {
    const state = extractField(e.body, 'state')
    if (state !== 'active') {
      gone ??= { leftAt: stamp(e), phase: extractField(e.body, 'phase') ?? '' }
      continue
    }
    if (!gone) continue
    const { leftAt, phase } = gone
    const backAt = stamp(e)
    gone = null
    const probe = events.find((x) => x.tag === 'workout.qa.afterReturn' && stamp(x) >= backAt)
    const answer = events.find(
      (x) => x.tag === 'workout.qa.script' && (extractField(x.body, 'step') ?? '').startsWith('return~') && stamp(x) >= backAt,
    )
    const sounding = probe
      ? SOUNDING.filter((key) => {
          const value = new RegExp(`${key}:\\s*(true|false|[0-9]+)`).exec(probe.body)?.[1]
          return value !== undefined && value !== 'false' && value !== '0'
        })
      : null
    absences.push({
      phaseAtLeaving: phase,
      goneMs: r1(backAt - leftAt),
      /** How much of the absence the workout's clock ran. */
      countedMs: r1(backAt - leftAt - pausedBetween(spans, leftAt, backAt)),
      heldBy: spans.find((s) => s.from <= backAt && s.to > leftAt)?.reason ?? null,
      firedWhileGone: {
        calls: fired('workout.clickScript.dispatch', leftAt, backAt),
        rings: fired('workout.cue.tokenDue', leftAt, backAt),
      },
      /** The session's phase half a second after the return, by the app's own probe; null with no probe record. */
      phaseOnReturn: probe ? (extractField(probe.body, 'phase') ?? null) : null,
      soundingOnReturn: sounding,
      answered: answer ? (extractField(answer.body, 'action') ?? null) : null,
    })
  }
  return absences
}

/**
 * The last bell, when the screen was left inside it.
 *
 * @param {LogEvent[]} events
 * @param {number} appMinusWall
 */
function closingBellSection(events, appMinusWall) {
  const exit = events.find((e) => e.tag === 'workout.qa.script' && extractField(e.body, 'action') === 'exit')
  if (!exit) return null
  const exitAt = numField(exit.body, 'monotonicTimeMs') ?? exit.ts + appMinusWall
  const done = events
    .filter((e) => e.tag === 'workout.round.boundary' && extractField(e.body, 'transition') === 'completed')
    .map((e) => numField(e.body, 'monotonicTimeMs'))
    .find(finite)
  const bells = events.filter((e) => e.tag === 'workout.voice.bell' && e.ts >= exit.ts)
  const spared = bells.find((e) => e.message.includes('spared'))
  const freed = bells.find((e) => e.message.includes('freed'))
  // The last bell sent before the exit, and what the observer saw of it: a
  // player sounds some time after it is told to, so "its length has passed
  // since it was rung" is not "it has rung out".
  const rung = events.filter((e) => e.tag === 'workout.voice.play' && e.ts <= exit.ts && extractField(e.body, 'asset') === 'bell').at(-1)
  const playId = rung ? extractField(rung.body, 'playId') : undefined
  const seen = playId ? events.find((e) => e.tag === 'workout.voice.observed' && extractField(e.body, 'playId') === playId) : undefined
  const onsetLatencyMs = seen ? numField(seen.body, 'onsetLatencyMs') : undefined
  const positionAtOnsetMs = seen ? (numField(seen.body, 'positionAtOnsetMs') ?? 0) : 0
  const lengthMs = seen ? numField(seen.body, 'expectedDurationMs') : undefined
  return {
    /** How long after it was rung the bell needed to be left alone to ring out, by the observer; null without one. */
    needsMs: finite(onsetLatencyMs) && finite(lengthMs) ? r1(/** @type {number} */ (onsetLatencyMs) - positionAtOnsetMs + /** @type {number} */ (lengthMs)) : null,
    leftAfterMs: finite(done) ? r1(exitAt - /** @type {number} */ (done)) : null,
    spared: spared
      ? { sinceRungMs: numField(spared.body, 'sinceRungMs') ?? null, ringsForMs: numField(spared.body, 'ringsForMs') ?? null }
      : null,
    freedAfterMs: freed ? (numField(freed.body, 'sinceRungMs') ?? null) : null,
    /**
     * Where the bell's playhead was when it was freed, and the clip's length,
     * as the app says (since 1df5fbc2); nulls from a build before.
     */
    freedAtPositionMs: freed ? (numField(freed.body, 'positionMs') ?? null) : null,
    clipLengthMs: freed ? (numField(freed.body, 'lengthMs') ?? null) : null,
  }
}

/**
 * Everything a scripted drive must show, as numbers.
 *
 * @param {string} logcatText the capture
 * @param {{ script: string }} sent what the drive's link carried
 */
export function scriptedDriveReport(logcatText, { script }) {
  const events = logEvents(logcatText)
  const boundaries = events.filter((e) => e.tag === 'workout.round.boundary').map(boundaryOf)
  const onApp = pauseSpans(boundaries)
  const onLog = pauseSpans(boundaries, 'ts')
  const appMinusWall =
    median(boundaries.filter((b) => finite(b.monotonicTimeMs)).map((b) => /** @type {number} */ (b.monotonicTimeMs) - b.ts)) ?? 0
  return {
    script: scriptSection(events, script),
    pauses: pauseSection(logcatText, boundaries),
    click: clickSection(events),
    paused: pausedSection(events, onApp, boundaries),
    retaken: retakenSection(events, onLog),
    away: awaySection(events, onApp),
    closingBell: closingBellSection(events, appMinusWall),
  }
}

const secs = (/** @type {number} */ ms) => `${Math.round(ms / 100) / 10} s`

/**
 * The report's word.
 *
 * Hard findings fail the drive. Soft ones are what the app did that the log
 * cannot prove was heard — the PC suite listens for those.
 *
 * @param {ReturnType<typeof scriptedDriveReport>} report
 * @param {{ absences?: number }} [expected] how many times the driver was to send the app away
 * @returns {{ hard: string[], soft: string[] }}
 */
export function scriptedDriveVerdict(report, { absences = 0 } = {}) {
  /** @type {string[]} */
  const hard = []
  /** @type {string[]} */
  const soft = []
  const { script, pauses, click, paused, retaken, away, closingBell } = report

  if (script.echoed !== script.sent) {
    hard.push(
      `the build did not take the script: the link carried "${script.sent}" and the app says it will run ${script.echoed === null ? 'none — a build from before scripts ignores the parameter' : `"${script.echoed}"`}`,
    )
  }
  const undone = script.steps.filter((s) => !s.ran)
  if (undone.length > 0) {
    const first = undone[0]
    hard.push(
      `${undone.length} of the script's ${script.steps.length} step(s) left no record of being done — first: ${first.step}${first.actions.length > 0 ? ` (${first.actions.join(', ')})` : ''}`,
    )
  }

  const drifted = pauses.filter((p) => p.driftMs !== null && Math.abs(p.driftMs) > PAUSE_DRIFT_HARD_MS)
  if (drifted.length > 0) {
    const worst = [...drifted].sort((a, b) => Math.abs(/** @type {number} */ (b.driftMs)) - Math.abs(/** @type {number} */ (a.driftMs)))[0]
    const drift = /** @type {number} */ (worst.driftMs)
    hard.push(
      `${drifted.length} pause(s) did not take out of the round what they lasted — worst: a pause of round ${(worst.roundIndex ?? 0) + 1} lasted ${worst.lastedMs} ms and ${drift > 0 ? `lost the round ${drift} ms more` : `was counted as ${-drift} ms of work`}`,
    )
  }

  if (click.outsideWork.length > 0) {
    const first = click.outsideWork[0]
    hard.push(
      `the click was started ${click.outsideWork.length} time(s) outside a round${click.outsideWork.some((s) => s.aloud) ? ', aloud' : ''} — first: in ${placeName(first.phase, first.roundIndex)}${first.asResumed ? ', as a pause was resumed' : ''}`,
    )
  }
  if (click.offRings.length > 0) {
    const worst = [...click.offRings].sort((a, b) => b.offMs - a.offMs)[0]
    hard.push(
      `the click was started ${click.offRings.length} time(s) out of its place in the round — worst: ${worst.offMs} ms off, ${secs(worst.workMs)} into round ${worst.roundIndex + 1}${worst.asResumed ? ', as a pause was resumed' : ''} (a loop of ${worst.loopMs} ms started at ${worst.fromMs} ms)`,
    )
  }

  if (paused.started.length > 0) {
    const first = paused.started[0]
    hard.push(
      `${paused.started.length} clip(s) ${first.how === 'sent' ? 'were sent' : 'began to sound'} while the workout was paused — first: ${first.what}, ${first.intoPauseMs} ms into a pause${first.soundedMs === null ? '' : `, sounding for ${first.soundedMs} ms of it`}`,
    )
  }
  if (paused.dispatched > 0 || paused.rings > 0) {
    hard.push(`${paused.dispatched} call(s) or lead-in(s) were sent and ${paused.rings} ring(s) fell due while the workout was paused`)
  }

  for (const again of retaken) {
    soft.push(
      `the ${again.name} of ${placeName('rest', again.roundIndex)} was taken up again ${secs(again.afterEndMs)} after it had finished — where that plays, it is said twice`,
    )
  }

  if (away.length < absences) {
    hard.push(`the driver was to send the app away ${absences} time(s), and the app saw ${away.length}`)
  }
  away.forEach((absence, index) => {
    const which = `absence ${index + 1} (${secs(absence.goneMs)}, left in ${absence.phaseAtLeaving || 'an unknown phase'})`
    if (absence.countedMs > SAME_PASS_MS) {
      hard.push(`${which}: the workout ran on for ${secs(absence.countedMs)} of it — time away was counted`)
    }
    const { calls, rings } = absence.firedWhileGone
    if (calls + rings > 0) hard.push(`${which}: ${calls} call(s) were sent and ${rings} ring(s) fell due before the app said it was back`)
    if (absence.phaseOnReturn === null) {
      hard.push(`${which}: the app did not say what it was doing after its return`)
    } else if (absence.phaseOnReturn !== 'paused') {
      hard.push(`${which}: back, the workout was in ${absence.phaseOnReturn}, not paused`)
    } else if (absence.soundingOnReturn && absence.soundingOnReturn.length > 0) {
      hard.push(`${which}: back, with the workout paused, these were sounding: ${absence.soundingOnReturn.join(', ')}`)
    }
  })

  if (closingBell) {
    const { leftAfterMs, spared, freedAfterMs } = closingBell
    if (leftAfterMs !== null && leftAfterMs > LEAVE_INSIDE_BELL_MS) {
      soft.push(`the screen was left ${leftAfterMs} ms after the last bell — too late to be a test of it`)
    } else if (spared === null) {
      hard.push(
        `the screen was left ${leftAfterMs ?? '—'} ms into the last bell, and the app does not say it spared the bell`,
      )
    } else if (freedAfterMs === null) {
      hard.push('the last bell was spared when the screen was left, and never freed')
    } else if (closingBell.freedAtPositionMs !== null && closingBell.clipLengthMs !== null) {
      // The app's own word: where the playhead was as it let the bell go. It
      // beats any estimate from when the bell began to sound — on the
      // emulator the observer's onset arrives late, and read a bell that rang
      // to its end (1,189 of 1,180 ms) as cut by 120 ms.
      const leftMs = closingBell.clipLengthMs - closingBell.freedAtPositionMs
      if (leftMs > BELL_END_ALLOWANCE_MS) {
        hard.push(
          `the last bell was freed with ${r1(leftMs)} ms of its ${closingBell.clipLengthMs} still to play (its playhead at ${closingBell.freedAtPositionMs} ms)`,
        )
      }
    } else if (closingBell.needsMs !== null && freedAfterMs < closingBell.needsMs) {
      hard.push(
        `the last bell was freed ${freedAfterMs} ms after it was rung, and it needed ${closingBell.needsMs}: it began to sound late, so its last ${r1(closingBell.needsMs - freedAfterMs)} ms were cut`,
      )
    } else if (spared.ringsForMs !== null && freedAfterMs < spared.ringsForMs) {
      hard.push(`the last bell was freed ${freedAfterMs} ms after it was rung, before its ${spared.ringsForMs} ms were out`)
    }
  }
  return { hard, soft }
}

/** The report in a line, for a suite's summary. @param {ReturnType<typeof scriptedDriveReport>} report */
export function scriptedDriveText(report) {
  const done = report.script.steps.filter((s) => s.ran).length
  const drifts = report.pauses.map((p) => p.driftMs).filter((d) => d !== null)
  const parts = [
    `${done} of ${report.script.steps.length} steps`,
    `${report.pauses.length} pause(s)${drifts.length > 0 ? `, drift ≤ ${Math.max(...drifts.map((d) => Math.abs(/** @type {number} */ (d))))} ms` : ''}`,
    `click started ${report.click.starts}×, ${report.click.outsideWork.length} outside a round`,
    ...(report.click.loops > 0 ? [`loop ≤ ${report.click.worstOffMs} ms off`] : []),
    ...(report.away.length > 0 ? [`away ${report.away.length}×`] : []),
    ...(report.closingBell ? [`left ${report.closingBell.leftAfterMs ?? '—'} ms into the last bell`] : []),
  ]
  return parts.join(' · ')
}
