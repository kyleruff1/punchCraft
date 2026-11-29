/**
 * Playback for the inter-round recovery walkthrough — the cornerman
 * works the corner during the 1-minute rest.
 *
 * Same doctrine as `IntroPlayer` / `RoundWarningPlayer`: the whole
 * script — every segment interleaved with its held silence — plays as
 * ONE native playlist. Five failed monitored walkouts taught this
 * project that JS-side sequencing on the dev client cannot keep audio
 * on the beat (see `IntroPlayer`'s header). The recovery corpus's
 * `pauseAfterMs` values live on disk as real silence tracks in
 * `silenceManifest.ts`, so no code steers a hold from the JS thread.
 *
 * This player is deliberately simpler than the intro's: nothing gates
 * on its end. The round warning is scheduled by remaining rest, not
 * by "the recovery finished"; the plan's fit filter guarantees the
 * whole walkthrough finishes before the warning starts. So there is no
 * completion pump and no `onComplete` — start on the first tick after
 * a short bell clearance and let the native playlist run to its end.
 *
 * The playlist itself is a `CeremonyPlaylist`; what stays here is the
 * script's source order and the bell-clearance trigger.
 */

import { CeremonyPlaylist } from './CeremonyPlaylist'
import type { PlaybackObserver } from './PlaybackObserver'

import { logger, safe } from '@/diagnostics/logger'

import type { RecoveryScript } from './voiceAssets/recoveryManifest'

/**
 * Wait for the ding to clear before the coach speaks. Kept short (1 s)
 * because the round warning owns the tail of the rest — if the
 * walkthrough starts late its whole length shifts toward the warning
 * boundary. The plan's fit budget accounts for this same 1 s.
 */
export const RECOVERY_BELL_CLEARANCE_MS = 1_000

const monotonicNowMs = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()

/** How far past its planned length a line may be and still be playing: its start, and the tracks' joins. */
const FINISHED_MARGIN_MS = 1_000

export class RecoveryPlayer {
  private readonly pl: CeremonyPlaylist
  private preparedScriptId: string | null = null

  constructor(opts: { observer?: PlaybackObserver | null } = {}) {
    this.pl = new CeremonyPlaylist(opts.observer ?? null, 'workout.recovery')
  }
  private started = false
  private paused = false
  /** When it started, and how long pauses have held it since: how long it has played. */
  private startedAtMs = 0
  private pausedAtMs = 0
  private heldMs = 0

  /**
   * Build the native playlist for a recovery script — segment / silence
   * / segment / silence / … Idempotent per scriptId; a new scriptId
   * frees the previous playlist first.
   *
   * Except once the walkthrough has started: then a different script is
   * ignored until `stop()`. The athlete can flip numbers ⇄ techniques
   * mid-rest, which hands this the other vocabulary's script for the same
   * rest. Accepting it freed the playlist that was sounding — the voice
   * stopped mid-word — and the replacement could never start, because
   * `started` is latched once per rest. The remainder of the rest was
   * silent. The new vocabulary takes effect at the next rest instead.
   */
  prepare(script: RecoveryScript): void {
    if (this.preparedScriptId === script.scriptId) return
    if (this.started) return
    const sources: number[] = []
    for (let i = 0; i < script.segments.length; i += 1) {
      const segment = script.segments[i] as RecoveryScript['segments'][number]
      sources.push(segment.module)
      const silence = this.pl.silenceTrack(segment.pauseAfterMs, {
        scriptId: safe(script.scriptId),
        segmentIndex: safe(i),
      })
      if (silence !== undefined) sources.push(silence)
    }
    const built = this.pl.build(sources, script.measuredTotalMs, 'recovery loaded', {
      scriptId: safe(script.scriptId),
      segments: safe(script.segments.length),
    })
    // The latch follows the playlist: set only when one exists, so a failed
    // build is retried on the caller's next tick rather than latched out.
    this.preparedScriptId = built ? script.scriptId : null
  }

  /**
   * Pause the rest line again if it is meant to be paused. Android restarts a
   * player that was sounding when the app left the front; this puts it back
   * (N-24). Nothing else changes: the position, and what resumes it.
   */
  hush(): void {
    if (!this.paused) return
    try {
      this.pl.pause()
    } catch {
      // Already released.
    }
  }
  /**
   * Suspend playback in place — the athlete paused mid-rest. The native
   * playlist keeps its position; the next `playIfDue` resumes it. A
   * walkthrough that has not started, or has finished, has nothing to
   * suspend.
   */
  pause(): void {
    if (!this.started || this.paused || !this.pl.loaded) return
    // A line that has finished has nothing to hold. Marked paused, the
    // resume would take it up again — and it played again, over the
    // countdown, after a pause late in the rest: 5.9 s of a line said
    // some 38 s before (findings doc §3k). Finished is judged by how long it
    // has played against its own length, not by whether the player is
    // sounding: leaving the app, Android pauses the player before the app
    // hears of it, and a line still to finish must be held all the same.
    const playedMs = monotonicNowMs() - this.startedAtMs - this.heldMs
    if (playedMs > this.pl.plannedMs + FINISHED_MARGIN_MS) return
    this.paused = true
    this.pausedAtMs = monotonicNowMs()
    this.pl.pause()
    logger.info('workout.recovery', 'recovery paused in place', {
      scriptId: safe(this.preparedScriptId),
    })
  }

  /**
   * Start the walkthrough once, after the bell has cleared. Called
   * every store tick during rest; the guard makes repeats a no-op —
   * except after a pause, where it resumes from position (the session
   * clock froze with the playlist, so alignment is preserved).
   */
  playIfDue(restElapsedMs: number, volume: number): void {
    if (!this.pl.loaded) return
    if (this.started) {
      if (!this.paused) return
      this.paused = false
      this.heldMs += monotonicNowMs() - this.pausedAtMs
      try {
        this.pl.resume(volume)
      } catch {
        // The rest continues without the walkthrough.
      }
      logger.info('workout.recovery', 'recovery resumed in place', {
        scriptId: safe(this.preparedScriptId),
      })
      return
    }
    if (restElapsedMs < RECOVERY_BELL_CLEARANCE_MS) return
    this.started = true
    this.startedAtMs = monotonicNowMs()
    this.heldMs = 0
    try {
      // Contract: the script finishes before the round warning starts —
      // the analyzer checks this play's observed end against the next
      // round-warning onset (> 0 required).
      const playId = this.pl.start(volume, {
        kind: 'recovery',
        label: this.preparedScriptId ?? 'recovery',
        playIdPrefix: 'recovery',
      })
      logger.info('workout.recovery', 'recovery playing', {
        scriptId: safe(this.preparedScriptId),
        restElapsedMs: safe(restElapsedMs),
        playId: safe(playId),
      })
    } catch (error) {
      logger.warn('workout.recovery', 'playlist play failed', {
        scriptId: safe(this.preparedScriptId),
        error: safe(String(error)),
      })
    }
  }

  /** Whether native reports the rest line sounding right now. Read by the QA return probe only. */
  get playing(): boolean {
    return this.pl.playing
  }

  /** End of rest, or unmount. Frees the playlist. Safe to call repeatedly. */
  stop(): void {
    if (this.pl.loaded) {
      logger.info('workout.recovery', 'recovery stopped', {
        scriptId: safe(this.preparedScriptId),
        wasPlaying: safe(this.started),
      })
    }
    this.pl.dispose()
    this.preparedScriptId = null
    this.started = false
    this.paused = false
  }
}
