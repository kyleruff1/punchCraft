/**
 * The Voice Coach's audio implementation (M34-04, doc §18, §25).
 *
 * Implements `VoiceOutputPort` over `expo-audio` (cached clips) and
 * `expo-speech` (descriptive text only).
 *
 * ## This is the layer that owns timers, and only this layer
 *
 * D3 puts the cue clock in charge: the announcer computes deadlines and never
 * schedules. Honouring those deadlines is a transport problem, and it lives
 * here. `playAsset(id, atMs)` holds the clip until `atMs` and then plays it.
 *
 * **A deadline already past is played late, never dropped.** A punch command
 * that arrives 20 ms behind is still the punch the athlete is being asked
 * for; silence would be a worse answer than lateness. Only an explicit
 * `cancel` removes something.
 *
 * ## Preloading is mandatory, not an optimisation
 *
 * M34-01 measured 34.4 ms of jitter for a preloaded clip against 63.1 ms cold,
 * and ~24 ms more median latency. `preload()` runs during the countdown so no
 * clip is ever played cold mid-round.
 *
 * ## No-audio mode is a first-class state
 *
 * If the audio stack fails to initialise, `available` goes false, every call
 * becomes a no-op, and exactly one warning is logged. The workout stays fully
 * usable on visuals and haptics (doc §25) — a coach that cannot speak must
 * not be a workout that cannot run.
 */

import { createAudioPlayer, setAudioModeAsync, type AudioPlayer } from 'expo-audio'
import * as Speech from 'expo-speech'

import { logger, safe } from '@/diagnostics/logger'
import { assetPriority } from '@domain/coach/assetPriority'
import {
  AUDIO_PRIORITY,
  DEFAULT_VOLUMES,
  type AudioPriority,
  type CombinationVoice,
  type ToneKind,
  type VoiceAssetId,
  type VoiceOutputPort,
  type Volumes,
} from '@domain/coach/VoiceOutputPort'
import type { VoiceVocabulary } from '@domain/coach/VoiceCoachPolicy'
import {
  voiceAssetManifest,
  type PhraseForm,
  type VoiceAssetManifest,
} from './voiceAssets/manifest'
import { CALLOUT_CLIPS, type CalloutClipId } from './voiceAssets/calloutManifest'
import { MetronomePlayer, type MetronomePlayerObserver } from './MetronomePlayer'
import { releaseAudioPlayer } from './nativeAudioTeardown'
import { observedStatusReading } from './observedStatus'
import { PlaybackObserver, type ObservedKind, type ObservedRecord } from './PlaybackObserver'
import { isTimingObserverEnabled } from '@diagnostics/qaFlags'
import { MetronomeTransport } from './MetronomeTransport'
import { asMonotonicMs } from '@domain/time/clockDomains'

const TONE_ASSETS: Record<ToneKind, VoiceAssetId> = {
  ready: 'tone-ready',
  repeat: 'tone-repeat',
  warning: 'tone-warning',
}

/**
 * Chime-ins (Kyle): a coach interjection — the 30-second closer, an
 * encouragement line, a power call, a ceremony sentence — MUTES the main
 * shot-calling track while it sounds, and the calls come back at the same
 * volume after. Two takes of the same voice at once read as chaos; a
 * 0.35 duck (the first attempt) still left the finisher fighting the
 * calls under it. `co-` covers every ceremony/closer/thirty sentence.
 */
const CHIME_IN_PREFIXES = [
  'co-',
  'power-strikes',
  'double-up',
  'hands-up',
  'put-it-on-em',
  'breathe',
  'touch-and-go',
] as const

export const isChimeInAsset = (id: string): boolean =>
  CHIME_IN_PREFIXES.some((prefix) => id.startsWith(prefix))

/** Clearance after a chime-in before the calls come back. */
export const CHIME_IN_RELEASE_MS = 250

/**
 * Conservative default for the calibrated audio-output latency
 * (M39-V2 Phase 4-iii, Kyle amended blueprint §Latency-compensated
 * audio dispatch).
 *
 * Every Android device inserts a small delay between "audio player
 * asked to play" and "athlete's ear hears the first sample". The
 * dispatcher subtracts this from the desired-audible-start tick's
 * wall time so the OUTPUT lands on the tick, not the DISPATCH:
 *
 *   dispatchAtMs = timeAtTick(desiredAudibleStartTick) - calibratedLatencyMs
 *
 * Overrides ship per device family (tablet vs phone; hardware output
 * profile). This default is deliberately conservative — most Android
 * devices measure 20-60 ms; a pinch of preload compensation on a
 * device faster than expected is imperceptible, while a late clip
 * on a device slower than expected is exactly the drift Phase 4
 * exists to remove.
 */
export const DEFAULT_CALIBRATED_AUDIO_OUTPUT_LATENCY_MS = 40

/**
 * Gap after a click-script call's own duration before the cached player is
 * pre-seeked back to 0 for its next bar. Long enough to clear the clip's
 * tail, short enough to land well before the next bar (tightest stride is
 * ~2s, clips ≤2.5s but bars are seconds apart), so the repeat finds an
 * armed player and plays with no rewind wait.
 */
export const CLICK_SCRIPT_PREARM_PAD_MS = 200

/**
 * Pure helper: given the wall-clock ms at which a coach event's
 * desired audible start would land ideally (`tickTimeMs`, derived
 * from `MetronomeTransport.timeAtTick(event.desiredAudibleStartTick)`),
 * and a per-device calibration, return the ms at which the dispatch
 * should FIRE. Never negative; clamped to zero so a mis-calibrated
 * negative latency can't tell the dispatcher to fire in the past.
 */
export function latencyCompensatedDispatchMs(
  tickTimeMs: number,
  calibratedLatencyMs: number,
): number {
  if (!Number.isFinite(tickTimeMs)) {
    throw new Error(`latencyCompensatedDispatchMs: tickTimeMs must be finite, got ${tickTimeMs}`)
  }
  if (!Number.isFinite(calibratedLatencyMs) || calibratedLatencyMs < 0) {
    throw new Error(
      `latencyCompensatedDispatchMs: calibratedLatencyMs must be ≥ 0, got ${calibratedLatencyMs}`,
    )
  }
  return Math.max(0, tickTimeMs - calibratedLatencyMs)
}

/**
 * Grace after a coach clip's audible end during which the coach lane
 * still reports itself busy (M39-V2 Phase 4-ii, Kyle amended blueprint
 * §Fix release grace).
 *
 * Without a small grace, the next coach event arms exactly when the
 * previous clip's last audible sample finishes — and the next clip's
 * onset can collide with the tail decay of the previous one (the
 * "extra muted measure" bug where the coach effectively skips a beat
 * because the following armed clip immediately dropped it). 50 ms is
 * short enough to be inaudible as a pause but long enough that the
 * audio graph's own release ramp completes before the next start.
 *
 * Applied via `markBusy(durationMs)`, which advances `busyUntilMs` by
 * `durationMs + COACH_LANE_RELEASE_GRACE_MS`.
 */
export const COACH_LANE_RELEASE_GRACE_MS = 50

/**
 * How long a bell is given to ring out when its player has not reported a
 * length yet (a player reads 0 until its clip has loaded). `bell.wav` is
 * 1,180 ms, measured from the file; the three tones are 60 to 300 ms.
 */
/** How often a spared bell is asked whether it is still sounding, once its length is up (N-31). */
export const BELL_RELEASE_POLL_MS = 50
/** The longest a spared bell is kept past its length, if its player never says it has stopped. */
export const BELL_RELEASE_CAP_MS = 1_000

export const UNMEASURED_BELL_RING_MS = 1_500

/** Clips carried on the bells volume rather than the voice volume (doc §25). */
const BELL_ASSETS: ReadonlySet<VoiceAssetId> = new Set<VoiceAssetId>([
  'bell',
  'tone-ready',
  'tone-repeat',
  'tone-warning',
])

/**
 * The full arm record for one coach event (M39-V2 Phase 4-iv, Kyle
 * amended blueprint §Vocabulary switch at the next unarmed coach
 * event).
 *
 * An armed event carries THREE identities so the dispatcher and any
 * deferred callback can reason about it correctly:
 *
 *   - `eventId` — the compiled coach event's stable id.
 *   - `runId` — the coach-lane arm token; a stale runId no-ops.
 *   - `lockedVocabulary` — the dialect the event will play in.
 *     Mid-play the user cannot hijack this: a `setVocabulary` call
 *     records into `pendingVocabulary` and takes effect at the NEXT
 *     `armCoachEvent`.
 */
export interface ArmedCoachEvent {
  eventId: string
  runId: string
  lockedVocabulary: VoiceVocabulary
}

export interface VoiceOutputExpoOptions {
  manifest?: VoiceAssetManifest
  vocabulary?: VoiceVocabulary
  /** Monotonic clock. Injectable so a test can drive deadlines exactly. */
  clock?: () => number
  /** Timer seam, for the same reason. */
  schedule?: (fn: () => void, delayMs: number) => unknown
  cancelScheduled?: (handle: unknown) => void
  /** Player factory, so tests need no native binding. */
  createPlayer?: (source: number) => AudioPlayer
  /**
   * Factory for the CACHED click-script players specifically. Production
   * passes `downloadFirst: true`: these players live for the whole
   * workout and are re-seeked every bar, and in a dev client the default
   * factory streams over HTTP from Metro — where a seek is a byte-range
   * round trip that can truncate. One up-front download makes every
   * seek local. Tests inject the same mock as `createPlayer`.
   */
  createClickScriptPlayer?: (source: number) => AudioPlayer
  speaker?: Pick<typeof Speech, 'speak' | 'stop'>
  setAudioMode?: typeof setAudioModeAsync
  /**
   * Calibrated audio-output latency in milliseconds — subtracted from
   * a coach event's desired dispatch time so the audible ONSET lands
   * on the intended tick, not the dispatch call (M39-V2 Phase 4-iii,
   * Kyle amended blueprint). Defaults to
   * `DEFAULT_CALIBRATED_AUDIO_OUTPUT_LATENCY_MS`. Override per device
   * family. Must be ≥ 0.
   */
  calibratedAudioOutputLatencyMs?: number
  /**
   * Attach the silent timing observer (GH #291, plan C1): every play gets a
   * `workout.voice.observed` record with its real onset and end, on the
   * same clock as `dispatchMs`. Defaults to the persisted QA flag. Off, the
   * observer is never constructed and the player factories are untouched.
   */
  timingObserver?: boolean | (() => boolean)
}

/** Status cadence for observed players: onset/end are transition events; this only feeds the stall check. */
const OBSERVED_UPDATE_INTERVAL_MS = 40

/**
 * Clips sharing one deadline — a phrase.
 *
 * Grouped rather than scheduled individually because a combination is one
 * utterance made of several files. Emitting them separately at the same
 * instant plays them all at once: "one, one, two" becomes a single overlapped
 * noise, and the repeated "one" restarts its own player mid-word so only one
 * of them is ever heard.
 */
interface PendingGroup {
  atMs: number
  ids: VoiceAssetId[]
  priority: AudioPriority
  form: PhraseForm
  tightness: number
  handle: unknown
}

/** A clip waiting its turn inside a phrase that is already sounding. */
interface SequenceStep {
  id: VoiceAssetId
  priority: AudioPriority
  form: PhraseForm
  tightness: number
}

/**
 * Floor on the gap between clips in a phrase.
 *
 * Tightness can compress a combination a long way, but two words need some
 * separation to stay countable. Below this they stop sounding like a call and
 * start sounding like a stutter.
 */
export const MIN_CLIP_GAP_MS = 130

/**
 * Assumed clip length when the player has not reported one.
 *
 * Only reached if `duration` is still zero after load. Short enough that a
 * wrong guess runs the phrase slightly fast rather than stalling it.
 */
export const FALLBACK_CLIP_MS = 320

/**
 * How many clip players stay resident.
 *
 * Android caps how many `AudioTrack` objects an app may hold, and preloading
 * every clip in every form blew straight through it: with 48 players open,
 * creating one more failed with "Cannot create AudioTrack" and **the whole
 * app went silent** — including clips that had loaded fine. Nothing reported
 * a problem, because each individual play still looked successful.
 *
 * So players are pooled. The least recently used one is released when the cap
 * is reached, which costs that clip a cold start next time it is needed
 * (M34-01 measured cold at roughly twice the jitter of warm) and costs
 * nothing at all for the clips actually in rotation.
 *
 * Raised 16 → 24 for the live vocabulary switch: BOTH vocabularies'
 * opening clips stay warm (~20 players) so flipping numbers ⇄ techniques
 * mid-workout costs no cold start. Still far under the ~48 that broke.
 */
export const MAX_RESIDENT_PLAYERS = 24

/**
 * Resident cap for the click-script player cache (leak hunt 2026-09-05).
 *
 * Uncapped, the cache grew one native ExoPlayer + MediaSession per module
 * touched all workout (~19 by uppercut-clinic round 4). Together with the
 * word pool and one-shot leaks the app was carrying 44 live sessions —
 * hard against the ~48 that broke this device (see MAX_RESIDENT_PLAYERS)
 * — and the starved playback threads swallowed calls whole while the JS
 * side logged perfect dispatches. Eight covers a round's motifs with room;
 * a motif returning from rounds ago pays one fresh load on the already-
 * handled 'fresh' path.
 */
export const CLICK_SCRIPT_RESIDENT_CAP = 8

/**
 * Clearance after a one-shot clip's end before its player is released.
 *
 * Generous on purpose: the release is DESTRUCTIVE and every one-shot timer is
 * armed from the play() call, not from audible onset, so this pad is what
 * absorbs a `downloadFirst` player's resolve + download + prepare latency.
 */
export const ONE_SHOT_RELEASE_PAD_MS = 1_500

/**
 * Why the coach's audio stack failed, and therefore whether trying again can
 * possibly help (GH #356 follow-up, #357).
 */
export type AudioFailureClass =
  /** The device could not give us a resource right now — worth one retry. */
  | 'transient-resource'
  /** A clip is missing or unreadable — retrying re-runs the same failure. */
  | 'invalid-asset'
  /** The device cannot decode this clip — permanent for this build. */
  | 'unsupported-codec'
  /** Unclassified: retry once under a new generation, then fail closed. */
  | 'unknown'

export class VoiceOutputExpo implements VoiceOutputPort {
  private readonly manifest: VoiceAssetManifest
  private vocabulary: VoiceVocabulary
  private readonly clock: () => number
  private readonly schedule: (fn: () => void, delayMs: number) => unknown
  private readonly cancelScheduled: (handle: unknown) => void
  private readonly makePlayer: (source: number) => AudioPlayer
  private readonly makeClickScriptPlayer: (source: number) => AudioPlayer
  /** Null unless the QA flag (or the option) armed it at construction. */
  private readonly observer: PlaybackObserver | null
  /** Per-instance tag + counter: a playId is unique within one logcat capture. */
  private readonly playTag = Math.random().toString(36).slice(2, 6)
  private nextPlaySeq = 0
  private readonly speaker: Pick<typeof Speech, 'speak' | 'stop'>
  private readonly setAudioMode: typeof setAudioModeAsync

  /**
   * Resident players, in least-recently-used order.
   *
   * A `Map` iterates in insertion order, so re-inserting on use keeps the
   * oldest key first and makes eviction a single `keys().next()`.
   */
  private readonly players = new Map<string, AudioPlayer>()
  /**
   * Bell players that have been rung: when each ring began and when it ends,
   * on `clock()`.
   *
   * Read by `release()` and by nothing else. A bell is deliberately not in
   * the speech window (`busyUntilMs`) — it must never make the coach wait —
   * so that window cannot say a bell is sounding, and the teardown that
   * waits on it would cut the closing bell. This is how the teardown knows.
   */
  private readonly ringing = new Map<AudioPlayer, { rungAtMs: number; untilMs: number }>()
  private readonly durations = new Map<string, number>()
  private pending: PendingGroup[] = []
  /** Clips still to play in the phrase currently sounding. */
  private sequence: SequenceStep[] = []
  private sequenceHandle: unknown = null
  private volumes: Volumes = { ...DEFAULT_VOLUMES }
  private failed = false
  private focusHeld = false
  /**
   * The player for the combination currently being called.
   *
   * Held outside the clip pool and replaced each time: a phrase is one file
   * played once, so keeping a resident player per combination would consume
   * the very AudioTrack budget the pool exists to protect.
   */
  private phrasePlayer: AudioPlayer | null = null
  /** The sounding click-script (lead-in / rest script / call), tracked so a safety cancel can silence it (A10). */
  private clickScriptPlayer: AudioPlayer | null = null
  /** Cached click-script players by Metro module — reused via seekTo(0) so a call starts with no load latency. */
  private readonly clickScriptPlayers = new Map<number, AudioPlayer>()
  /**
   * Pre-armed click-script modules: after a call finishes, the player is
   * seeked back to 0 during the idle gap before its next bar, so the
   * repeat plays IMMEDIATELY like a fresh player rather than paying the
   * ~200ms serialized-rewind wait (the shllck-fix side effect that made
   * repeated bars land ~200ms later than a section's first bar — the
   * set-dependent drift Kyle heard, 2026-09-03). Membership = "at 0, ready".
   */
  private readonly clickScriptArmed = new Set<number>()
  /**
   * Each module's latest play generation, so a scheduled pre-arm never seeks
   * a player that has since replayed. The numbers come from one counter that
   * never restarts (`clickScriptSerial`), so clearing or deleting an entry —
   * a pause, an eviction, a one-shot release — can never let a stale timer
   * match a fresh play (N-26).
   */
  private readonly clickScriptGen = new Map<number, number>()
  private clickScriptSerial = 0

  /**
   * Strictly monotonic for the life of this instance, bumped by BOTH
   * `release()` and `preload()` and re-checked after every await, so neither
   * a released output nor a superseded preload can resurrect the pool
   * (GH #356). Never reset — a stale continuation must not be able to equal a
   * later generation by coincidence.
   */
  private generation = 0

  /**
   * Why the last failure happened, which decides whether a re-preload is
   * allowed to retry. Clearing the latch unconditionally is right for
   * transient resource exhaustion and wrong for a permanently broken asset,
   * which would otherwise spin in a recreate/fail loop forever.
   */
  private failureClass: AudioFailureClass | null = null

  /** Retries already spent on the CURRENT failure. Policy allows one. */
  private retriesSinceFailure = 0
  /**
   * Scheduled-but-unstarted combination calls, fired by `advance()` — the
   * runner's tick — NOT by wall timers.
   *
   * Two hard lessons live here. First, a SET of pending calls, not a single
   * handle: the announcer pre-schedules a burst's periodic re-calls all at
   * once (it owns no timers, D3), and a single-handle version cancelled
   * each pending call when the next was scheduled — a 30-second burst got
   * its opener and then silence. Second, no `setTimeout`: a monitored live
   * session measured RN timers stretching ~2.3x under workout load, so
   * calls scheduled 6 s out fired 60-140 s late — the coach yelling a
   * combination the screen had long moved past. The screen keeps time
   * because the session tick samples the real clock; audio joins the same
   * tick via `advance()` so the two surfaces read one rhythm map and
   * cannot drift apart.
   */
  private scheduledPhrases: Array<{ at: number; run: () => void }> = []

  /**
   * A15 (#256): "audible until" — the clock instant a coach clip that
   * is playing right now is expected to fall silent.
   *
   * Every call path that starts audible sound (`emit`, `playSequence`,
   * `playCombination.start`) advances this to `now + measuredMs` when
   * it knows the length; `markBusy` centralises that so the invariant
   * is enforced in one place. Schedulers read it through
   * `audibleUntilMs()` to defer follow-up traffic (metric flushes,
   * gap-fillers) past the current clip, and the mic-analyzer can use
   * it to distinguish an overlap from a legitimately long clip.
   *
   * NOT a mute — a chime-in is still allowed to start over a
   * combination (that is the whole point of the duck), and priorities
   * still decide what gets queued. This is timing information, not a
   * gate.
   */
  private busyUntilMs = 0

  /**
   * The current coach-lane arm id (M39-V2 Phase 4-ii). Every `arm` mints
   * a fresh id; any late finish callback that carries a stale id is
   * dropped without side effect. Null when no coach event is armed.
   *
   * The lane is EXCLUSIVE per Kyle's plan §Phase 4 — only one coach
   * event is armed at a time. Superseding an armed event is legal
   * (a chime-in or a mid-cue interrupt) — the new arm mints a new
   * runId, the old runId becomes stale, and any deferred callback
   * tied to the old runId no-ops.
   */
  private armedRunId: string | null = null

  /** Monotonic counter feeding `mintCoachRunId`. */
  private runIdCounter = 0

  /**
   * The full record of the currently-armed coach event (M39-V2
   * Phase 4-iv). Extends `armedRunId` with the vocabulary the arm
   * FROZE at — a mid-play user vocab switch reads this to know NOT
   * to hijack the in-flight event. See `armCoachEvent`.
   *
   * Null when no coach event is armed. When set, its `runId` matches
   * `armedRunId` exactly (invariant enforced at set/clear time).
   */
  private armedEvent: ArmedCoachEvent | null = null

  /**
   * The vocabulary the next UNARMED coach event will resolve into.
   * A user-facing "swap vocabulary" call sets this without touching
   * `armedEvent` — the in-flight event finishes in its own dialect,
   * the next one arms in the new dialect. No recompilation, no
   * strike-timing change (compiled timeline covers both tracks).
   */
  private pendingVocabulary: VoiceVocabulary | null = null

  /**
   * Calibrated audio-output latency for THIS device (M39-V2 Phase 4-iii).
   * Set from `VoiceOutputExpoOptions.calibratedAudioOutputLatencyMs`
   * at construction; the default is
   * `DEFAULT_CALIBRATED_AUDIO_OUTPUT_LATENCY_MS`. Read by
   * `dispatchAtMsForTickTime` when scheduling a coach event so the
   * audible onset lands on the intended tick.
   */
  private readonly calibratedLatencyMs: number

  /**
   * The 3rd audio track — a boxing-flavored one-bar loop that anchors
   * every ring and voice call to the master pulse (M39-V1b / #280).
   * Constructed once per session, shared across every round; the runner
   * calls `.start()` on `work-entered` and `.stop()` on the phase
   * transitions that end work. Public via the `metronome` port method,
   * which is optional so any pre-V1b test double compiles unchanged.
   * Constructed in the constructor, not here: it takes the timing
   * observer, which only exists once the QA flag has been read.
   */
  private readonly metronomePlayer: MetronomePlayer

  /**
   * The logical tick clock — the sole timing authority for score
   * dispatch, ring rendering, avatar frames, and tracker acceptance
   * windows (M39-V2 Phase W0-a, Kyle 2026-08-30). Held by reference
   * inside the `metronome` port so a domain consumer can read
   * `port.transport.snapshot()` without ever needing to import the
   * class.
   *
   * The transport is a pure LOGICAL clock — it has no native
   * playback and cannot touch the metronome's playlist. The coach
   * lane's `playAsset` / `playPhrase` / `playCallout` /
   * `playInstruction` paths never see this transport OR the
   * metronomePlayer: they can only affect their own player pool.
   * Isolation is preserved by construction (principle #20 of the
   * amended Timing Engine v2 plan).
   *
   * Shares the same injected clock as the rest of `VoiceOutputExpo`
   * (M39-V2 Phase W0-c-ii) so audio-position observations and the
   * transport's own `absoluteTickAt` interpretation live in one
   * time domain — the position-observer wire relies on this. The
   * transport ignores the clock's `schedule` field.
   *
   * The lambda in the constructor uses a late-bound `this.clock`
   * so the transport reads the current clock value at each call
   * rather than a snapshot from construction time — matters because
   * `this.clock` is set in the constructor body before this field
   * gets touched via the `metronome` port below.
   */
  private readonly metronomeTransport: MetronomeTransport = new MetronomeTransport({
    now: () => asMonotonicMs(this.clock()),
    schedule: () => () => {},
  })

  /**
   * Port hook for the metronome track (M39-V1b, transport added
   * M39-V2 Phase W0-a). The runner calls `start`/`stop`/`setVolume`
   * on this from its `applyTransitions` dispatch; `metronomePlayer`
   * owns the native loop underneath and `metronomeTransport` owns
   * the logical clock. When `start` is called with a `baseBpm`, the
   * transport starts alongside the loop and consumers reading
   * `transport.snapshot()` see the fresh generation. Volume defaults
   * to `Volumes.metronome` at start, and `setVolume` carries slider
   * changes without restarting the loop OR the transport.
   */
  /**
   * Monotonic timestamp at which the metronome transport last
   * started (M39-V2 Phase W0-c-ii). Zero while stopped.
   */
  private metronomeStartMonotonicMs = 0
  /**
   * Monotonic loop counter for the metronome playlist (M39-V2
   * Phase W0-c-ii hotfix). The audio backend reports a WRAPPED
   * `currentTime` per callback; the ambiguity — is loop 3 near
   * its end (currentTime ≈ 0.95) or loop 4 near its start
   * (currentTime ≈ 0.05)? — killed the translator's
   * `Math.round`-based inference under real audio load
   * (observed 60+ spurious re-anchors in 8 seconds on-tablet).
   * We track the loop count explicitly: increment when
   * `currentTime` drops sharply (from > 0.7s to < 0.3s of a
   * 1-second loop). Zero while stopped; reset on start.
   */
  private metronomeLoopCount = 0
  private metronomeLastWrappedSec = 0
  /**
   * Monotonic stamp of the previous position report. v5 counts wraps from
   * the gap BETWEEN callbacks, so it needs the previous sample time; zero
   * means "no baseline yet" (fresh start, or after stop).
   */
  private metronomeLastSampleMs = 0
  /** Where in the loop the click was started, in seconds: the transport's tick 0 is that point, not the top. */
  private metronomeFromSec = 0

  metronome = {
    start: (
      loop: {
        baseBpm: number
        module: number
        division: 1 | 2 | 3 | 4
        swing: number
        durationMs: number
      },
      volume: number,
      baseBpm?: number,
      fromMs: number = 0,
    ): void => {
      // Start the transport FIRST so a status callback firing during
      // playlist creation (unlikely but possible) sees the fresh
      // generation and non-zero ticksPerSecond.
      if (baseBpm !== undefined) {
        this.metronomeStartMonotonicMs = this.clock()
        this.metronomeLoopCount = 0
        this.metronomeLastWrappedSec = 0
        this.metronomeLastSampleMs = 0
        this.metronomeFromSec = Math.max(0, fromMs) / 1000
        this.metronomeTransport.start(baseBpm)
      }
      // MUTE-ONLY refinement (Kyle 2026-09-04, the round-open spike): a
      // muted click (volume 0 — the removable-click default) keeps the
      // logical TRANSPORT (markers / avatar clock) but never builds the
      // native playlist. A zero-volume loop bought nothing and its
      // createAudioPlaylist churn landed exactly at work-entered — the same
      // instant the opener call and first bars play — feeding the 460-977ms
      // seek stalls that mangled early-round audio. Per-section swaps at
      // volume 0 become free no-ops for the same reason.
      if (volume <= 0) return
      const observer: MetronomePlayerObserver | undefined =
        baseBpm === undefined
          ? undefined
          : {
              now: () => this.clock(),
              onPositionReport: (report) => {
                const snap = this.metronomeTransport.snapshot()
                if (snap.state !== 'running' || snap.ticksPerSecond <= 0) return
                if (!Number.isFinite(report.loopDurationSec) || report.loopDurationSec <= 0) return
                // Anchor-storm fix v2 (2026-08-31, per
                // .claude/plans/anchor-storm-notes.md).
                //
                // Attempt v1 (`floor(wallElapsedSec / loopDurationSec)`)
                // made things worse — audio startup latency (~50-200 ms)
                // caused wall time to run ahead of audio time; my
                // wall-derived loop count over-shot by 1 per loop
                // whenever cumulative drift crossed a loop boundary.
                // Result: 650 re-anchors instead of 371.
                //
                // v2: keep position-based wrap detection (audio-
                // authoritative) but fix the condition. The old
                // detector required BOTH `wrappedPositionSec < 0.4`
                // AND `lastWrapped > 0.6`. Under JS-scheduling load
                // the ~500 ms callback cadence became irregular; a
                // callback landing mid-loop-after-wrap
                // (e.g. lastWrapped=0.8 → current=0.55) DIDN'T
                // satisfy `< 0.4` and the counter fell behind.
                //
                // New condition: any BACKWARDS jump in
                // wrappedPositionSec is a wrap. Small backwards
                // jumps (< 10 % of loop, JS reordering glitches)
                // are ignored — the position keeps its last value
                // and no correction fires. Large backwards jumps
                // ARE wraps. Multi-loop skips (JS thread pause
                // longer than one loop): detect via wall time — if
                // wall elapsed since last callback > 1.5 loops, add
                // the extra loops beyond the single wrap.
                // v5 — wall-time DELTA wrap counting.
                //
                // Four previous attempts failed:
                //   v1 absolute wall time      → 650 re-anchors (worse)
                //   v2 position + wall floor   → 340
                //   v3 pure position           → 332
                //   v4 threshold 0.1 + hold    → 1954 (reverted)
                //
                // v1 and v2 both used wall time measured from
                // `metronome.start`, which is poisoned by audio-startup
                // latency: wall time crosses a loop boundary before audio
                // does, so the count runs ahead. v3/v4 used position
                // deltas alone, which the ~500 ms callback cadence on a
                // 1000 ms loop fools — a wrap observed exactly half a loop
                // backwards is ambiguous.
                //
                // The DELTA form dodges both traps. It trusts only the gap
                // BETWEEN two consecutive callbacks, never elapsed time
                // since start, so startup latency cancels out:
                //
                //   a wrap turns a forward advance A into (A − loop), so
                //   wraps = round((expectedAdvance − observedAdvance) / loop)
                //
                // `round()` gives ±half-loop tolerance — far wider than any
                // real audio-vs-wall drift — and multi-loop JS stalls fall
                // out of the same formula instead of needing a special case.
                if (this.metronomeLastSampleMs === 0) {
                  // First report of this run: establish the baseline. No
                  // delta exists yet, so no wrap can be inferred.
                  this.metronomeLastWrappedSec = report.wrappedPositionSec
                  this.metronomeLastSampleMs = report.sampleMonotonicMs
                  return
                }
                const gapMs = report.sampleMonotonicMs - this.metronomeLastSampleMs
                // Duplicate or out-of-order callback — nothing to measure.
                if (gapMs <= 0) return
                const expectedAdvanceSec = gapMs / 1000
                const observedAdvanceSec = report.wrappedPositionSec - this.metronomeLastWrappedSec
                // Guard against counting a wrap on ordinary jitter: only
                // consider one when the position actually went BACKWARDS,
                // or when more than a full loop of wall time has passed
                // (which forces at least one wrap regardless of position).
                // Without this, float noise on a forward step would round
                // to 1 and over-count — the failure mode that sank v1/v2.
                const wraps =
                  observedAdvanceSec < 0 || expectedAdvanceSec > report.loopDurationSec
                    ? Math.round((expectedAdvanceSec - observedAdvanceSec) / report.loopDurationSec)
                    : 0
                if (wraps > 0) {
                  this.metronomeLoopCount += wraps
                } else if (wraps < 0) {
                  // Audio ran backwards past a whole loop — impossible for
                  // a looping playlist. Treat as a stale callback and drop
                  // it rather than corrupt the counter.
                  return
                }
                this.metronomeLastSampleMs = report.sampleMonotonicMs
                this.metronomeLastWrappedSec = report.wrappedPositionSec
                // Less where the loop was started: the transport began at tick
                // 0 with the playhead already that far in.
                const absoluteSec =
                  this.metronomeLoopCount * report.loopDurationSec +
                  report.wrappedPositionSec -
                  this.metronomeFromSec
                const observedAbsoluteTick = absoluteSec * snap.ticksPerSecond
                this.metronomeTransport.correct({
                  observedAbsoluteTick,
                  observedAtMonotonicMs: report.sampleMonotonicMs,
                  observedGeneration: snap.generation,
                })
              },
            }
      this.metronomePlayer.start(loop, volume, observer, fromMs)
    },
    stop: (): void => {
      this.metronomePlayer.stop()
      this.metronomeTransport.stop()
      this.metronomeStartMonotonicMs = 0
      this.metronomeLoopCount = 0
      this.metronomeLastWrappedSec = 0
      this.metronomeLastSampleMs = 0
    },
    setVolume: (volume: number): void => {
      this.metronomePlayer.setVolume(volume)
    },
    transport: this.metronomeTransport,
    notifyDisruption: (reason: string): void => {
      // Pass-through to the transport (M39-V2 Phase W0-d).
      // Caller decides whether to also re-play the metronome
      // loop — this method only invalidates the JS-side
      // timeline. If the caller does restart the loop, the
      // observer wire will re-anchor via the normal correct()
      // path.
      this.metronomeTransport.notifyDisruption(reason)
    },
  }

  constructor(opts: VoiceOutputExpoOptions = {}) {
    this.manifest = opts.manifest ?? voiceAssetManifest
    this.vocabulary = opts.vocabulary ?? 'numbers'
    this.clock = opts.clock ?? (() => performance.now())
    this.schedule = opts.schedule ?? ((fn, ms) => setTimeout(fn, ms))
    this.cancelScheduled = opts.cancelScheduled ?? ((h) => clearTimeout(h as never))
    const observing =
      typeof opts.timingObserver === 'function'
        ? opts.timingObserver()
        : (opts.timingObserver ?? isTimingObserverEnabled())
    this.observer = observing
      ? new PlaybackObserver({
          clock: this.clock,
          schedule: this.schedule,
          cancelScheduled: this.cancelScheduled,
          onObserved: (record) => this.logObserved(record),
          readStatus: observedStatusReading,
        })
      : null
    this.metronomePlayer = new MetronomePlayer({ timing: this.observer })
    // Observed players report status every 40 ms while playing (stall check
    // only — onset and end are transition events). Injected factories are
    // left alone; the option is a construction-time one on the native side.
    const nativeOptions = observing ? { updateInterval: OBSERVED_UPDATE_INTERVAL_MS } : {}
    this.makePlayer = opts.createPlayer ?? ((source) => createAudioPlayer(source, nativeOptions))
    this.makeClickScriptPlayer =
      opts.createClickScriptPlayer ??
      opts.createPlayer ??
      ((source) => createAudioPlayer(source, { downloadFirst: true, ...nativeOptions }))
    this.speaker = opts.speaker ?? Speech
    this.setAudioMode = opts.setAudioMode ?? setAudioModeAsync
    const latency = opts.calibratedAudioOutputLatencyMs
    if (latency !== undefined && (!Number.isFinite(latency) || latency < 0)) {
      throw new Error(`VoiceOutputExpo: calibratedAudioOutputLatencyMs must be ≥ 0, got ${latency}`)
    }
    this.calibratedLatencyMs = latency ?? DEFAULT_CALIBRATED_AUDIO_OUTPUT_LATENCY_MS
  }

  /**
   * The calibrated audio-output latency this instance was constructed
   * with — the number the dispatcher subtracts to align audible onset
   * with the intended tick. Read-only after construction.
   */
  get calibratedAudioOutputLatencyMs(): number {
    return this.calibratedLatencyMs
  }

  /**
   * Compute the ms at which a coach event should FIRE so its audible
   * onset lands at `tickTimeMs`, honoring this instance's calibrated
   * latency. Thin wrapper around `latencyCompensatedDispatchMs` — kept
   * as an instance method so callers pipe the calibration through
   * without importing the module-level default.
   */
  dispatchAtMsForTickTime(tickTimeMs: number): number {
    return latencyCompensatedDispatchMs(tickTimeMs, this.calibratedLatencyMs)
  }

  /** False means permanent no-audio mode — the workout runs without a coach. */
  get available(): boolean {
    return !this.failed
  }

  /**
   * The instant, on `clock()`, at which the coach track is expected to
   * fall silent. Never returns a past value — a quiet coach reports 0.
   * See `busyUntilMs` and A15/#256.
   */
  audibleUntilMs(): number {
    const now = this.clock()
    return this.busyUntilMs > now ? this.busyUntilMs : 0
  }

  /**
   * How long until the coach lane falls silent; 0 if it already is.
   *
   * The subtraction lives here rather than at the call site because
   * `audibleUntilMs()` is stamped on THIS instance's clock, which defaults to
   * `performance.now()` — a caller reaching for `Date.now()` would compute a
   * garbage delay. Used to tear the pool down without cutting the coach
   * short (GH #356).
   *
   * **This is speech only.** It was written to protect the closing
   * ding-ding, and never could: bells are kept out of the busy window on
   * purpose (see `emit`), so for a bell this reads 0. `release()` spares a
   * ringing bell itself.
   */
  msUntilQuiet(): number {
    const until = this.audibleUntilMs()
    return until > 0 ? Math.max(0, until - this.clock()) : 0
  }

  /**
   * Advance `busyUntilMs` to cover a clip of `durationMs` starting now,
   * plus a `COACH_LANE_RELEASE_GRACE_MS` tail so the next armed event
   * doesn't collide with the previous clip's decay (M39-V2 Phase 4-ii
   * "extra muted measure" fix).
   *
   * A shorter clip does NOT shorten the window — if a longer clip is
   * already sounding, the earlier deadline stands.
   */
  private markBusy(durationMs: number | undefined): void {
    if (!durationMs || durationMs <= 0) return
    const end = this.clock() + durationMs + COACH_LANE_RELEASE_GRACE_MS
    if (end > this.busyUntilMs) this.busyUntilMs = end
  }

  /**
   * Mint a fresh coach-lane arm id and store it as the current
   * armed run. Every previously issued runId becomes stale and any
   * deferred callback carrying it will fail `isArmedRunId` — the
   * exclusive-lane guarantee (M39-V2 Phase 4-ii).
   *
   * Returns the new runId string. Caller passes it into any timer or
   * finish-callback that must self-check its liveness.
   */
  mintCoachRunId(): string {
    this.runIdCounter += 1
    this.armedRunId = `coach-${this.runIdCounter}`
    return this.armedRunId
  }

  /**
   * Whether the given runId is still the armed coach-lane owner. A
   * finish callback whose runId is stale should return without
   * modifying any lane state (marking busy, releasing focus, etc.);
   * see the coach-lane exclusivity contract in the plan.
   */
  isArmedRunId(runId: string): boolean {
    return this.armedRunId === runId
  }

  /**
   * Drop the current coach-lane arm without minting a new one. Used
   * when a coach event finishes cleanly and no follow-up is queued;
   * the next arm must be minted via `mintCoachRunId`. Idempotent.
   */
  clearCoachRunId(): void {
    this.armedRunId = null
    this.armedEvent = null
  }

  /**
   * Arm a compiled coach event on the exclusive lane (M39-V2 Phase 4-iv).
   *
   * Mints a fresh runId (via `mintCoachRunId`), resolves the dialect
   * from `pendingVocabulary` if a swap has been queued (else the
   * current `vocabulary`), and stores the full arm as `armedEvent`.
   * The arm's `lockedVocabulary` is FROZEN — a subsequent
   * `setVocabulary` call goes into `pendingVocabulary` and only
   * takes effect on the NEXT `armCoachEvent`. This is what preserves
   * "rep 0 finishes numbers even if the user tapped 'names' mid-play"
   * while letting rep 1 start in the new dialect.
   *
   * Returns the full `ArmedCoachEvent` so the caller can thread the
   * runId through any timers or finish callbacks that need to
   * self-check via `isArmedRunId`.
   */
  armCoachEvent(spec: { eventId: string }): ArmedCoachEvent {
    // Take the pending vocab (a user-requested swap) if one is queued
    // — the swap "commits" at the next arm. Otherwise keep the current.
    if (this.pendingVocabulary !== null) {
      this.vocabulary = this.pendingVocabulary
      this.pendingVocabulary = null
    }
    const runId = this.mintCoachRunId()
    const armed: ArmedCoachEvent = {
      eventId: spec.eventId,
      runId,
      lockedVocabulary: this.vocabulary,
    }
    this.armedEvent = armed
    return armed
  }

  /**
   * The currently-armed coach event, or null when nothing is armed.
   * Useful for dispatchers that need to inspect the frozen vocab of
   * the in-flight event without racing on it.
   */
  activeCoachArm(): ArmedCoachEvent | null {
    return this.armedEvent
  }

  /**
   * Switch the coach vocabulary. If no event is armed, the switch
   * takes effect immediately (matches V1c behaviour). If an event IS
   * armed, the switch is DEFERRED: `pendingVocabulary` records the
   * user's choice and the swap commits at the next `armCoachEvent`.
   * The in-flight event finishes in its own dialect — no mid-clip
   * hijack, no strike-timing change (M39-V2 Phase 4-iv).
   */
  setVocabulary(vocabulary: VoiceVocabulary): void {
    if (this.armedEvent !== null) {
      this.pendingVocabulary = vocabulary
      return
    }
    this.vocabulary = vocabulary
  }

  /**
   * The vocabulary the NEXT armed coach event will resolve into. When
   * a swap has been queued (armed-event-in-flight case) this reports
   * the queued dialect; otherwise it reports the current one.
   */
  nextArmVocabulary(): VoiceVocabulary {
    return this.pendingVocabulary ?? this.vocabulary
  }

  /**
   * Preload an asset in BOTH vocabularies so the runtime vocab swap
   * is free (M39-V2 Phase 4-v, Kyle amended blueprint §Preload both
   * tracks for the currently-armed cue).
   *
   * The V1c preload path already warms the opening set in both
   * dialects (see `preload()` below). This method extends the same
   * pattern to arbitrary clips: a cue about to arm calls this for
   * each of its coach events so both dialects are resident when the
   * arm fires. Idempotent — already-loaded clips are moved to the
   * MRU position of the resident pool but not re-created.
   *
   * The current vocabulary is preserved across the call; a caller
   * warming clips is not doing a real vocab switch.
   *
   * A clip a vocabulary has NO ENTRY for is skipped, silently. The caller
   * (the announcer, on every previewed cue) asks for each token of the
   * combination in `combo` form, and the fused body ids (`1b..6b`) ship
   * only as `numbers/standalone` — so for every body-shot cue this used to
   * try two clips that cannot exist and log `voice.clipMissing` for each:
   * 3,237 warnings in the last full suite (2026-09-11), across 12 of the 22
   * library workouts, for nothing anyone could hear. And `clipMissing`
   * inside a round is now a hard failure in the verifier, as it should be
   * for a clip that was going to be PLAYED. Not having a clip to warm is
   * not a clip failing to load.
   */
  preloadBothVocabsFor(id: VoiceAssetId, form: PhraseForm = 'standalone'): void {
    if (this.failed) return
    const original = this.vocabulary
    try {
      for (const vocabulary of ['numbers', 'names'] as const) {
        if (this.manifest.assets[vocabulary][form][id] === undefined) continue
        this.vocabulary = vocabulary
        this.playerFor(id, form)
      }
    } finally {
      this.vocabulary = original
    }
  }

  /**
   * Load every clip into a player.
   *
   * Called during the countdown. A single clip that fails does not fail the
   * workout: it is logged and left absent, so the coach loses one word rather
   * than its voice.
   */
  async preload(opts?: { light?: boolean }): Promise<void> {
    // Bump, never merely read: a preload that starts while an EARLIER one is
    // still suspended supersedes it, so only the newest populates the pool.
    const generation = (this.generation += 1)

    // A re-warm is a genuine RETRY — `failed` was a permanent no-audio latch
    // that nothing ever cleared, so one transient error muted the coach for
    // the rest of the session. But it is a BOUNDED retry: a missing clip or a
    // codec this device cannot decode fails identically every time, and
    // clearing the latch unconditionally would spin there forever.
    if (this.failed) {
      if (!this.mayRetryAfterFailure()) return
      this.retriesSinceFailure += 1
      this.failed = false
      this.failureClass = null
    }
    try {
      // 'mixWithOthers' until something is actually audible — asking for
      // focus while silent would duck the athlete's music for nothing.
      // But NEVER surrender held focus: expo-audio keeps ONE global
      // interruption mode (last caller wins), so a mid-workout re-preload
      // resetting to mixWithOthers would un-duck the athlete's music
      // under the coach (isolation audit, 2026-09-05).
      if (!this.focusHeld) {
        await this.setAudioMode({ playsInSilentMode: true, interruptionMode: 'mixWithOthers' })
      }
    } catch (err) {
      // The audio stack itself would not initialise. Unclassifiable from
      // here, so policy is: one retry under a new generation, then closed.
      this.fail('unknown')
      logger.warn('workout.voice.unavailable', 'audio stack failed to initialise', {
        error: safe(String(err)),
      })
      return
    }

    // Released while we were awaiting: the screen is gone, so creating the
    // pool now would leak it.
    if (generation !== this.generation) return

    // Warm the clips a round actually opens with, not every clip in every
    // form: the pool cap means preloading everything would only evict most of
    // it again, and holding that many tracks is what exhausted the device.
    //
    // `light` (leak hunt 2026-09-05): a click-minimal workout speaks no
    // per-word clips at all — its calls come from the click-script bank —
    // so the 1-6 combo warm × both vocabs was 20 resident native players
    // doing nothing. Light keeps just the round furniture warm.
    const warm: Array<[VoiceAssetId, PhraseForm]> = [
      ['bell', 'standalone'],
      ['tone-ready', 'standalone'],
      ['tone-repeat', 'standalone'],
      ['tone-warning', 'standalone'],
      ...(opts?.light
        ? []
        : (['1', '2', '3', '4', '5', '6'] as VoiceAssetId[]).map(
            (id) => [id, 'combo'] as [VoiceAssetId, PhraseForm],
          )),
    ]

    let loaded = 0
    for (const [id, form] of warm) {
      if (this.playerFor(id, form)) loaded += 1
    }

    // Both tracks loaded (Kyle's live vocabulary switch): warm the OTHER
    // vocabulary's same opening set, so the radio flip is instant. The
    // pool is keyed by vocabulary, so these coexist with the primary's.
    // Light skips it — bells and tones don't change with the vocab flip.
    if (!opts?.light) {
      const primary = this.vocabulary
      this.vocabulary = primary === 'numbers' ? 'names' : 'numbers'
      for (const [id, form] of warm) this.playerFor(id, form)
      this.vocabulary = primary
    }

    if (loaded === 0) {
      // Not one clip in the warm set could be created. That is the asset
      // layer, not the device: retrying re-runs the identical failure, so
      // this one does NOT get a second go.
      this.fail('invalid-asset')
      logger.warn('workout.voice.unavailable', 'no clips loaded; running without voice', {})
      return
    }
    // A warm that actually produced players clears the retry budget, so a
    // later, unrelated transient failure still gets its own attempt.
    this.retriesSinceFailure = 0
    this.failureClass = null
  }

  /**
   * Record a failure and its class. Kept in one place so every latch write
   * carries a reason — an unclassified `failed = true` is what made the old
   * latch permanent and unexplainable.
   */
  private fail(failureClass: AudioFailureClass): void {
    this.failed = true
    this.failureClass = failureClass
    // `retriesSinceFailure` is deliberately NOT reset here. Resetting it on
    // every failure is what makes a "bounded" retry unbounded: the retry
    // clears the latch, the next attempt fails, the counter goes back to
    // zero, and it loops forever. Only a SUCCESSFUL preload clears it.
  }

  /**
   * Whether a re-preload may clear the failure latch (§ retry policy):
   *
   *   transient-resource   one retry — the device may have freed something
   *   unknown              one retry under a new generation, then fail closed
   *   invalid-asset        never — the clip is missing or unreadable
   *   unsupported-codec    never — this device cannot decode it
   *
   * A permanent class fails CLOSED rather than looping, and the workout still
   * runs: every call is already a no-op while `failed` is set.
   */
  private mayRetryAfterFailure(): boolean {
    if (this.failureClass === 'invalid-asset' || this.failureClass === 'unsupported-codec') {
      return false
    }
    return this.retriesSinceFailure < 1
  }

  /**
   * The player for one clip, created on demand and kept in the pool.
   *
   * Returns `undefined` when the clip cannot be created at all, which is a
   * missing asset rather than a full pool — eviction happens first, so a
   * failure here is about the file.
   */
  private playerFor(id: VoiceAssetId, form: PhraseForm): AudioPlayer | undefined {
    const key = this.keyFor(id, form)
    const existing = this.players.get(key)
    if (existing) {
      // Re-insert so this key is now the most recently used.
      this.players.delete(key)
      this.players.set(key, existing)
      return existing
    }

    while (this.players.size >= MAX_RESIDENT_PLAYERS) {
      const oldest = this.players.keys().next()
      if (oldest.done) break
      const evicted = this.players.get(oldest.value)
      this.players.delete(oldest.value)
      // `remove()` alone is a registry map-delete: it frees no AudioTrack and
      // does not even stop playback, so this cap bounded the JS Map while the
      // native players accumulated until GC happened to run. That is the whole
      // #356 defect, and it made MAX_RESIDENT_PLAYERS bound nothing that
      // matters. `releaseAudioPlayer` is total and never throws.
      if (evicted !== undefined) this.observer?.forget(evicted, 'evicted')
      if (evicted !== undefined) this.ringing.delete(evicted)
      releaseAudioPlayer(evicted)
    }

    try {
      const module = this.manifest.assets[this.vocabulary][form][id]
      if (module === undefined) {
        // Only fused-body ids (`1b..6b`) can be absent from a slot:
        // they ship only in numbers/standalone. Reaching here means
        // something tried to PLAY a fused-body id under names/* or
        // numbers/combo — the warm-up no longer comes this way (see
        // `preloadBothVocabsFor`) — and logging + throw lets the
        // existing "clip did not load" path handle it uniformly.
        throw new Error(`no manifest entry for ${this.vocabulary}/${form}/${id}`)
      }
      const player = this.makePlayer(module)
      this.players.set(key, player)
      // Duration is read lazily, not here. A player reports 0 until its asset
      // has loaded, and reading it at construction meant every clip fell back
      // to the assumed length.
      this.cacheDuration(key, player)
      return player
    } catch (err) {
      logger.warn('workout.voice.clipMissing', 'clip did not load', {
        asset: safe(id),
        form: safe(form),
        error: safe(String(err)),
      })
      return undefined
    }
  }

  /**
   * Play a block-level cornerman instruction (WS4 / A23). Instructions
   * live outside the vocabulary manifest — the compile pipeline resolves
   * text → Metro module → `InstructionPayload`, and we play that module
   * directly. Chimes down like every other coach line via the standard
   * duck flow: instructions carry the same "call" volume envelope as a
   * ceremony, but they never mute other calls (they're not chime-ins;
   * they're standalone asides).
   */
  playInstruction(clip: {
    text: string
    module: number
    durationMs: number
    traceId?: string
  }): void {
    if (this.failed) return
    this.requestFocus()
    try {
      const player = this.makePlayer(clip.module)
      this.trackOneShot(player, clip.durationMs)
      player.volume = this.callsMuted() ? 0 : this.volumes.voice
      player.seekTo(0)
      // Stamped immediately before play(): the timing observer measures its
      // onset latency from THIS instant, on the same clock as cue.tokenDue.
      const dispatchMs = this.clock()
      player.play()
      this.markBusy(clip.durationMs)
      const playId = this.mintPlayId()
      logger.info('workout.voice.play', 'instruction playing', {
        kind: safe('instruction'),
        text: safe(clip.text),
        durationMs: safe(clip.durationMs),
        dispatchMs: safe(Math.round(dispatchMs)),
        traceId: safe(clip.traceId ?? null),
        volume: safe(player.volume),
        playId: safe(playId),
      })
      this.observe(player, {
        playId,
        kind: 'instruction',
        label: clip.text,
        expectedDurationMs: clip.durationMs,
        dispatchMs,
        volumeAtDispatch: player.volume,
        traceId: clip.traceId,
      })
    } catch (err) {
      logger.warn('workout.voice.playFailed', 'instruction did not play', {
        text: safe(clip.text),
        error: safe(String(err)),
      })
    }
  }

  /**
   * Play a combo-announce clip (M39-V1c Phase B).
   *
   * Mechanically identical to `playInstruction` — one-shot playback of
   * a pre-rendered wav under the voice envelope — but tagged as
   * `combo-announce` in the log stream so the analyzer/audit trail
   * can separate "coach's aside" from "coach's block-start command."
   * Same duck posture, same bus advance.
   */
  playComboAnnounce(clip: {
    text: string
    module: number
    durationMs: number
    traceId?: string
  }): void {
    if (this.failed) return
    this.requestFocus()
    try {
      const player = this.makePlayer(clip.module)
      this.trackOneShot(player, clip.durationMs)
      player.volume = this.callsMuted() ? 0 : this.volumes.voice
      player.seekTo(0)
      const dispatchMs = this.clock()
      player.play()
      this.markBusy(clip.durationMs)
      const playId = this.mintPlayId()
      logger.info('workout.voice.play', 'combo-announce playing', {
        kind: safe('combo-announce'),
        text: safe(clip.text),
        durationMs: safe(clip.durationMs),
        dispatchMs: safe(Math.round(dispatchMs)),
        traceId: safe(clip.traceId ?? null),
        // volume 0 here = born inside a chime-in duck window: this line
        // prints and the athlete hears nothing (the dead-phrasePlayer
        // restore never reaches a one-shot).
        volume: safe(player.volume),
        playId: safe(playId),
      })
      this.observe(player, {
        playId,
        kind: 'combo-announce',
        label: clip.text,
        expectedDurationMs: clip.durationMs,
        dispatchMs,
        volumeAtDispatch: player.volume,
        traceId: clip.traceId,
      })
    } catch (err) {
      logger.warn('workout.voice.playFailed', 'combo-announce did not play', {
        text: safe(clip.text),
        error: safe(String(err)),
      })
    }
  }

  /**
   * Play a click-script clip (Script Bible v2 — section lead-in or rest
   * script). Mechanically the `playComboAnnounce` shape, but the player
   * is TRACKED: these clips run 3-14 s, and an untracked one-shot would
   * keep talking over a paused or stopped workout (the A10 failure the
   * phrase player already guards against). `cancel(safety)` silences it;
   * the queue-only cancels leave a sounding script alone, same as every
   * other sounding clip.
   */
  playClickScript(
    clip: { text: string; module: number; durationMs: number; traceId?: string },
    opts?: { oneShot?: boolean },
  ): void {
    if (this.failed) return
    this.requestFocus()
    const oneShot = opts?.oneShot === true
    try {
      // Players are CACHED per module and reused via seekTo(0). The
      // original fresh-player-per-call design put ~100-200ms of load
      // latency on every call's start, which pushed real audio past the
      // markBusy window — the next call's cleanup then cut a still-
      // sounding tail (Kyle on-glass 2026-09-01: "there is a pause, but
      // the clip is truncated"). A cached player starts near-instantly;
      // replaying the SAME motif simply restarts its clip, which is the
      // per-bar cycling by definition.
      //
      // LEAK HUNT (2026-09-05, uppercut-clinic round-4 silence): "never
      // removed mid-corpus" let the cache grow one native ExoPlayer +
      // MediaSession per module ALL WORKOUT (~19 by round 4; 44 live
      // sessions app-wide starved the playback threads and the calls
      // went silent while logging "playing"). Two bounds now:
      //   - a one-shot clip (section lead-in) releases its player right
      //     after it finishes — no repeat is ever coming;
      //   - repeatable call players live in an LRU capped at
      //     CLICK_SCRIPT_RESIDENT_CAP; a motif returning from rounds ago
      //     pays one fresh load, which the 'fresh' path already handles.
      let player = this.clickScriptPlayers.get(clip.module)
      const reused = player !== undefined
      if (player) {
        // LRU touch: re-insert so Map order tracks recency, not birth.
        this.clickScriptPlayers.delete(clip.module)
        this.clickScriptPlayers.set(clip.module, player)
      } else {
        player = this.makeClickScriptPlayer(clip.module)
        this.clickScriptPlayers.set(clip.module, player)
        this.evictClickScriptPlayers(clip.module)
      }
      // A reused player is parked at end-of-stream, and `seekTo` is
      // ASYNC — firing `play()` before the rewind lands plays the
      // buffered ~50-100ms tail at EOS and stops (the 2026-09-03
      // "shllck"). Fresh players sit at 0. A PRE-ARMED player was seeked
      // back to 0 during the idle gap after its last call, so it too can
      // play immediately — that is the common per-bar-repeat path and it
      // erases the ~200ms serialized-rewind wait that made repeats drift
      // late. Only a reused, not-yet-rearmed player pays the serialized
      // rewind (fallback degrades a stalled seek to the old race, never
      // silence).
      const armed = this.clickScriptArmed.has(clip.module)
      this.clickScriptArmed.delete(clip.module)
      const gen = (this.clickScriptSerial += 1)
      this.clickScriptGen.set(clip.module, gen)
      this.clickScriptPlayer = player
      player.volume = this.callsMuted() ? 0 : this.volumes.voice
      this.markBusy(clip.durationMs)
      const target = player
      const module = clip.module
      const dispatchedAt = this.clock()
      const speak = (path: string): void => {
        // ARMED-LIE TRACER (2026-09-05): position at the instant of play.
        // The re-arm chain swallows seek failures yet still marks the
        // player armed — a wedged seek leaves it at end-of-stream, and
        // play() from there is an inaudible instant-finish that still
        // logs "playing" at correct stride. positionMs ≈ durationMs on a
        // silent rep is that wedge, named.
        const positionMs = Math.round((target.currentTime ?? 0) * 1000)
        const dispatchMs = this.clock()
        target.play()
        // RE-STAMP the busy window from the moment audio actually starts
        // (Kyle 2026-09-04, "calls out about every other set"): the
        // serialized rewind ran 460-700ms under load, so a window stamped
        // at DISPATCH expired while the clip was still talking — the next
        // call then launched over it and the overlapped pair garbled. The
        // dispatch-time stamp above still guards the rewind gap itself;
        // this one covers the real tail.
        this.markBusy(clip.durationMs)
        const playId = this.mintPlayId()
        logger.info('workout.voice.play', 'click-script playing', {
          kind: safe('click-script'),
          text: safe(clip.text),
          durationMs: safe(clip.durationMs),
          rewindMs: safe(Math.round(this.clock() - dispatchedAt)),
          // Dispatch-time volume (L1067): 0 = born under a duck window and
          // never restored — the line prints, the athlete hears nothing.
          volume: safe(target.volume),
          positionMs: safe(positionMs),
          path: safe(path),
          dispatchMs: safe(Math.round(dispatchMs)),
          traceId: safe(clip.traceId ?? null),
          playId: safe(playId),
        })
        this.observe(target, {
          playId,
          kind: 'click-script',
          label: clip.text,
          expectedDurationMs: clip.durationMs,
          dispatchMs,
          volumeAtDispatch: target.volume,
          positionAtDispatchMs: positionMs,
          path,
          traceId: clip.traceId,
        })
        // Re-arm for the next bar: once this call has finished, park the
        // player back at 0 during the idle gap so the repeat plays
        // immediately. PAUSE FIRST, then seek — a player parked "playing"
        // at end-of-stream RESUMES on a lone seekTo(0), replaying the clip
        // unlogged and stacking sections over each other (Kyle's "voice
        // storm", 2026-09-04; worst in dense sections where the replays
        // fill every gap). Pausing makes the seek a silent reposition. The
        // shllck path never exposed this because its seek is followed
        // immediately by play(). Generation-guarded so a re-dispatched
        // player is never touched; PRE_ARM_PAD clears the clip first.
        this.schedule(
          () => {
            if (this.clickScriptGen.get(module) !== gen) return
            if (oneShot) {
              // A lead-in never repeats: free the native player + media
              // session the moment the clip is done instead of parking it.
              // Gen-guarded above, so a busy-lane retry that re-dispatched
              // this module only releases on the LAST dispatch's timer.
              this.clickScriptPlayers.delete(module)
              this.clickScriptArmed.delete(module)
              this.clickScriptGen.delete(module)
              if (this.clickScriptPlayer === target) this.clickScriptPlayer = null
              this.observer?.forget(target, 'released')
              releaseAudioPlayer(target)
              return
            }
            try {
              target.pause()
            } catch {
              // Already stopped at EOS — nothing to pause.
            }
            void Promise.resolve(target.seekTo(0))
              .catch(() => undefined)
              .then(() => {
                if (this.clickScriptGen.get(module) === gen) this.clickScriptArmed.add(module)
              })
            // The pad has to fit what the timer DOES. The re-arm branch only
            // pauses and seeks, so 200 ms of clearance is plenty and landing
            // early is harmless. The one-shot branch DESTROYS the player, and
            // this timer is armed from the play() call rather than from audible
            // onset — a one-shot lead-in is always a fresh `downloadFirst`
            // player, which holds no media item at play() and only sounds once
            // Metro has delivered the whole file (lead-ins are the largest
            // clips in the bank, up to 1.4 MB). Releasing on the 200 ms pad
            // therefore truncated the tail of the whisper. This was invisible
            // before the #356 fix only because `remove()` neither stopped nor
            // freed anything, so the clip always played out — while leaking.
          },
          clip.durationMs + (oneShot ? ONE_SHOT_RELEASE_PAD_MS : CLICK_SCRIPT_PREARM_PAD_MS),
        )
      }
      if (!reused || armed) {
        speak(reused ? 'armed' : 'fresh')
      } else {
        let spoken = false
        const once = (path: string): void => {
          if (spoken) return
          spoken = true
          // The rewind is async. If the workout was paused (or the clip sent
          // again) while it settled, this play is no longer wanted: a call
          // sent just before a pause must not start inside it.
          if (this.clickScriptGen.get(module) !== gen) return
          speak(path)
        }
        const fallback = this.schedule(() => once('seek-stalled'), 750)
        // Promise.resolve tolerates a seam-injected mock whose seekTo
        // returns void; the native player returns a real Promise.
        void Promise.resolve(target.seekTo(0))
          .catch(() => undefined)
          .then(() => {
            this.cancelScheduled(fallback)
            once('rewound')
          })
      }
    } catch (err) {
      logger.warn('workout.voice.playFailed', 'click-script did not play', {
        text: safe(clip.text),
        error: safe(String(err)),
      })
    }
  }

  /**
   * Trim the click-script cache to its resident cap, oldest-first.
   *
   * Skips the module just inserted and whatever player is currently
   * sounding — evicting those would cut audio mid-clip. Everything else
   * (a pre-armed player included) reloads cleanly on its next dispatch.
   */
  private evictClickScriptPlayers(justInserted: number): void {
    if (this.clickScriptPlayers.size <= CLICK_SCRIPT_RESIDENT_CAP) return
    for (const [module, player] of this.clickScriptPlayers) {
      if (this.clickScriptPlayers.size <= CLICK_SCRIPT_RESIDENT_CAP) break
      if (module === justInserted) continue
      if (player === this.clickScriptPlayer) continue
      this.clickScriptPlayers.delete(module)
      this.clickScriptArmed.delete(module)
      this.clickScriptGen.delete(module)
      // The loop above already skips the sounding player and the one just
      // inserted, so nothing here is audible — a real release cuts nothing.
      this.observer?.forget(player, 'evicted')
      releaseAudioPlayer(player)
    }
  }

  /**
   * One-shot players (instructions, combo-announces) awaiting release.
   *
   * These used to be fire-and-forget: `makePlayer` per call, no handle
   * kept, native player + media session leaked until teardown — the
   * second contributor to the 44-session pile-up. Tracked here so each
   * frees itself after its clip and `release()` can sweep stragglers.
   */
  private readonly oneShotPlayers = new Set<AudioPlayer>()

  private trackOneShot(player: AudioPlayer, durationMs: number): void {
    this.oneShotPlayers.add(player)
    this.schedule(() => {
      this.oneShotPlayers.delete(player)
      // Fires a pad AFTER the clip's own duration, so the release is never
      // cutting audio — and `remove()` here freed nothing, which is what made
      // these "tracked" one-shots leak exactly as badly as the untracked ones
      // this Set was introduced to fix.
      this.observer?.forget(player, 'released')
      releaseAudioPlayer(player)
    }, durationMs + ONE_SHOT_RELEASE_PAD_MS)
  }

  playAsset(id: VoiceAssetId, atMs?: number): void {
    if (this.failed) return
    const priority = assetPriority(id)

    if (atMs === undefined) {
      this.emit(id, priority)
      return
    }

    const delay = atMs - this.clock()
    if (delay <= 0) {
      // Late, not dropped. The call is still the call.
      this.emit(id, priority)
      return
    }

    // Same deadline as something already waiting means the same phrase, so it
    // joins that group rather than becoming a second thing that fires at the
    // identical instant.
    const existing = this.pending.find((g) => g.atMs === atMs)
    if (existing) {
      existing.ids.push(id)
      if (priority < existing.priority) existing.priority = priority
      return
    }

    this.queueGroup(
      { atMs, ids: [id], priority, form: 'standalone', tightness: 1, handle: undefined },
      delay,
    )
  }

  /**
   * Play several clips as one call.
   *
   * A combination is one utterance, so it is delivered in the `combo` form —
   * clipped, quicker renderings of the same words — and the gap between clips
   * is scaled by `tightness` so the numbers run together the way a coach
   * calls them. A single command keeps the `standalone` form and its full
   * spacing, which is what makes one punch sound like a command rather than
   * an orphaned fragment of a combination.
   */
  playPhrase(ids: readonly VoiceAssetId[], atMs?: number, tightness = 1): void {
    if (this.failed || ids.length === 0) return
    const form: PhraseForm = ids.length > 1 ? 'combo' : 'standalone'
    const priority = ids
      .map(assetPriority)
      .reduce((lowest, each) => (each < lowest ? each : lowest), AUDIO_PRIORITY.coachingReminder)

    const steps = ids.map((id) => ({ id, priority: assetPriority(id), form, tightness }))
    const delay = atMs === undefined ? 0 : atMs - this.clock()
    if (delay <= 0) {
      // Late, not dropped. The call is still the call.
      this.playSequence(steps)
      return
    }

    this.queueGroup(
      { atMs: atMs as number, ids: [...ids], priority, form, tightness, handle: undefined },
      delay,
    )
  }

  /**
   * Length of a rendered combination, from its sidecar.
   *
   * Read from the manifest rather than from a player, so the announcer can
   * place a phrase before anything has been loaded — the timing was measured
   * at render time by the synthesizer itself.
   */
  combinationDurationMs(
    _combination: string,
    _cadence: string,
    _voice?: CombinationVoice,
  ): number | undefined {
    // Phase 5-iv retired the per-punch phrase corpus. Combination-length
    // lookups on this port now always return undefined — the announcer
    // falls through to the announce clip path (comboAnnounceManifest)
    // or leaves the block silent when no announce clip is rendered.
    return undefined
  }

  /**
   * Play a whole combination as one utterance.
   *
   * Returns false when nothing has been rendered for it, which tells the
   * announcer to fall back to the per-word path rather than leaving the
   * combination uncalled.
   */
  playCombination(
    _combination: string,
    _cadence: string,
    _atMs?: number,
    _voice?: CombinationVoice,
  ): boolean {
    // Phase 5-iv retired the per-punch phrase corpus. Announces now come
    // through `playComboAnnounce` (comboAnnounceManifest) or the
    // announcer's per-word fallback (playAsset per token). This method
    // always returns false so the announcer knows to take one of those
    // paths; the old body — including its phrase-player lifecycle,
    // launch-late telemetry, and delayed-start scheduling — is gone
    // with the corpus that fed it.
    return false
  }

  /**
   * How long a clip takes to say, once it has been loaded.
   *
   * Measured from the file rather than estimated. `CueAnnouncer` uses this to
   * place a phrase so it finishes before the combination starts, and a guessed
   * number there would misplace every call.
   */
  assetDurationMs(id: VoiceAssetId, form: PhraseForm = 'standalone'): number | undefined {
    const key = this.keyFor(id, form)
    const cached = this.durations.get(key)
    if (cached !== undefined) return cached
    // Only a resident player can be measured; asking for one here would
    // create a track just to read a number.
    const player = this.players.get(key)
    return player ? this.cacheDuration(key, player) : undefined
  }

  /**
   * Read a player's length, caching it once it becomes real.
   *
   * `duration` is in seconds and reads 0 until the asset has loaded, so a
   * zero is "not yet known" rather than "instantaneous" and must not be
   * cached — caching it would freeze every clip at the fallback length for
   * the life of the session.
   */
  private cacheDuration(key: string, player: AudioPlayer): number | undefined {
    const seconds = player.duration
    if (typeof seconds !== 'number' || !(seconds > 0)) return undefined
    const ms = Math.round(seconds * 1000)
    this.durations.set(key, ms)
    return ms
  }

  private fireGroup(group: PendingGroup): void {
    this.pending = this.pending.filter((g) => g !== group)
    this.playSequence(
      group.ids.map((each) => ({
        id: each,
        priority: assetPriority(each),
        form: group.form,
        tightness: group.tightness,
      })),
    )
  }

  private queueGroup(group: PendingGroup, delay: number): void {
    group.handle = this.schedule(() => this.fireGroup(group), delay)
    this.pending.push(group)
  }

  speak(text: string, priority: AudioPriority): void {
    if (this.failed) return
    // Descriptive only (D16). Nothing time-critical reaches this path.
    this.requestFocus()
    this.speaker.speak(text, { volume: this.volumes.voice })
    void priority
  }

  tone(kind: ToneKind): void {
    this.playAsset(TONE_ASSETS[kind])
  }

  /** Drop every scheduled-but-unstarted combination call. See the port note. */
  cancelScheduledCombinations(): void {
    this.scheduledPhrases = []
  }

  /**
   * The conductor's beat: fire every scheduled combination whose time has
   * come. Called from the workout runner's tick — the same sample that
   * advances the cue engine and the screen — so scheduled audio keeps the
   * screen's clock rather than a wall timer's (see `scheduledPhrases`).
   */
  advance(): void {
    const now = this.clock()
    if (this.scheduledPhrases.length > 0) {
      const due = this.scheduledPhrases.filter((p) => p.at <= now)
      if (due.length > 0) {
        this.scheduledPhrases = this.scheduledPhrases.filter((p) => p.at > now)
        due.sort((a, b) => a.at - b.at)
        // A13 (#267): the same synchronous loop used to fire every due
        // scheduled phrase back-to-back — each start() removed the
        // previous phrasePlayer, so of N same-tick phrases only the
        // last was audible. Now: run the earliest, and once busyUntilMs
        // has been advanced by its start() the rest re-arm for the next
        // tick. That gives phrases scheduled within the same 50 ms
        // window a chance to actually be heard in order, rather than
        // being silently swallowed.
        const first = due[0]
        if (first) {
          first.run()
          // Requeue the rest at their original time — advance() runs
          // every tick, so they'll retry immediately after busyUntilMs
          // catches up.
          const later = due.slice(1)
          if (later.length > 0) this.scheduledPhrases.push(...later)
        }
      }
    }
    // Pending groups (tones, per-word phrases) ride the tick too: the timer
    // stays as a fallback for callers with no conductor, and whichever
    // fires first removes the group so the other is a no-op.
    const dueGroups = this.pending.filter((g) => g.atMs <= now)
    for (const group of dueGroups) {
      this.cancelScheduled(group.handle)
      this.fireGroup(group)
    }
  }

  /**
   * Play clips back to back, each starting when the previous finishes.
   *
   * The whole point of grouping: a combination is one utterance. Starting the
   * next clip on a timer set from the current clip's measured length is what
   * makes "one, one, two" three audible words instead of one overlapped
   * noise — and it is what lets the same asset be said twice in a row, since
   * the second play no longer interrupts the first on the shared player.
   */
  private playSequence(steps: SequenceStep[]): void {
    if (steps.length === 0) return
    // 2026-08-31 anchor-storm loop, TRF audio-doubling fix.
    //
    // Old behaviour: `clearSequence()` unconditionally, then seed +
    // start. That killed IN-FLIGHT clips from the OWNING cue's own
    // phrase whenever a next-cue's `playPhrase(...)` fired. TRF's
    // `1-2` opening was heard as `1, 1` (r1-b1 rep 0 fired `'1'`,
    // scheduled `'2'`; r1-b1 rep 1 or the next cue fired
    // `playPhrase(...)` → clearSequence dropped pending `'2'`).
    // r1-b2 `slip-2-3-2` heard only `slip` for the same reason —
    // r1-b3's phrase call clearSequence'd the pending `2/3/2`.
    //
    // A6 (#260) worried about a DOUBLE-TIMER bug — two shift()s
    // racing on the shared sequence array producing double clip
    // rate. That risk is real IF two `advanceSequence()` calls
    // are ever concurrently active on the same array. We prevent
    // it by construction here: only start a new advanceSequence()
    // when NO timer is currently armed. If a timer is running, the
    // new steps just get appended to the queue; the running timer
    // will pick them up naturally when it next advances.
    const timerActive = this.sequenceHandle !== null
    const queueEmpty = this.sequence.length === 0
    if (timerActive || !queueEmpty) {
      // A sequence is running — append. Existing timer walks the
      // enlarged queue.
      this.sequence.push(...steps)
      return
    }
    // Idle state — seed the queue and start advancing.
    this.sequence = [...steps]
    this.advanceSequence()
  }

  private advanceSequence(): void {
    const next = this.sequence.shift()
    if (!next) {
      this.sequenceHandle = null
      return
    }
    this.emit(next.id, next.priority, next.form)
    if (this.sequence.length === 0) {
      this.sequenceHandle = null
      return
    }
    // Tightness trims the tail of each clip so the words run together. The
    // floor keeps two numbers countable — below it a fast call stops being a
    // call and becomes a stutter.
    const clipMs = this.assetDurationMs(next.id, next.form) ?? FALLBACK_CLIP_MS
    const holdMs = Math.max(Math.round(clipMs * next.tightness), MIN_CLIP_GAP_MS)
    this.sequenceHandle = this.schedule(() => {
      this.advanceSequence()
    }, holdMs)
  }

  private clearSequence(): void {
    if (this.sequenceHandle !== null) this.cancelScheduled(this.sequenceHandle)
    this.sequenceHandle = null
    this.sequence = []
  }

  /**
   * Drop anything queued that is less urgent than `belowPriority`.
   *
   * Only queued items — a clip already sounding is left alone. Cutting a word
   * off mid-syllable to make room for a lower-stakes one is worse than letting
   * it finish, and the priority order exists to decide what gets *queued*, not
   * to chop audio.
   */
  cancel(belowPriority: AudioPriority): void {
    const kept: PendingGroup[] = []
    for (const entry of this.pending) {
      if (entry.priority > belowPriority) this.cancelScheduled(entry.handle)
      else kept.push(entry)
    }
    this.pending = kept
    // A phrase mid-flight is a queue as much as a sound: the clips not yet
    // started are exactly what `cancel` is for.
    if (this.sequence.some((step) => step.priority > belowPriority)) this.clearSequence()
    // A scheduled combination has not started yet, so it is queue too —
    // including every pending burst re-call.
    if (belowPriority <= AUDIO_PRIORITY.punchCommand) this.scheduledPhrases = []
    if (belowPriority <= AUDIO_PRIORITY.metric) {
      try {
        this.speaker.stop()
      } catch {
        // A speech engine that will not stop is not worth failing over.
      }
    }
    // A10 (#264): at safety priority (pause/cancel of the session)
    // cancel() must also silence the sounding combination phrase —
    // otherwise up to 8.7 s of coach continues over a paused workout.
    // Anything above safety keeps the previous "chop mid-syllable is
    // worse than late-and-heard" contract.
    if (belowPriority <= AUDIO_PRIORITY.safety) {
      // NOTE: `phrasePlayer` is DEAD — Phase 5-iv gutted `playCombination`
      // (it now returns false without ever assigning it), so the only writes
      // to this field anywhere are `= null`. That means the A10 contract
      // above is currently a NO-OP: a sounding combination announce today is
      // a one-shot in `oneShotPlayers`, which cancel() never touches, so the
      // coach keeps talking over a paused workout. Tracked separately —
      // fixing it is a behaviour change, not a teardown change. Converted to
      // the real teardown anyway so reviving the phrase path cannot silently
      // strand the longest-lived player in the class; `remove()` would not
      // have honoured the contract either, since it does not stop playback.
      releaseAudioPlayer(this.phrasePlayer)
      this.phrasePlayer = null
      // Same A10 contract for a sounding click-script: a paused workout
      // must not keep a 14 s rest script (or a lead-in) talking. PAUSE,
      // not remove — the player is cached for reuse.
      try {
        this.clickScriptPlayer?.pause()
      } catch {
        // Already gone.
      }
      this.clickScriptPlayer = null
      // A paused player is no longer parked at 0, and any pending pre-arm
      // for it is now stale — clearing the generation map skips every
      // scheduled pre-arm, and the armed set empties so the next call
      // rewinds honestly rather than trusting a false "armed".
      this.clickScriptArmed.clear()
      this.clickScriptGen.clear()
      this.busyUntilMs = 0
    }
  }

  setVolumes(v: Volumes): void {
    this.volumes = { ...v }
    for (const [key, player] of this.players) {
      // key is `<vocabulary>/<form>/<id>`.
      const id = key.split('/')[2] as VoiceAssetId
      player.volume = BELL_ASSETS.has(id) ? this.volumes.bells : this.volumes.voice
    }
    // The metronome loop is its own player and its own volume axis
    // — carry the slider change through without restarting the loop.
    this.metronomePlayer.setVolume(this.volumes.metronome)
  }

  /**
   * Release players and any held focus.
   *
   * Everything is freed now — except a bell that is still ringing, which is
   * freed when its ring ends. The last round closes on a bell, and with the
   * workout over nothing holds the audio once the athlete leaves the screen
   * (Exit, "See summary"): freeing the bell with the rest cut it off inside
   * its 1.2 seconds. The caller cannot wait it out instead — `msUntilQuiet`
   * is the speech window, and a bell is not in it.
   *
   * A spared bell has left the pool: it is not handed out again, a later
   * `preload()` makes a new one, and a second `release()` cannot free it
   * early or twice.
   */
  release(): void {
    // Invalidate any preload still in flight (GH #356). `preload()` awaits
    // before it creates anything, so without this a blur landing inside that
    // await would let release() empty the pool and then have the awaiting
    // continuation refill it — up to 20 native players rebuilt on a screen
    // that has already gone, with nothing left to free them.
    this.generation += 1
    for (const group of this.pending) this.cancelScheduled(group.handle)
    this.pending = []
    this.clearSequence()
    this.scheduledPhrases = []
    // Before any native release: closes every open observation as
    // `released`, drops every listener, and reports the observer's own
    // overhead so the analyzer can prove it never perturbed the timing.
    if (this.observer !== null) {
      const stats = this.observer.stats()
      this.observer.release()
      logger.info('workout.observer.stats', 'timing observer released', {
        watched: safe(stats.watched),
        openAtRelease: safe(stats.open),
        maxHandlerMs: safe(Math.round(stats.maxHandlerMs * 100) / 100),
      })
    }
    releaseAudioPlayer(this.phrasePlayer)
    this.phrasePlayer = null
    const now = this.clock()
    for (const player of this.players.values()) {
      const ring = this.ringing.get(player)
      const ringsForMs = (ring?.untilMs ?? 0) - now
      if (ring === undefined || ringsForMs <= 0) {
        releaseAudioPlayer(player)
        continue
      }
      // On the record, both ends: nobody is listening on a device, and
      // this is how a capture says the closing bell rang out.
      logger.info('workout.voice.bell', 'a ringing bell was spared at release', {
        sinceRungMs: safe(Math.round(now - ring.rungAtMs)),
        ringsForMs: safe(Math.round(ringsForMs)),
      })
      // Its length since it was RUNG is not its ring: a player sounds some
      // time after it is told to — 46-70 ms on the PC, 154-217 ms on an
      // emulator — and freeing it on the clock cut that much off its end
      // (N-31). So once its length is up, it is freed when the player says
      // it has stopped sounding, and at the latest a second later.
      const latestAt = now + ringsForMs + BELL_RELEASE_CAP_MS
      const freeWhenQuiet = (): void => {
        let sounding = false
        try {
          sounding = player.playing === true
        } catch {
          // Already gone: nothing is sounding.
        }
        if (sounding && this.clock() < latestAt) {
          this.schedule(freeWhenQuiet, BELL_RELEASE_POLL_MS)
          return
        }
        // Where its playhead was, and how long the clip is: the proof that it
        // reached its end, on a device nobody is listening to.
        let positionMs: number | null = null
        let lengthMs: number | null = null
        try {
          positionMs = Math.round((player.currentTime ?? 0) * 1000)
          lengthMs = Number.isFinite(player.duration) ? Math.round(player.duration * 1000) : null
        } catch {
          // Already gone.
        }
        releaseAudioPlayer(player)
        logger.info('workout.voice.bell', 'bell freed after its ring', {
          sinceRungMs: safe(Math.round(this.clock() - ring.rungAtMs)),
          // `ended`: the player said it had stopped. `latest`: it never said.
          how: safe(sounding ? 'latest' : 'ended'),
          positionMs: safe(positionMs),
          lengthMs: safe(lengthMs),
        })
      }
      this.schedule(freeWhenQuiet, ringsForMs)
    }
    this.players.clear()
    this.ringing.clear()
    for (const player of this.clickScriptPlayers.values()) releaseAudioPlayer(player)
    this.clickScriptPlayers.clear()
    this.clickScriptArmed.clear()
    // clickScriptGen is left as it is. Its numbers come from one counter that
    // never restarts, so a stale timer can never match a later play whether
    // the map is cleared or not (N-26); there is nothing to gain by clearing.
    this.clickScriptPlayer = null
    for (const player of this.oneShotPlayers) releaseAudioPlayer(player)
    this.oneShotPlayers.clear()
    // Tear the metronome loop down alongside every other native
    // handle — a stranded loop after `release()` would keep clicking
    // over the summary screen.
    try {
      this.metronomePlayer.stop()
    } catch {
      // Already gone.
    }
    this.focusHeld = false
  }

  /**
   * How many of this output's players native reports as playing right now.
   *
   * For one question: after the app has been away and come back, is anything
   * sounding that the session did not ask for? Android restarts every player
   * that was playing when the app left, whatever state our session is in
   * (`expo-audio`, `AudioModule.kt`), and nothing else here can see that.
   * Read by the QA return probe (`_useQaReturnProbe.ts`); never by the
   * workout.
   */
  /** The port's `hush`: every player paused, nothing else touched. */
  hush(): void {
    const quiet = (player: AudioPlayer): void => {
      try {
        if (player.playing === true) player.pause()
      } catch {
        // Already released.
      }
    }
    for (const player of this.players.values()) quiet(player)
    for (const player of this.oneShotPlayers) quiet(player)
    for (const player of this.clickScriptPlayers.values()) quiet(player)
    this.metronomePlayer.hush()
  }

  soundingNow(): { pool: number; oneShots: number; clickScripts: number; metronome: boolean } {
    const playing = (player: AudioPlayer): boolean => {
      try {
        return player.playing === true
      } catch {
        return false
      }
    }
    const count = (players: Iterable<AudioPlayer>): number => {
      let n = 0
      for (const player of players) if (playing(player)) n += 1
      return n
    }
    return {
      pool: count(this.players.values()),
      oneShots: count(this.oneShotPlayers),
      clickScripts: count(this.clickScriptPlayers.values()),
      metronome: this.metronomePlayer.playing,
    }
  }

  /**
   * The armed timing observer, or null. The ceremony players (intro, round
   * warning, recovery) are handed this so one observer covers every coach
   * sound the screen makes and one `observer.stats` record accounts for it.
   */
  get timingObserver(): PlaybackObserver | null {
    return this.observer
  }

  // ------------------------------------------------------------- internals

  private mintPlayId(): string {
    this.nextPlaySeq += 1
    return `${this.playTag}-${this.nextPlaySeq}`
  }

  /** Hand a play to the observer, if one is armed. Never throws into a play path. */
  private observe(player: AudioPlayer, meta: Parameters<PlaybackObserver['watch']>[1]): void {
    if (this.observer === null) return
    try {
      this.observer.watch(player, meta)
    } catch (err) {
      logger.warn('workout.observer.watchFailed', 'timing observer could not attach', {
        playId: safe(meta.playId),
        error: safe(String(err)),
      })
    }
  }

  private logObserved(record: ObservedRecord): void {
    logger.info('workout.voice.observed', 'coach play observed', {
      playId: safe(record.playId),
      kind: safe(record.kind satisfies ObservedKind),
      label: safe(record.label),
      traceId: safe(record.traceId ?? null),
      path: safe(record.path ?? null),
      method: safe(record.method),
      dispatchMs: safe(Math.round(record.dispatchMs)),
      onsetMs: safe(record.onsetMs === null ? null : Math.round(record.onsetMs)),
      endMs: safe(record.endMs === null ? null : Math.round(record.endMs)),
      expectedDurationMs: safe(record.expectedDurationMs ?? null),
      observedDurationMs: safe(record.observedDurationMs),
      onsetLatencyMs: safe(record.onsetLatencyMs),
      positionAtOnsetMs: safe(record.positionAtOnsetMs),
      volumeAtDispatch: safe(record.volumeAtDispatch),
      silentByVolume: safe(record.silentByVolume),
      outcome: safe(record.outcome),
    })
  }

  private keyFor(id: VoiceAssetId, form: PhraseForm = 'standalone'): string {
    return `${this.vocabulary}/${form}/${id}`
  }

  private emit(id: VoiceAssetId, priority: AudioPriority, form: PhraseForm = 'standalone'): void {
    const player = this.playerFor(id, form)
    if (!player) return
    this.requestFocus()
    try {
      // Bells carry their own volume; a chime-in always sounds at full
      // voice; a shot-call word inside a chime-in's mute window is born
      // silent (it out-lives no window — word clips are shorter).
      player.volume = BELL_ASSETS.has(id)
        ? this.volumes.bells
        : !isChimeInAsset(id) && this.callsMuted()
          ? 0
          : this.volumes.voice
      // Rewind first: a clip played twice in a row would otherwise resume from
      // its own end and produce silence.
      player.seekTo(0)
      const dispatchMs = this.clock()
      player.play()
      // A15: advance the busy window so schedulers know the coach is
      // audible for the length of this clip. `assetDurationMs` reads
      // from the runtime cache; `CALLOUT_CLIPS` fills the co- gap the
      // same way it does for the duck.
      //
      // BELLS EXCLUDED (GH #305): the coach lane models SPEECH — two
      // voices must not stack. A bell is percussion, and marking the
      // lane busy for its ~2.5 s ring made the round-open bell "talk
      // over" every round's opening combo-announce: the precall's
      // audible window (authored to END by the first strike) closed
      // entirely inside the bell, so the collision gate declined it and
      // the retry expired on the same tick. Measured on-glass: both
      // heavy-hands and pace-pusher lost their opener to
      // `retry-expired` while the lane was "busy" with the bell.
      // Speaking over a bell tail is the pre-gate behaviour Kyle
      // signed off by ear.
      if (!BELL_ASSETS.has(id)) {
        this.markBusy(
          this.assetDurationMs(id, form) ?? CALLOUT_CLIPS[id as CalloutClipId]?.durationMs,
        )
      } else {
        // Not the speech window — see `ringing`. Only so that `release()`
        // can let this ring finish.
        this.ringing.set(player, {
          rungAtMs: dispatchMs,
          untilMs: dispatchMs + (this.assetDurationMs(id, form) ?? UNMEASURED_BELL_RING_MS),
        })
      }
      if (isChimeInAsset(id)) {
        // A1 (fixed): the runtime durations cache is never populated for
        // `co-` assets (playerFor's create branch reads player.duration
        // before it is measured), so this used to fall through to a
        // 2500 ms guess. 41 of 67 ceremony clips exceed that fallback —
        // the largest is `co-pressure-03` at 8373 ms — and any coach
        // call launched inside the too-short duck was then restored to
        // full volume while the ceremony was still speaking, producing
        // the doubled-voice overlap Kyle heard within 15 s of a round
        // start. The compiled `CALLOUT_CLIPS` manifest carries the true
        // measured length; consult it before the cache and the fallback.
        const key = this.keyFor(id, form)
        const measured = this.durations.get(key) ?? CALLOUT_CLIPS[id as CalloutClipId]?.durationMs
        // CASCADE TRACER (2026-09-05, uppercut-clinic r4 "35s left, totally
        // silent"): record how much of a PREVIOUS duck window was still
        // unspent when this arm landed. Chained arms with remainingMs > 0
        // are the rolling-mute signature — calls born inside any window are
        // born at volume 0 (L977/1008/1067) and only the phrase player is
        // ever restored, so a rolling chain silences every call it covers
        // while each still logs "playing".
        const remainingMs = Math.max(0, Math.round(this.callsMutedUntil - this.clock()))
        this.muteCallsFor(measured ?? 2_500)
        logger.info('workout.voice.duck', 'duck armed', {
          asset: safe(id),
          measuredMs: safe(measured ?? 2_500),
          remainingMs: safe(remainingMs),
        })
      }
      // Success-path record for the QA loop — see playCombination's note.
      const playId = this.mintPlayId()
      logger.info('workout.voice.play', 'clip playing', {
        asset: safe(id),
        form: safe(form),
        vocabulary: safe(this.vocabulary),
        priority: safe(priority),
        // volume 0 here = born inside a duck window: audibly SILENT even
        // though this success line printed (the 35s-silence tell).
        volume: safe(player.volume),
        dispatchMs: safe(Math.round(dispatchMs)),
        playId: safe(playId),
      })
      this.observe(player, {
        playId,
        kind: 'clip',
        label: id,
        // The pool learns a clip's length lazily (a player reports 0 until
        // its asset loads); absent, the observer times out on grace alone.
        expectedDurationMs: this.durations.get(this.keyFor(id, form)),
        dispatchMs,
        volumeAtDispatch: player.volume,
      })
    } catch (err) {
      logger.warn('workout.voice.playFailed', 'clip did not play', {
        asset: safe(id),
        priority: safe(priority),
        error: safe(String(err)),
      })
    }
  }

  /** Restore handle for the chime-in mute — cosmetic, not a scheduler. */
  private muteRestore: unknown = null
  /** End of the current chime-in mute window, on the injected clock. */
  private callsMutedUntil = 0

  /** Whether the shot-calling track is muted under a chime-in right now. */
  private callsMuted(): boolean {
    return this.clock() < this.callsMutedUntil
  }

  /**
   * Mute the shot-calling track under a chime-in, restoring after the
   * clip's measured length. A timer is acceptable here: it only restores
   * VOLUME — a late restore leaves the calls quiet a moment longer, it
   * never moves any scheduled sound. Pooled word players started inside
   * the window are born at volume 0 and are shorter than the window, so
   * only the phrase player needs the explicit restore.
   */
  private muteCallsFor(durationMs: number): void {
    this.callsMutedUntil = this.clock() + durationMs + CHIME_IN_RELEASE_MS
    try {
      if (this.phrasePlayer) this.phrasePlayer.volume = 0
    } catch {
      return
    }
    if (this.muteRestore !== null) this.cancelScheduled(this.muteRestore)
    this.muteRestore = this.schedule(() => {
      this.muteRestore = null
      try {
        if (this.phrasePlayer) this.phrasePlayer.volume = this.volumes.voice
      } catch {
        // Player already gone.
      }
    }, durationMs + CHIME_IN_RELEASE_MS)
  }

  /**
   * Ask for transient may-duck focus, once, on first audible output.
   *
   * A platform request and nothing more: the app never reads, alters, records
   * or analyses another app's audio (spec §14.6). `doNotMix` is never used —
   * it would pause the athlete's music rather than dip it.
   */
  private requestFocus(): void {
    if (this.focusHeld) return
    this.focusHeld = true
    void this.setAudioMode({ playsInSilentMode: true, interruptionMode: 'duckOthers' }).catch(
      (err: unknown) => {
        logger.warn('workout.voice.focusFailed', 'audio focus request failed', {
          error: safe(String(err)),
        })
      },
    )
  }
}
