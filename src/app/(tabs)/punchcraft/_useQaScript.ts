/**
 * Runs a QA script on the live screen (`src/state/qaScript.ts` is the
 * language and the reason for it).
 *
 * ## From timers, never from ticks
 *
 * The runner ticks every 50 ms. A pause sent from a tick — from a store
 * update, say — lands ON a tick, where "now" and "the last tick" are the same
 * instant, and that is exactly the case that hid a pause dropping time for
 * months (N-22). An athlete's tap lands between two ticks. So each step is a
 * plain timer, started when the phase is first seen and so on no grid at all.
 *
 * ## What it does, and no more
 *
 * - When a countdown, a round or a rest is first entered, its pauses are
 *   chained: wait, pause, hold, resume, wait for the next. Each wait is
 *   measured from the previous pause's own time, so a hold does not move the
 *   pauses after it.
 * - A pause somebody else made — the athlete, the app leaving the front —
 *   is left alone: a step that falls due while the session is already paused
 *   is logged as skipped.
 * - `return`: when the app comes back to the front and finds the session
 *   paused, resume after the wait. If it is not paused, say so; that is the
 *   finding (N-24), not a script error.
 * - `exit`: when the workout ends, leave by Exit after the wait.
 *
 * Everything it does is logged as `workout.qa.script`, with the app's clock,
 * so a judge can tell a script that ran from a build that ignored it.
 */
import { useEffect, useRef } from 'react'
import { AppState } from 'react-native'

import { logger, safe } from '@/diagnostics/logger'
import type { SessionPhase } from '@domain/session/WorkoutSessionClock'
import { formatQaScript, formatQaStep, pausesFor, type QaScriptStep } from '@state/qaScript'

export interface QaScriptHost {
  /** The script to run; absent for every ordinary workout. */
  steps: readonly QaScriptStep[] | undefined
  phase: SessionPhase
  roundIndex: number
  pause(reason: 'script'): void
  resume(): void
  /** What the Exit control does. */
  exit(): void
  /**
   * The round's own clock, now, when the host can read it. A step in a round
   * is aimed by it: chained timers each fire a little late, and on an
   * emulator the lateness added up past a round's last tick, so the pause
   * meant for it fell after the bell. Absent, steps are chained as before.
   */
  workElapsedMs?: () => number
}

type Timer = ReturnType<typeof setTimeout>

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())

export function useQaScript(host: QaScriptHost): void {
  // The host's callbacks and phase change identity every render; the timers
  // must reach the latest ones.
  const hostRef = useRef(host)
  hostRef.current = host
  const timers = useRef(new Set<Timer>())
  /** The phase whose pauses are chained: `work:0`, `rest:0`, `countdown:-1`. */
  const chained = useRef<string | null>(null)
  /** True while a pause of ours is holding — the one pause `return` must not answer. */
  const holding = useRef(false)
  const exitArmed = useRef(false)

  const { steps, phase, roundIndex } = host

  useEffect(() => {
    if (!steps) return
    const mine = timers.current
    logger.info('workout.qa.script', 'script armed', {
      action: safe('armed'),
      script: safe(formatQaScript(steps)),
      steps: safe(steps.length),
      monotonicTimeMs: safe(Math.round(now())),
    })
    return () => {
      for (const timer of mine) clearTimeout(timer)
      mine.clear()
      chained.current = null
      holding.current = false
      exitArmed.current = false
    }
  }, [steps])

  useEffect(() => {
    if (!steps) return
    const later = (ms: number, run: () => void): void => {
      const timer = setTimeout(() => {
        timers.current.delete(timer)
        run()
      }, ms)
      timers.current.add(timer)
    }
    const say = (action: string, step: QaScriptStep, extra: Record<string, unknown> = {}): void => {
      logger.info('workout.qa.script', 'script step', {
        action: safe(action),
        step: safe(formatQaStep(step)),
        phase: safe(hostRef.current.phase),
        roundIndex: safe(hostRef.current.roundIndex),
        monotonicTimeMs: safe(Math.round(now())),
        ...Object.fromEntries(Object.entries(extra).map(([key, value]) => [key, safe(value)])),
      })
    }

    if (phase === 'completed') {
      chained.current = null
      const exit = steps.find((step) => step.kind === 'exit')
      if (exit && !exitArmed.current) {
        exitArmed.current = true
        later(exit.afterMs, () => {
          say('exit', exit)
          hostRef.current.exit()
        })
      }
      return
    }
    // A pause — ours or anybody's — holds the chain where it is.
    if (phase === 'paused') return
    if (phase !== 'countdown' && phase !== 'work' && phase !== 'rest') {
      // Idle or stopped: the next workout starts its chains afresh.
      chained.current = null
      exitArmed.current = false
      return
    }

    const key = `${phase}:${roundIndex}`
    // Back from a pause into the phase already chained: nothing to start.
    if (chained.current === key) return
    chained.current = key

    const pauses = pausesFor(steps, phase, roundIndex)
    const chain = (index: number, fromMs: number): void => {
      const step = pauses[index]
      if (!step) return
      // In a round, from where its clock really is; elsewhere, from the last step.
      const clock = phase === 'work' ? hostRef.current.workElapsedMs?.() : undefined
      const into = typeof clock === 'number' && Number.isFinite(clock) ? clock : fromMs
      later(Math.max(0, step.atMs - into), () => {
        // The phase moved on before this fell due, or somebody else paused.
        if (chained.current !== key) return say('missed', step)
        if (hostRef.current.phase === 'paused') {
          say('skipped', step, { why: 'already paused' })
          return chain(index + 1, step.atMs)
        }
        say('pause', step)
        holding.current = true
        hostRef.current.pause('script')
        later(step.holdMs, () => {
          say('resume', step)
          holding.current = false
          hostRef.current.resume()
          chain(index + 1, step.atMs)
        })
      })
    }
    chain(0, 0)
  }, [steps, phase, roundIndex])

  useEffect(() => {
    const answer = steps?.find((step) => step.kind === 'return')
    if (!answer || answer.kind !== 'return') return
    // Not every platform hands a subscription back (a test double, a browser
    // with no visibility API), whatever the types say.
    const subscription = AppState.addEventListener('change', (state) => {
      if (state !== 'active') return
      const timer = setTimeout(() => {
        timers.current.delete(timer)
        const paused = hostRef.current.phase === 'paused' && !holding.current
        logger.info('workout.qa.script', 'script step', {
          action: safe(paused ? 'resume' : 'nothing-to-resume'),
          step: safe(formatQaStep(answer)),
          phase: safe(hostRef.current.phase),
          roundIndex: safe(hostRef.current.roundIndex),
          monotonicTimeMs: safe(Math.round(now())),
        })
        if (paused) hostRef.current.resume()
      }, answer.afterMs)
      timers.current.add(timer)
    }) as { remove(): void } | undefined
    return () => subscription?.remove()
  }, [steps])
}
