/**
 * The 3rd audio track — a boxing-flavored one-bar loop that anchors
 * every ring and voice call to the master pulse (M39-V1b / #280).
 *
 * Kyle's spec (2026-08-30): 60 BPM master pulse, one call per master
 * beat when the boxer's cadence sits on the whole beat; four call
 * subdivisions when it sits on sixteenths. The click is the floor
 * both coach and chime-ins sit on — it does NOT duck under speech.
 *
 * ## Native loop only — never a JS-scheduled tick
 *
 * `IntroPlayer.ts:1-22` measured JS-side sequencing losing to
 * `didJustFinish` events landing 25 s late under workout load. A
 * metronome ridden on the JS thread would drift the same way. Every
 * subdivision is baked into the loop wav, and `createAudioPlaylist`
 * with `loop: 'single'` hands the whole cadence to the native player.
 * JS keeps exactly one job: `setVolume(v)` reacts to the volume
 * slider without restarting the loop.
 *
 * ## Failure semantics
 *
 * A `createAudioPlaylist` throw sets `available = false` and every
 * subsequent method is a no-op. The workout runs silently at the
 * click layer — never blocks a round. Mirrors `IntroPlayer`'s
 * log-and-continue posture verbatim.
 *
 * ## What this file does NOT own
 *
 * - **When to start / stop.** The runner's `applyTransitions`
 *   dispatch owns that: `work-entered` starts, `rest-entered` and
 *   the terminal phases stop, `resumed` restarts (which re-anchors
 *   the loop against the current work-elapsed offset).
 * - **Which loop to play.** The caller passes a resolved
 *   `MetronomeLoop` — `metronomeLoopFor(division, swing)` is the
 *   lookup that walks the `(division, swing) → loop` table.
 */

import { createAudioPlaylist, type AudioPlaylist } from 'expo-audio'
import { releaseAudioPlaylist } from './nativeAudioTeardown'
import { OBSERVED_PLAYLIST_UPDATE_INTERVAL_MS, type PlaybackObserver } from './PlaybackObserver'

import { logger, safe } from '@/diagnostics/logger'

import type { MetronomeLoop } from './voiceAssets/metronomeAssets'

/**
 * A single position sample from the underlying playlist's status
 * update (M39-V2 Phase W0-c-ii). The observer receives one of
 * these per native callback (~500 ms cadence per Expo Audio
 * defaults); it is expected to translate the wrapped position
 * into an absolute tick and feed it into
 * `MetronomeTransport.correct`.
 */
export interface MetronomePositionReport {
  /** From `AudioPlaylistStatus.currentTime`, in seconds (wraps per loop). */
  wrappedPositionSec: number
  /** From `AudioPlaylistStatus.duration`, in seconds. Zero while unloaded. */
  loopDurationSec: number
  /** MonotonicClock timestamp at which the status was received. */
  sampleMonotonicMs: number
}

/** Optional observer wired at start-time. */
export interface MetronomePlayerObserver {
  /** MonotonicClock — the observer supplies its own clock so the report timestamp matches the transport's domain. */
  now(): number
  /** Called on every playlist status update while the loop is playing. */
  onPositionReport(report: MetronomePositionReport): void
}

/** Minimal shape of `AudioPlaylistStatus` we consume. */
interface PlaylistStatusLike {
  currentTime: number
  duration: number
}

export class MetronomePlayer {
  private playlist: AudioPlaylist | null = null
  /** Kept for logging / debug — the loop currently loaded. */
  private loaded: MetronomeLoop | null = null
  /** `false` when the platform refused to build a playlist. Every method is a no-op after that. */
  private available = true
  private volume = 0
  /**
   * Set at start-time when the caller passes an observer; used to
   * translate playlist status updates into position reports.
   */
  private observer: MetronomePlayerObserver | null = null
  /**
   * Unsubscribe returned by `playlist.addListener('playlistStatusUpdate', ...)`.
   * Called on stop and before re-adding on a new-loop rebuild so we
   * never leak listeners across playlist rebuilds.
   */
  private unsubscribeStatus: (() => void) | null = null
  /**
   * False while a start part-way into the loop waits for its seek to land:
   * until then the playhead is still at the top, and a position report
   * would tell the transport the click is somewhere it is not.
   */
  private reporting = true
  /** Bumped on every start, so a seek that lands late cannot act for a later one. */
  private starts = 0
  /**
   * The silent timing observer (GH #291, C2), or null — distinct from the
   * transport position `observer` above. What it measures on a loop is the
   * swap gap: `workout.metronome.swap` dispatch → the new loop's first
   * `playing:true`. A loop never ends on its own, so its observation closes
   * as `timeout` one period plus grace after onset (or `released` at stop);
   * either way the onset latency is on the record.
   */
  private readonly timing: PlaybackObserver | null

  constructor(opts: { timing?: PlaybackObserver | null } = {}) {
    this.timing = opts.timing ?? null
  }

  /**
   * Start (or restart) the click at `loop`, `volume`, `fromMs` into the
   * loop. Same loop: it is taken up again there; a different loop reloads
   * the playlist.
   *
   * `fromMs` is where the round is in the loop's beat (N-29, N-30): a
   * resume or a section swap lands wherever the round is, and a loop
   * started from its top there plays its downbeat off the round's beat
   * for as long as it runs. 0 is the top, as before. Started part-way, the
   * loop is silent until its seek lands, so no stray click from the top
   * is heard, and it reports no position until then.
   *
   * Optional `observer` (M39-V2 Phase W0-c-ii) receives a position
   * report on every `playlistStatusUpdate` from the underlying
   * playlist — used by VoiceOutputExpo to feed
   * `MetronomeTransport.correct` so the JS-side tick stays in sync
   * with the native audio backend.
   */
  start(
    loop: MetronomeLoop,
    volume: number,
    observer?: MetronomePlayerObserver,
    fromMs: number = 0,
  ): void {
    if (!this.available) return
    this.volume = clampVolume(volume)
    const start = (this.starts += 1)
    const fromSec = Math.max(0, fromMs) / 1000
    const seeking = fromSec > 0
    this.reporting = !seeking
    /** Seek a playing loop to where the round is, then let it be heard. */
    const takeUp = (playlist: AudioPlaylist): void => {
      playlist.volume = 0
      void Promise.resolve(playlist.seekTo(fromSec))
        .catch(() => undefined)
        .then(() => {
          if (start !== this.starts || this.playlist !== playlist) return
          playlist.volume = this.volume
          this.reporting = true
        })
    }
    // Rebind the observer every start — a new caller (or a
    // no-observer test double) replaces the previous one. The
    // subscription itself is bound to `this.playlist` and re-added
    // whenever we build a new playlist, below.
    this.observer = observer ?? null
    if (this.loaded && this.loaded.module === loop.module) {
      // Same loop: seek to zero and resume — nothing to rebuild.
      // The status listener stays attached to the existing playlist.
      try {
        if (seeking && this.playlist) {
          // Silent BEFORE it plays: a loop played and then silenced sounds
          // its top for a moment — a stray click, off the beat.
          this.playlist.volume = 0
          this.playlist.play()
          takeUp(this.playlist)
        } else {
          this.playlist?.seekTo(0)
          this.playlist?.play()
        }
      } catch (error) {
        logger.warn('workout.metronome', 'restart failed', {
          error: safe(String(error)),
        })
      }
      return
    }
    // New loop (first start of the workout, or a division change).
    if (this.playlist !== null) {
      this.detachStatusListener()
      this.timing?.forget(this.playlist, 'released')
      releaseAudioPlaylist(this.playlist)
      this.playlist = null
    }
    try {
      this.playlist = createAudioPlaylist({
        sources: [loop.module],
        loop: 'single',
        updateInterval: this.timing ? OBSERVED_PLAYLIST_UPDATE_INTERVAL_MS : 500,
      })
      // Silent before it plays when it is to be taken up part-way (see above).
      this.playlist.volume = seeking ? 0 : this.volume
      const dispatchMs = this.timing?.nowMs()
      this.playlist.play()
      if (seeking) takeUp(this.playlist)
      this.loaded = loop
      this.attachStatusListener(this.playlist)
      const playId = this.timing?.mintPlayId('metronome') ?? null
      logger.info('workout.metronome', 'loop started', {
        division: safe(loop.division),
        swing: safe(loop.swing),
        durationMs: safe(loop.durationMs),
        // Where in the loop it was started: where the round is in its beat.
        fromMs: safe(Math.round(fromSec * 1000)),
        playId: safe(playId),
      })
      if (this.timing !== null && playId !== null && dispatchMs !== undefined) {
        this.timing.watch(
          this.playlist,
          {
            playId,
            kind: 'metronome',
            label: `loop-d${loop.division}`,
            expectedDurationMs: loop.durationMs,
            dispatchMs,
            volumeAtDispatch: this.volume,
          },
          { statusEvent: 'playlistStatusUpdate' },
        )
      }
    } catch (error) {
      // The throw may have come from the volume/play calls AFTER the field
      // was assigned, in which case a live native playlist exists. Nulling
      // the field without releasing it would orphan it permanently.
      this.detachStatusListener()
      if (this.playlist !== null) this.timing?.forget(this.playlist, 'released')
      releaseAudioPlaylist(this.playlist)
      this.available = false
      this.playlist = null
      this.loaded = null
      logger.warn(
        'workout.metronome',
        'playlist creation failed — click disabled for this session',
        {
          error: safe(String(error)),
        },
      )
    }
  }

  /**
   * Attach the `playlistStatusUpdate` listener to a fresh playlist.
   * Wrapped in try/catch — `addListener` throws on native platforms
   * that don't expose the API; a throw disables the observer for
   * this playlist but keeps audio playback working.
   */
  private attachStatusListener(playlist: AudioPlaylist): void {
    if (!this.observer) return
    const obs = this.observer
    try {
      const rawSub = (
        playlist as unknown as {
          addListener?: (
            event: 'playlistStatusUpdate',
            cb: (status: PlaylistStatusLike) => void,
          ) => { remove?: () => void } | (() => void)
        }
      ).addListener?.('playlistStatusUpdate', (status: PlaylistStatusLike) => {
        if (!this.reporting) return
        try {
          obs.onPositionReport({
            wrappedPositionSec: status.currentTime,
            loopDurationSec: status.duration,
            sampleMonotonicMs: obs.now(),
          })
        } catch (error) {
          logger.warn('workout.metronome', 'position observer threw', {
            error: safe(String(error)),
          })
        }
      })
      if (typeof rawSub === 'function') {
        this.unsubscribeStatus = rawSub
      } else if (rawSub && typeof rawSub.remove === 'function') {
        this.unsubscribeStatus = () => rawSub.remove?.()
      } else {
        this.unsubscribeStatus = null
      }
    } catch (error) {
      logger.warn('workout.metronome', 'addListener unsupported — position reports disabled', {
        error: safe(String(error)),
      })
      this.unsubscribeStatus = null
    }
  }

  /** Pause the loop if it is sounding, and change nothing else (`VoiceOutputPort.hush`). */
  hush(): void {
    try {
      if (this.playlist?.playing) this.playlist.pause()
    } catch {
      // Already gone.
    }
  }

  /** Remove the status listener if one is attached. Idempotent. */
  private detachStatusListener(): void {
    if (this.unsubscribeStatus) {
      try {
        this.unsubscribeStatus()
      } catch {
        // Already detached.
      }
      this.unsubscribeStatus = null
    }
  }

  /** Whether native reports the loop sounding right now; false if unreadable. */
  get playing(): boolean {
    try {
      return this.playlist?.playing === true
    } catch {
      return false
    }
  }

  /**
   * Stop the click. The playlist is TORN DOWN, not paused — the next
   * `work-entered` restarts fresh on the downbeat so drift cannot
   * accumulate across a rest.
   */
  stop(): void {
    // Deliberately NOT gated on `available`: a failed start can leave a
    // playlist behind, and a teardown that refuses to run is how handles
    // are stranded.
    this.detachStatusListener()
    this.observer = null
    if (this.playlist !== null) this.timing?.forget(this.playlist, 'released')
    releaseAudioPlaylist(this.playlist)
    this.playlist = null
    this.loaded = null
  }

  /**
   * Change the mixer volume without restarting the loop. The slider
   * ships with V2's global speed slider; V1b uses a static default
   * from `Volumes.metronome`.
   */
  setVolume(volume: number): void {
    if (!this.available) return
    this.volume = clampVolume(volume)
    if (this.playlist) {
      try {
        this.playlist.volume = this.volume
      } catch (error) {
        logger.warn('workout.metronome', 'setVolume failed', {
          error: safe(String(error)),
        })
      }
    }
  }

  /** Test seam. */
  isAvailable(): boolean {
    return this.available
  }
}

function clampVolume(v: number): number {
  if (!Number.isFinite(v)) return 0
  if (v < 0) return 0
  if (v > 1) return 1
  return v
}
