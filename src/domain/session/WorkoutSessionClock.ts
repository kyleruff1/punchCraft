/**
 * Workout session clock (spec §18.1).
 *
 * Owns the phase machine — countdown, work, rest, paused, completed — and
 * the **work-elapsed clock the CueEngine schedules against**. That clock is
 * frozen while paused, which is the whole reason the engine needs no
 * offset-shifting logic of its own (see `CueEngine`'s header).
 *
 * ## Why this exists here
 *
 * #107 (M20-01) owns the full SessionEngine, and it has not landed. Rather
 * than block the live screen on it, this is the minimum phase machine
 * M32-08 needs, kept pure and in the domain layer so it can be swapped for
 * #107's implementation without touching the screen. It deliberately does
 * *not* cover session persistence, metrics, or the BLE-facing states — only
 * the timing the live screen and the cue engine consume.
 *
 * Time is accumulated per phase rather than compared against an absolute
 * start instant: a pause simply stops accumulating, so no paused-duration
 * offset has to be tracked and later subtracted. That difference is why a
 * long pause cannot drift the round clock.
 *
 * Pure TypeScript — no React, Expo, SQLite or BLE imports, and no
 * `Date.now()` (spec §15.1, §18.3).
 */

import type { TrackerPunchEvent } from '../punch/PunchEvent'
import {
  asMonotonicMs,
  asWorkElapsedMs,
  type MonotonicMs,
  type WorkElapsedMs,
} from '../time/clockDomains'
import type { MonotonicClock } from '../time/MonotonicClock'

export type SessionPhase =
  'idle' | 'countdown' | 'work' | 'rest' | 'paused' | 'completed' | 'cancelled'

export interface SessionRoundSpec {
  workDurationMs: number
  restAfterMs: number
}

export interface SessionSnapshot {
  phase: SessionPhase
  /** Index into the round schedule; -1 before the first round starts. */
  roundIndex: number
  roundCount: number
  /** Elapsed inside the current phase. Frozen while paused. */
  phaseElapsedMs: number
  /** Remaining in the current phase, floored at 0. */
  phaseRemainingMs: number
  /**
   * The clock the CueEngine ticks against — elapsed within the current
   * *work* interval. Holds its last value through a pause and resets at the
   * start of each round.
   */
  workElapsedMs: WorkElapsedMs
  /**
   * The phase a pause is holding — the countdown, round or rest the session
   * goes back to on resume. Null whenever the session is not paused.
   */
  heldPhase: SessionPhase | null
}

export interface SessionClockOptions {
  clock: MonotonicClock
  /** Lead-in before round 1. Doc §19 shows a countdown; 0 disables it. */
  countdownMs?: number
}

export const DEFAULT_COUNTDOWN_MS = 5_000

/** Phase transitions the runner reacts to, in the order they occurred. */
export type SessionTransition =
  | { type: 'countdown-entered' }
  | { type: 'work-entered'; roundIndex: number }
  | { type: 'rest-entered'; roundIndex: number }
  | { type: 'paused' }
  | { type: 'resumed' }
  | { type: 'completed' }
  | { type: 'cancelled' }

export class WorkoutSessionClock {
  private readonly rounds: readonly SessionRoundSpec[]
  private readonly clock: MonotonicClock
  private readonly countdownMs: number

  private phase: SessionPhase = 'idle'
  private phaseBeforePause: SessionPhase = 'idle'
  private roundIndex = -1
  private phaseElapsedMs = 0
  private workElapsedMs = 0
  private lastAdvanceAtMs: number | null = null

  constructor(rounds: readonly SessionRoundSpec[], opts: SessionClockOptions) {
    this.rounds = rounds
    this.clock = opts.clock
    this.countdownMs = opts.countdownMs ?? DEFAULT_COUNTDOWN_MS
  }

  start(): SessionTransition[] {
    if (this.phase !== 'idle') return []
    this.lastAdvanceAtMs = this.clock.now()
    this.phaseElapsedMs = 0

    if (this.countdownMs > 0) {
      this.phase = 'countdown'
      return [{ type: 'countdown-entered' }]
    }
    return this.enterWork(0)
  }

  /**
   * Accumulate real time and apply any transitions it caused.
   *
   * Returns the transitions in order, so a caller that advances by a large
   * step still sees every phase it passed through rather than only the one
   * it landed in.
   */
  advance(): SessionTransition[] {
    const now = this.clock.now()
    if (this.lastAdvanceAtMs === null) {
      this.lastAdvanceAtMs = now
      return []
    }

    const delta = Math.max(0, now - this.lastAdvanceAtMs)
    this.lastAdvanceAtMs = now

    // Paused and terminal phases accumulate nothing — this is what freezes
    // the work clock rather than any offset arithmetic.
    if (delta === 0 || !this.isRunning()) return []

    this.phaseElapsedMs += delta
    if (this.phase === 'work') this.workElapsedMs = this.phaseElapsedMs

    const transitions: SessionTransition[] = []
    // Loop, because one large delta can cross more than one boundary.
    for (;;) {
      const duration = this.currentPhaseDurationMs()
      if (duration === null || this.phaseElapsedMs < duration) break

      const overflow = this.phaseElapsedMs - duration
      transitions.push(...this.advancePhase(overflow))
      if (!this.isRunning()) break
    }

    return transitions
  }

  /**
   * Hold the session where it is.
   *
   * The time since the last tick is counted first. A pause is a tap, and
   * lands between two ticks; without this the clock froze at the tick
   * BEFORE the tap and `resume` then set the anchor to its own instant, so
   * every pause dropped up to a tick of the round — the round ran that much
   * long. It is the mirror of the round that opened a tick early (N-18).
   *
   * So a pause can cross a boundary: if the round ended since the last tick,
   * the rest is entered and THEN paused, and the transitions say so in that
   * order. If the workout ended, it is completed and there is nothing to
   * pause.
   */
  pause(): SessionTransition[] {
    if (!this.isRunning()) return []
    const crossed = this.advance()
    if (!this.isRunning()) return crossed
    this.phaseBeforePause = this.phase
    this.phase = 'paused'
    return [...crossed, { type: 'paused' }]
  }

  /**
   * Hold the workout where the last tick left it, counting nothing since.
   *
   * For the app leaving the front (N-24). An athlete's pause counts the
   * time up to the tap — the tap is now. Leaving is not: the app may hear
   * of it after its timers have already stopped, and whatever passed since
   * the last tick was not worked. So the time since that tick is dropped
   * and no boundary is crossed.
   */
  hold(): SessionTransition[] {
    if (!this.isRunning()) return []
    this.phaseBeforePause = this.phase
    this.phase = 'paused'
    return [{ type: 'paused' }]
  }

  resume(): SessionTransition[] {
    if (this.phase !== 'paused') return []
    this.phase = this.phaseBeforePause
    // Discard the paused interval rather than accumulating it.
    this.lastAdvanceAtMs = this.clock.now()
    return [{ type: 'resumed' }]
  }

  /**
   * End the rest interval now (doc §8.4, D6).
   *
   * One entry point, because there is one rest state. The three §23 rest
   * views are presentation sub-phases with no representation here, so
   * skipping "the rest" necessarily skips all three — there is nothing
   * finer to skip. Outside `rest` this does nothing: skip is not a general
   * fast-forward, and letting it shorten a *work* interval would silently
   * rewrite the workout.
   *
   * The round it opens starts NOW — see `openAtThisInstant`.
   */
  skipRest(): SessionTransition[] {
    if (this.phase !== 'rest') return []
    this.openAtThisInstant()
    return this.advancePhase(0)
  }

  /**
   * End the lead-in now — the first bell rings immediately.
   *
   * Exists for the walkout announcement: the countdown is sized as a CAP
   * (planned speech plus slack for load stalls), and the moment the coach
   * lands "Let's get started!" the screen skips the remainder. Same
   * philosophy as `skipRest`: deliberate, single-state, never a general
   * fast-forward — outside `countdown` this does nothing.
   *
   * Round 1 ALWAYS opens here on the live screen — the intro ends ahead of
   * its cap — so what this does to the anchor is what round 1 gets.
   */
  skipCountdown(): SessionTransition[] {
    if (this.phase !== 'countdown') return []
    this.openAtThisInstant()
    return this.advancePhase(0)
  }

  /** Immediate stop (doc §25) — nothing lingers. */
  cancel(): SessionTransition[] {
    if (this.phase === 'completed' || this.phase === 'cancelled') return []
    this.phase = 'cancelled'
    return [{ type: 'cancelled' }]
  }

  snapshot(): SessionSnapshot {
    const duration = this.currentPhaseDurationMs()
    return {
      phase: this.phase,
      roundIndex: this.roundIndex,
      roundCount: this.rounds.length,
      phaseElapsedMs: this.phaseElapsedMs,
      phaseRemainingMs: duration === null ? 0 : Math.max(0, duration - this.phaseElapsedMs),
      workElapsedMs: asWorkElapsedMs(this.workElapsedMs),
      heldPhase: this.phase === 'paused' ? this.phaseBeforePause : null,
    }
  }

  /**
   * The work clock's reading at a monotonic instant.
   *
   * **This is the one sanctioned conversion between the two clocks.** A cue
   * is written in work-elapsed ms (`scheduledStartMs`, `tokenOffsetsMs`, the
   * window bounds); a punch arrives stamped with `clock.now()`, which is
   * milliseconds from an arbitrary origin — app uptime, on the device. The two
   * share no origin, so subtracting one from the other is meaningless, and
   * anything that needs to ask "when in the round did this punch land" asks
   * here rather than doing arithmetic of its own.
   *
   * Projects from the last `advance()`, by the same accumulated-with-holes
   * rule `SharedWorkClock` documents for the ring: the work clock is NOT
   * `now - roundStart` (pauses accumulate nothing, `enterWork` seeds an
   * overflow), so the only honest anchor is the pair this clock last agreed
   * on — `(lastAdvanceAtMs, workElapsedMs)`. `monotonicMs` may sit slightly
   * before that anchor (an event stamped just ahead of the tick that
   * delivered it) or after it (one that landed between ticks); both project
   * correctly.
   *
   * Outside an unpaused work phase the work clock is not running, so the
   * frozen reading is returned: a punch thrown while paused happened at the
   * moment the round was paused, as far as the round is concerned.
   */
  workElapsedAt(monotonicMs: MonotonicMs): WorkElapsedMs {
    if (this.phase !== 'work' || this.lastAdvanceAtMs === null) {
      return asWorkElapsedMs(this.workElapsedMs)
    }
    return asWorkElapsedMs(this.workElapsedMs + (monotonicMs - this.lastAdvanceAtMs))
  }

  /**
   * Where in the round a punch landed — the only way to get one.
   *
   * A punch carries `receivedMonotonicTimeMs`, an uptime stamp. It is a
   * plain `number` on the event (the event type is shared with code that is
   * not ours to change), so nothing in the types marks it as the wrong clock
   * for a cue. This method is the answer to that: it takes the EVENT, reads
   * the right field itself, and returns a `WorkElapsedMs` — which is the
   * only thing the matcher will accept. A caller cannot hand it the tracker
   * timestamp by mistake, and cannot skip it and pass the stamp along.
   */
  workElapsedAtPunch(event: Pick<TrackerPunchEvent, 'receivedMonotonicTimeMs'>): WorkElapsedMs {
    return this.workElapsedAt(asMonotonicMs(event.receivedMonotonicTimeMs))
  }

  // -------------------------------------------------------------------------

  /**
   * Move the anchor to this instant, for a phase that begins between ticks.
   *
   * A skip is not synchronised to the tick. Left at the last `advance()`,
   * the anchor hands everything since that tick to the phase the skip opens:
   * the next `advance()` counted up to a tick of lead-in or rest as WORK, and
   * `workElapsedAt` read that much ahead from the first instant. The work
   * clock schedules the calls and the ring tokens and scores the punches, so
   * a round opened this way ran that far ahead of its own bell — and of the
   * rings on screen, which start from the bell — and closed that much before
   * its time. Measured on the tablet as round 1's rings 43 to 87 ms behind
   * its calls against 7 to 22 ms in later rounds (findings doc, N-18).
   *
   * `resume()` re-anchors for the same reason. What is discarded is the tail
   * of the phase being left, which is over.
   */
  private openAtThisInstant(): void {
    this.lastAdvanceAtMs = this.clock.now()
  }

  private isRunning(): boolean {
    return this.phase === 'countdown' || this.phase === 'work' || this.phase === 'rest'
  }

  /**
   * How long the phase in hand lasts — while paused, the phase being HELD.
   *
   * A paused session is part-way through a countdown, a round or a rest,
   * and how much of it is left is the one thing a paused screen has to
   * show. This answered for `paused` itself, which has no length, so
   * `snapshot()` reported nothing left and the header read 0:00 for as
   * long as the pause lasted. `advance` is unaffected: it accumulates
   * nothing while paused and never asks.
   */
  private currentPhaseDurationMs(): number | null {
    switch (this.phase === 'paused' ? this.phaseBeforePause : this.phase) {
      case 'countdown':
        return this.countdownMs
      case 'work':
        return this.rounds[this.roundIndex]?.workDurationMs ?? null
      case 'rest':
        return this.rounds[this.roundIndex]?.restAfterMs ?? null
      default:
        return null
    }
  }

  private advancePhase(overflowMs: number): SessionTransition[] {
    switch (this.phase) {
      case 'countdown':
        return this.enterWork(0, overflowMs)

      case 'work': {
        const rest = this.rounds[this.roundIndex]?.restAfterMs ?? 0
        const isLast = this.roundIndex >= this.rounds.length - 1
        // A final round with no rest ends the session rather than entering a
        // zero-length rest nobody sees.
        if (isLast && rest <= 0) return this.complete()
        if (rest <= 0) return this.enterWork(this.roundIndex + 1, overflowMs)
        this.phase = 'rest'
        this.phaseElapsedMs = overflowMs
        return [{ type: 'rest-entered', roundIndex: this.roundIndex }]
      }

      case 'rest': {
        if (this.roundIndex >= this.rounds.length - 1) return this.complete()
        return this.enterWork(this.roundIndex + 1, overflowMs)
      }

      default:
        return []
    }
  }

  private enterWork(roundIndex: number, overflowMs = 0): SessionTransition[] {
    this.roundIndex = roundIndex
    this.phase = 'work'
    this.phaseElapsedMs = overflowMs
    this.workElapsedMs = overflowMs
    return [{ type: 'work-entered', roundIndex }]
  }

  private complete(): SessionTransition[] {
    this.phase = 'completed'
    this.phaseElapsedMs = 0
    return [{ type: 'completed' }]
  }
}
