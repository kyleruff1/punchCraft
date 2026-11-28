/**
 * What is sounding after the app has been away and come back — a QA probe.
 *
 * Android pauses every player that is playing when the app leaves the front,
 * marks it, and starts each marked one again when the app returns
 * (`expo-audio`, `AudioModule.kt`). It does not ask what state our session is
 * in, and a pause from our side does not clear its mark. So a workout that
 * was held while away could come back with its countdown or its rest line
 * talking again over a paused screen — and nothing in the app would know:
 * the timing observer has closed those plays, and a suite drives with the
 * sound off.
 *
 * This is the instrument. In QA mode it logs every change of app state, and a
 * moment after a return to the front it asks each player whether native has
 * it playing. It reads; it changes nothing. What to do about the answer is
 * decided from the answer.
 */
import { useEffect, useRef } from 'react'
import { AppState } from 'react-native'

import { logger, safe } from '@/diagnostics/logger'

/** Long enough after the return for native to have restarted what it will. */
export const QA_RETURN_PROBE_AFTER_MS = 500

/** Which players native reports as playing. */
export interface Sounding {
  pool: number
  oneShots: number
  clickScripts: number
  metronome: boolean
  walkout: boolean
  countdown: boolean
  restLine: boolean
}

const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now())

export function useQaReturnProbe(host: {
  /** QA mode, and a QA run staged: the probe is for suite drives. */
  enabled: boolean
  phase: () => string
  sounding: () => Sounding
}): void {
  const hostRef = useRef(host)
  hostRef.current = host
  const { enabled } = host

  useEffect(() => {
    if (!enabled) return
    const timers = new Set<ReturnType<typeof setTimeout>>()
    // Not every platform hands a subscription back, whatever the types say.
    const subscription = AppState.addEventListener('change', (state) => {
      logger.info('workout.qa.appState', 'app state changed', {
        state: safe(state),
        phase: safe(hostRef.current.phase()),
        monotonicTimeMs: safe(Math.round(now())),
      })
      if (state !== 'active') return
      const timer = setTimeout(() => {
        timers.delete(timer)
        const sounding = hostRef.current.sounding()
        logger.info('workout.qa.afterReturn', 'what is sounding after a return', {
          phase: safe(hostRef.current.phase()),
          pool: safe(sounding.pool),
          oneShots: safe(sounding.oneShots),
          clickScripts: safe(sounding.clickScripts),
          metronome: safe(sounding.metronome),
          walkout: safe(sounding.walkout),
          countdown: safe(sounding.countdown),
          restLine: safe(sounding.restLine),
          afterMs: safe(QA_RETURN_PROBE_AFTER_MS),
          monotonicTimeMs: safe(Math.round(now())),
        })
      }, QA_RETURN_PROBE_AFTER_MS)
      timers.add(timer)
    }) as { remove(): void } | undefined
    return () => {
      subscription?.remove()
      for (const timer of timers) clearTimeout(timer)
    }
  }, [enabled])
}
