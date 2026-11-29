/**
 * Log-only first-round audio correlator.
 *
 * Loop Stage 3a of the 10-Workout Audio Verification Loop
 * (see .claude/plans/it-s-time-to-build-linked-deer.md).
 *
 * Reads an expected manifest emitted by first-round-manifest.ts +
 * a captured logcat.txt from a drive session, categorizes every
 * expected coach event as matched / missing / late / wrong-asset /
 * duplicated, counts transport re-anchor events (health indicator),
 * and emits a verdict.
 *
 * Fast-fails on the "hard-zero" categories per the Loop plan
 * principle #15:
 *   - duplicated coach events (any)
 *   - wrong-asset matches (any)
 *   - missing required combo-announces (any)
 *   - deferred combo-announces (the coach lane was busy and the call
 *     was DROPPED rather than stacked — silence the athlete notices)
 *   - assetMissing (the dispatcher had no clip for a compiled slot)
 *   - notArmed (the score path never armed on a workout whose manifest
 *     expects score slots)
 *   - a clip that failed to load or play (`voice.clipMissing` /
 *     `voice.playFailed` inside the round)
 *   - no per-bar loop call dispatched at all, where the manifest expects some
 * The three before those are SCORE-PATH gates and provenance-gated: they
 * are suppressed to soft warnings when the capture and the manifest cannot
 * be proven to be the same timeline, because on a stale pair their absence
 * proves nothing. They are inert on a click-path workout, which is every
 * shipped sample; the last two are what that path is held to.
 *
 * Soft-warns additionally on loop-call coverage under CALL_COVERAGE_LOW_PCT
 * and on an UNVERIFIED capture — one carrying no compiled-timeline hash.
 *
 * Anchor storm is a health flag, never a hard fail — it is a diagnostic
 * signal for Stage 3b (acoustic) to prove the audio-visual disconnect.
 *
 * Usage:
 *   node tools/analysis/verify-first-round.mjs \
 *     --manifest tools/analysis/manifests/<id>.json \
 *     --session <sessionDir>
 *
 * Exit codes: 0=pass, 1=hard-fail, 2=soft-warn (audible but drifted),
 *             3=usage/missing input, 4=STALE (manifest/capture provenance
 *               mismatch — correlation ran but its rows are advisory)
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import { ceremonyHealth, judgeCeremonies, parseCeremonyRecord, renderCeremonies } from './ceremonies.mjs'
import {
  capturePlatform,
  extractField,
  numField,
  stitchLogRecords,
  withCurrentTag,
} from './logcat.mjs'
import { pauseSpans, pausedBetween } from './pauses.mjs'

// The announcer's `announce()` path fires the phrase EARLIER than the
// strike beat (call-ahead), while `onTokenDue` fires AT the strike beat.
// The manifest anchors every per-word event to the strike beat (the
// engine's `token-due` moment), so the observed event may lead the
// expected by up to a phrase's duration. Widen the windows accordingly:
// matched = "same second"; outside that, the verdict is `early` or `late` by
// the SIGN of the delta — an event that fired ahead of its mark is not late,
// and labelling it so points the reader at the wrong defect (every quick
// workout's lead-ins read `late` at −1.9 s until the anchor was fixed).
const MATCH_WINDOW_MS = 1000
const LATE_WINDOW_MS = 2500

// Re-anchor REGRESSION ceiling, scoped to the OBSERVED round-1 window.
// Measured across the 17 full-length archived sessions:
//   154 170 184 251 255 259 263 266 274 280 283 285 295 404 423 553 1575
//   (min 154 / p50 274 / p75 285 / max 1575)
// The previous budget of 20 was never met by any capture and cannot be
// while the anchor storm is open, so it fired on every run and carried no
// information. 300 fires on the four genuine outliers only.
//
// Deliberately excluded from that band: three-round-fundamentals-1788189840859,
// whose capture ends 55s after t0 where every other runs ~346s. Its raw count
// of 78 looks best-in-fleet but its RATE is 1.42/s — the worst measured —
// so including it would invert the argument.
const RE_ANCHOR_REGRESSION_CEILING = 300

// Below this share of the expected per-bar loop calls, the run is flagged.
// It is the line the report has always drawn ("LOW"); until now it was only
// printed. Per-bar calls are most of what the click-path coach says — about
// seventy a round — and a skipped call is routine (a busy lane yields), so
// the gate is a floor on coverage rather than a demand for every bar.
const CALL_COVERAGE_LOW_PCT = 90

/**
 * How far a `slotDispatcher.deferred` record may sit from the expectation
 * it is claimed to explain. Expectation-relative, NOT an absolute window:
 * heavy-hands and pace-pusher both open with an expectation at
 * `expectedStartMs = -2355` (the coach leads the bell), which leaves almost
 * no headroom under an absolute lower bound and would silently downgrade a
 * real dropped first-announce to an unattributed warning.
 */
const DEFER_JOIN_WINDOW_MS = 5000

// ---------------------------------------------------------------------------
// Logcat parser
// ---------------------------------------------------------------------------

// The prefix regex, timestamp parser, field extractor and the multi-line
// record stitcher live in ./logcat.mjs (shared with verify-suite.mjs and
// observed-summary.mjs); the flush-the-last-record rule is documented there.

/**
 * Parse a whole logcat file into a stream of typed events we care about.
 */
export function parseLogcat(logcatText) {
  const events = []
  const records = stitchLogRecords(logcatText)
  for (const { ts, body: recorded } of records) {
    // Every check below matches the CURRENT event-code spelling. A capture
    // from before the rename spells them `puncheokie.*`; read it as written
    // today, or all ~240 stored captures parse to nothing.
    const body = withCurrentTag(recorded)
    // The walkout, the rest line and the countdown: what the app built for
    // each, and that it started (`ceremonies.mjs`).
    const ceremony = parseCeremonyRecord(body, ts)
    if (ceremony) {
      events.push(ceremony)
      continue
    }
    if (body.includes('workout.runner.start')) {
      events.push({ type: 'runner.start', ts, workout: extractField(body, 'workout'), raw: body })
      continue
    }
    // ORDERING IS LOAD-BEARING, as for `voice.playFailed` below:
    // 'workout.timeline.provenanceFailed' CONTAINS 'workout.timeline.provenance'.
    if (body.includes('workout.timeline.provenanceFailed')) {
      events.push({
        type: 'timeline.provenanceFailed',
        ts,
        workout: extractField(body, 'workout'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.timeline.provenance')) {
      events.push({
        type: 'timeline.provenance',
        ts,
        workout: extractField(body, 'workout'),
        timelineHash: extractField(body, 'timelineHash'),
        path: extractField(body, 'path'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.round.boundary')) {
      events.push({
        type: 'round.boundary',
        ts,
        transition: extractField(body, 'transition'),
        roundIndex: numField(body, 'roundIndex'),
        workElapsedMs: numField(body, 'workElapsedMs'),
        // On a `paused` record, since 2026-11-28: countdown, work or rest.
        heldPhase: extractField(body, 'heldPhase'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.slotDispatcher.armed')) {
      events.push({
        type: 'slotDispatcher.armed',
        ts,
        workout: extractField(body, 'workout'),
        totalCompiledSlots: numField(body, 'totalCompiledSlots'),
        enqueuedSlots: numField(body, 'enqueuedSlots'),
        announceThenWorkCues: numField(body, 'announceThenWorkCues'),
        timelineHash: extractField(body, 'timelineHash'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.slotDispatcher.deferred')) {
      events.push({
        type: 'slotDispatcher.deferred',
        ts,
        slotId: extractField(body, 'slotId'),
        audibleUntilMs: numField(body, 'audibleUntilMs'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.slotDispatcher.assetMissing')) {
      events.push({
        type: 'slotDispatcher.assetMissing',
        ts,
        assetId: extractField(body, 'assetId'),
        slotId: extractField(body, 'slotId'),
        raw: body,
      })
      continue
    }
    if (body.includes("'intro playing'")) {
      events.push({ type: 'intro.playing', ts, raw: body })
      continue
    }
    if (body.includes("'intro complete'")) {
      events.push({ type: 'intro.complete', ts, raw: body })
      continue
    }
    if (body.includes("workout.metronome") && body.includes("loop started")) {
      events.push({ type: 'metronome.started', ts, raw: body })
      continue
    }
    if (body.includes('workout.transport') && body.includes('re-anchored')) {
      events.push({ type: 'transport.reanchor', ts, raw: body })
      continue
    }
    // ORDERING IS LOAD-BEARING: 'workout.voice.playFailed' CONTAINS
    // 'workout.voice.play'. Below the play branch these match it, fall
    // through both inner arms, and hit its unconditional `continue` —
    // parsed to nothing at all. They must be tested first.
    if (body.includes('workout.voice.playFailed')) {
      events.push({
        type: 'voice.playFailed',
        ts,
        asset: extractField(body, 'asset'),
        text: extractField(body, 'text'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.voice.clipMissing')) {
      events.push({ type: 'voice.clipMissing', ts, asset: extractField(body, 'asset'), raw: body })
      continue
    }
    if (body.includes("workout.voice.play")) {
      if (body.includes("'combo-announce playing'")) {
        const text = extractField(body, 'text')
        const durationMs = extractField(body, 'durationMs')
        events.push({
          type: 'voice.combo-announce',
          ts,
          text,
          durationMs: durationMs !== undefined ? Number(durationMs) : undefined,
          raw: body,
        })
      } else if (body.includes("'click-script playing'")) {
        // Script Bible v2 (2026-09-01): section lead-in or rest script.
        events.push({
          type: 'voice.click-script',
          ts,
          text: extractField(body, 'text'),
          durationMs: numField(body, 'durationMs'),
          raw: body,
        })
      } else if (body.includes("'clip playing'")) {
        const asset = extractField(body, 'asset')
        // Bell tagging is ADDITIVE — the bell is still a voice.clip. Retyping
        // it would quietly remove three events per session from `observed`
        // and shift the extras count for no stated reason.
        if (asset === 'bell') events.push({ type: 'bell', ts, asset, raw: body })
        events.push({
          type: 'voice.clip',
          ts,
          asset,
          form: extractField(body, 'form'),
          vocabulary: extractField(body, 'vocabulary'),
          priority: numField(body, 'priority'),
          raw: body,
        })
      }
      continue
    }
    if (body.includes('workout.clickScript.skipped')) {
      events.push({
        type: 'clickScript.skipped',
        ts,
        kind: extractField(body, 'kind'),
        slot: extractField(body, 'slot'),
        dispatchAtMs: numField(body, 'dispatchAtMs'),
        reason: extractField(body, 'reason'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.round.plan')) {
      events.push({
        type: 'round.plan',
        ts,
        roundIndex: numField(body, 'roundIndex'),
        planHash: extractField(body, 'planHash'),
        raw: body,
      })
      continue
    }
    if (body.includes('workout.clickScript.dispatch')) {
      events.push({
        type: 'clickScript.dispatch',
        ts,
        kind: extractField(body, 'kind'),
        slot: extractField(body, 'slot'),
        dispatchAtMs: numField(body, 'dispatchAtMs'),
        lateMs: numField(body, 'lateMs'),
        raw: body,
      })
      continue
    }
    if (body.includes("workout.cue.tokenDue")) {
      events.push({
        type: 'cue.tokenDue',
        ts,
        roundIndex: numField(body, 'roundIndex'),
        workElapsedMs: numField(body, 'workElapsedMs'),
        raw: body,
      })
      continue
    }
  }
  return events
}

// ---------------------------------------------------------------------------
// Correlation
// ---------------------------------------------------------------------------

/**
 * Anchor observed events to workElapsedMs=0.
 *
 * Order matters and was chosen by measurement, not preference:
 *
 * 1. `round.boundary` work-entered IS the transition — the truest zero.
 *    Available only on bundles carrying the GH #305 instrumentation.
 * 2. `metronome.started` ('loop started') is the archive's anchor. It lags
 *    the work bell by 262-369ms, but it stays SECOND so that re-running
 *    this tool over archived captures does not shift their time axis and
 *    silently re-baseline every stored verdict.
 * 3. The bell is third. It is the only universal marker, and it matters for
 *    the six workouts with `metronome.enabled: false`, where t0 otherwise
 *    degrades all the way to `runner.start` — 19.4-35.8s off, which reports
 *    literally everything as missing.
 *
 * Promoting the bell to second was tried and rejected: it moves t0 in 15 of
 * 17 complete sessions and makes four of them WORSE on hard-fail metrics.
 */
function findT0(events) {
  const boundary = events.find(
    (e) => e.type === 'round.boundary' && e.transition === 'work-entered',
  )
  if (boundary) return { ts: boundary.ts, source: 'round.boundary work-entered' }
  const metronome = events.find((e) => e.type === 'metronome.started')
  if (metronome) return { ts: metronome.ts, source: 'metronome.started' }
  const bell = events.find((e) => e.type === 'bell')
  if (bell) return { ts: bell.ts, source: 'bell' }
  const runnerStart = events.find((e) => e.type === 'runner.start')
  if (runnerStart) return { ts: runnerStart.ts, source: 'runner.start' }
  return null
}

/**
 * Is this capture and this manifest provably the same compiled timeline?
 *
 * The app logs the hash it actually compiled (see the two records below). The
 * report printed the MANIFEST's hash beside it and let the reader assume the
 * two agreed; they need not, and after any compiler change they do not.
 *
 * Three states:
 *   `match`       — the app compiled exactly what the manifest describes.
 *   `mismatch`    — it did not. The per-event rows are advisory, NOT wrong:
 *                   `hashTimelineContent` covers {strikes, coachSlots,
 *                   phaseBoundaries}, while per-word expectations derive
 *                   from `expandTimeline`. Across 83cc51a, TRF's strikes
 *                   moved while all 56 per-word coachEvents stayed
 *                   byte-identical — so a mismatch does not imply the
 *                   expectations moved. Hence STALE, not FAIL.
 *   `unavailable` — no hash in the capture at all: a build without the
 *                   instrumentation, a run with QA off, or a truncated
 *                   capture. The run cannot be tied to this manifest's
 *                   timeline, and is reported as UNVERIFIED — never green.
 *
 * Two records carry the hash. `timeline.provenance` is logged for every
 * workout on either coach path. `slotDispatcher.armed` is logged only when
 * the score path arms — it sits inside `if (announcer && voice &&
 * scoreDispatchEnabled)`, and no shipped sample takes that branch — so on
 * its own it left every capture the suite takes `unavailable`. (This
 * comment used to claim the armed log had no such guard. It was true once.)
 *
 * Workout identity is checked separately and needs no hash: `runner.start`
 * names the workout the app armed.
 */
function checkProvenance(events, manifest) {
  const armed = events.filter((e) => e.type === 'slotDispatcher.armed')
  const hashed = events.filter(
    (e) => e.type === 'timeline.provenance' || e.type === 'slotDispatcher.armed',
  )
  const started = events.filter((e) => e.type === 'runner.start' && e.workout)
  const startedWorkout = started.length > 0 ? started[started.length - 1].workout : undefined

  if (hashed.length === 0) {
    return {
      state: 'unavailable',
      reason: 'no timeline.provenance or slotDispatcher.armed record in capture',
      armedCount: 0,
      deviceWorkout: startedWorkout,
      workoutMismatch: Boolean(startedWorkout) && startedWorkout !== manifest.workoutId,
    }
  }
  const last = hashed[hashed.length - 1]
  const lastArmed = armed[armed.length - 1]
  const distinctHashes = [...new Set(hashed.map((a) => a.timelineHash).filter(Boolean))]
  const deviceHash = last.timelineHash
  const manifestHash = manifest.identity?.timelineHash
  const deviceWorkout = last.workout || startedWorkout
  const workoutMismatch = Boolean(deviceWorkout) && deviceWorkout !== manifest.workoutId
  return {
    state: deviceHash && manifestHash && deviceHash === manifestHash ? 'match' : 'mismatch',
    deviceHash,
    manifestHash,
    deviceWorkout,
    workoutMismatch,
    distinctHashes,
    armedCount: armed.length,
    /** Which coach path the app said it ran; absent on an armed-only capture. */
    path: last.path,
    totalCompiledSlots: lastArmed?.totalCompiledSlots,
    enqueuedSlots: lastArmed?.enqueuedSlots,
    announceThenWorkCues: lastArmed?.announceThenWorkCues,
  }
}

/**
 * The wall-clock span this report should judge: from t0 to the first rest
 * boundary after it, falling back to the manifest's authored work duration
 * when the capture predates the boundary instrumentation.
 *
 * Without this the re-anchor count and the extras list span every round the
 * capture happened to cover (~346s of a 240s round), which is why long
 * sessions reported inflated numbers against a single-round manifest.
 */
function findRoundWindow(events, t0, manifest) {
  const fallbackMs = manifest.workDurationMs ?? 0
  if (!t0) return { endMs: fallbackMs, bounded: false, truncated: false }
  const rest = events.find(
    (e) => e.type === 'round.boundary' && e.transition === 'rest-entered' && e.ts >= t0.ts,
  )
  if (rest) return { endMs: rest.ts - t0.ts, bounded: true, truncated: false }
  const lastTs = events.length > 0 ? events[events.length - 1].ts : t0.ts
  const observedMs = lastTs - t0.ts
  return {
    endMs: fallbackMs,
    bounded: false,
    // The capture ended before the round did — counts are not comparable
    // with a full-length session's.
    truncated: observedMs < fallbackMs * 0.9,
    observedMs,
  }
}

/**
 * Correlate observed audio events against expected coach events. Handles
 * two expected kinds:
 *   - `combo-announce`: matched to `voice.combo-announce` observed
 *     events by TEXT (log emits text but not assetId today).
 *   - `per-word`: matched to `voice.clip` observed events by ASSET id
 *     (log fields the asset name for clip plays).
 *
 * Categories per expected event: matched / late / missing.
 * Categories per unmatched observed event: extra / duplicated.
 */
/**
 * The compiled slotId prefix an expectation owns. Slot ids are minted in
 * `workoutScore.ts` as
 *   `${cueId}:${repId ?? 'cue'}:${contentKind}:${relation}:${strikeEventIds}`
 * so the prefix through `contentKind` identifies the expectation even when
 * the manifest predates the `slotId` field. Verified to have zero prefix
 * collisions across every compiled coach slot of all 10 workouts.
 */
function slotKeyPrefix(exp) {
  return `${exp.cueId}:${exp.repId ?? 'cue'}:combo-announce:`
}

/**
 * The deferral record that explains this missing expectation, if any.
 * A deferred call is a call the app deliberately DROPPED because the coach
 * lane was still sounding — materially different from one it never
 * attempted, and the only way to tell them apart from the outside.
 */
function findDeferralFor(exp, deferrals) {
  const prefix = slotKeyPrefix(exp)
  for (const d of deferrals) {
    if (!d.slotId) continue
    const hit = exp.slotId ? d.slotId === exp.slotId : d.slotId.startsWith(prefix)
    if (!hit) continue
    if (Math.abs(d.elapsedMs - exp.expectedStartMs) > DEFER_JOIN_WINDOW_MS) continue
    return d
  }
  return null
}

function correlateCoachEvents(expected, observed, deferrals = []) {
  const observedByText = new Map()
  const observedByAsset = new Map()
  const observedClickByText = new Map()
  for (const e of observed) {
    if (e.type === 'voice.click-script' && e.text) {
      if (!observedClickByText.has(e.text)) observedClickByText.set(e.text, [])
      observedClickByText.get(e.text).push(e)
    } else if (e.type === 'voice.combo-announce' && e.text) {
      if (!observedByText.has(e.text)) observedByText.set(e.text, [])
      observedByText.get(e.text).push(e)
    } else if (e.type === 'voice.clip' && e.asset) {
      if (!observedByAsset.has(e.asset)) observedByAsset.set(e.asset, [])
      observedByAsset.get(e.asset).push(e)
    }
  }
  const usedObservedIndex = new Set()
  const verdicts = []
  // A PRECALL is authored BEFORE the bell (expectedStartMs < 0), but the
  // runner only advances the dispatcher during `work` — the earliest a
  // precall can physically fire is the first work tick. Judging it
  // against its authored pre-bell moment scored a perfectly good opener
  // (played at +1108ms, over the bell tail) as missing-plus-extra, with
  // the play 3.4s "off" a target the system is structurally unable to
  // hit. Floor the comparison point at round start; the authored value
  // stays in the manifest as intent. Firing precalls during the
  // countdown for real is a runtime follow-up, at which point this floor
  // becomes a no-op.
  const comparisonStartMs = (exp) =>
    exp.kind === 'combo-announce' ? Math.max(0, exp.expectedStartMs) : exp.expectedStartMs
  for (const exp of expected) {
    let candidates = []
    if (exp.kind === 'combo-announce') {
      candidates = observedByText.get(exp.text ?? '') ?? []
    } else if (exp.kind === 'per-word') {
      candidates = observedByAsset.get(exp.assetId) ?? []
    } else if (exp.kind === 'lead-in') {
      candidates = observedClickByText.get(exp.text ?? '') ?? []
    }
    let bestIdx = -1
    let bestDelta = Number.POSITIVE_INFINITY
    for (let i = 0; i < candidates.length; i += 1) {
      const globalIdx = observed.indexOf(candidates[i])
      if (usedObservedIndex.has(globalIdx)) continue
      const delta = candidates[i].elapsedMs - comparisonStartMs(exp)
      if (Math.abs(delta) < Math.abs(bestDelta)) {
        bestDelta = delta
        bestIdx = globalIdx
      }
    }
    if (bestIdx === -1 || Math.abs(bestDelta) > LATE_WINDOW_MS) {
      const deferral =
        exp.kind === 'combo-announce' ? findDeferralFor(exp, deferrals) : null
      verdicts.push({
        expected: exp,
        verdict: deferral ? 'deferred' : 'missing',
        observed: null,
        deltaMs: deferral ? deferral.elapsedMs - exp.expectedStartMs : null,
        ...(deferral
          ? {
              reason: 'deferred (coach lane busy)',
              deferredAtMs: Math.round(deferral.elapsedMs),
              audibleUntilMs: deferral.audibleUntilMs,
              slotId: deferral.slotId,
            }
          : {}),
      })
    } else if (Math.abs(bestDelta) <= MATCH_WINDOW_MS) {
      usedObservedIndex.add(bestIdx)
      verdicts.push({
        expected: exp,
        verdict: 'matched',
        observed: observed[bestIdx],
        deltaMs: bestDelta,
      })
    } else {
      // Sign-aware: a clip that fired EARLY is not late, and calling it late
      // sends whoever reads the row hunting the wrong defect. Every quick
      // workout's three lead-ins read `late` with deltas of −1.9 to −2.4 s
      // — they were early, by exactly the amount the manifest's own anchor
      // was wrong (fixed in callPlacement). The bucketing was on |delta|, so
      // the sign that would have named the cause was thrown away.
      //
      // Both still warn: outside the match window is drift either way. Only
      // the label changes, and with it the direction it points.
      usedObservedIndex.add(bestIdx)
      verdicts.push({
        expected: exp,
        verdict: bestDelta < 0 ? 'early' : 'late',
        observed: observed[bestIdx],
        deltaMs: bestDelta,
      })
    }
  }
  // Anything observed that didn't get claimed = 'extra' initially, then
  // reclassify as 'duplicated' if it matches an expected event's identity
  // within the late window.
  const extras = []
  observed.forEach((e, i) => {
    if (usedObservedIndex.has(i)) return
    // Unclaimed click-scripts are the per-bar LOOP CALLS — governed by
    // the "Loop calls dispatched" summary row, not itemized expectations.
    // Counting them as extras buried the report in ~70 false strays
    // (2026-09-01). Lead-in problems still surface on the expectation
    // side as missing/late.
    if (e.type !== 'voice.combo-announce' && e.type !== 'voice.clip') return
    // The bell is deliberately double-typed ('bell' + 'voice.clip'); on a
    // click set there are no per-word expectations to claim its clip copy,
    // so both round bells landed in extras and every clean run read WARN.
    if (e.type === 'voice.clip' && e.asset === 'bell') return
    extras.push({ observed: e, verdict: 'extra' })
  })
  for (const ex of extras) {
    const isCombo = ex.observed.type === 'voice.combo-announce'
    const nearby = expected.find((exp) => {
      if (isCombo && exp.kind === 'combo-announce' && exp.text === ex.observed.text) {
        return Math.abs(ex.observed.elapsedMs - comparisonStartMs(exp)) <= LATE_WINDOW_MS
      }
      if (
        ex.observed.type === 'voice.click-script' &&
        exp.kind === 'lead-in' &&
        exp.text === ex.observed.text
      ) {
        return Math.abs(ex.observed.elapsedMs - exp.expectedStartMs) <= LATE_WINDOW_MS
      }
      if (!isCombo && exp.kind === 'per-word' && exp.assetId === ex.observed.asset) {
        return Math.abs(ex.observed.elapsedMs - exp.expectedStartMs) <= LATE_WINDOW_MS
      }
      return false
    })
    if (nearby) {
      ex.verdict = 'duplicated'
      ex.expected = nearby
    }
  }
  return { verdicts, extras }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function classifyRunHealth(t0, reanchor, verdicts, extras, dispatcher, provenance, manifest) {
  const count = (k) => verdicts.filter((v) => v.verdict === k).length
  const matched = count('matched')
  const late = count('late')
  /** Outside the match window on the EARLY side — drift, but the opposite drift. */
  const early = count('early')
  const missing = count('missing')
  const deferred = count('deferred')
  // Still 0, and honestly so. The candidate pool is pre-filtered on the
  // expected event's OWN identity (text for combo-announces, assetId for
  // per-word), so no code path here can produce a right-time/wrong-asset
  // pairing. Detecting it needs a sequence-alignment matcher; one was
  // prototyped and measured to invent 4-10 false substitutions per session,
  // so it was rejected rather than shipped. See the commit message.
  const wrongAsset = 0
  const duplicated = extras.filter((e) => e.verdict === 'duplicated').length
  const extra = extras.filter((e) => e.verdict === 'extra').length
  const total = verdicts.length

  const comboEvents = (manifest.coachEvents ?? []).filter((e) => e.kind === 'combo-announce')
  const comboExpected = comboEvents.length
  const expectsScoreSlots = comboExpected > 0

  // A deferral we could not tie to any expectation. Still worth surfacing —
  // it means the coach dropped a call we did not predict.
  const deferredUnattributed = Math.max(0, dispatcher.deferredCount - deferred)
  const assetMissing = dispatcher.assetMissingCount
  const notArmed = expectsScoreSlots && !dispatcher.armed

  const provenanceStale = provenance.state === 'mismatch'
  const identityUnknown = provenance.state === 'unavailable'
  // The three SCORE-PATH gates fire on records only the score path writes
  // (`deferred`, `assetMissing`) or on expectations only it creates
  // (`notArmed` needs combo-announce events in the manifest). Suppress them
  // to warnings when the capture and manifest are not provably the same
  // timeline; `missing`/`duplicated` keep hard-failing, because a stale pair
  // can still surface a genuine coach bug.
  //
  // They are INERT on a click-path workout — which is every shipped sample:
  // no such manifest has a combo-announce, and the click path writes neither
  // record. The gates below are what that path actually has.
  const gateSuppressed = provenanceStale || identityUnknown
  const newGates = deferred > 0 || assetMissing > 0 || notArmed
  const reanchorRegression = reanchor.inRound1 > RE_ANCHOR_REGRESSION_CEILING

  // -- gates that hold on EITHER coach path ---------------------------------
  // A clip the coach tried to play and could not: the native player threw
  // on load (`clipMissing`) or on play (`playFailed`). No provenance is
  // needed for these to mean something — the app reported the failure itself.
  const playbackFailures = (dispatcher.playFailedCount ?? 0) + (dispatcher.clipMissingCount ?? 0)
  // Per-bar loop calls. Counted, never itemized (see `verify`).
  const callsExpected = dispatcher.expectedCallBars ?? 0
  const callsDispatched = dispatcher.callsDispatched ?? 0
  const callCoveragePct =
    callsExpected > 0 ? Math.round((callsDispatched / callsExpected) * 100) : null
  const noCalls = callsExpected > 0 && callsDispatched === 0
  const lowCalls = callCoveragePct !== null && !noCalls && callCoveragePct < CALL_COVERAGE_LOW_PCT
  // The expected number is the plan the runner builds its schedule from, so
  // the runner cannot send more calls than it. When a capture holds more,
  // the manifest and the build disagree about the round — which is how the
  // manifest's own under-count went unseen for months (N-20): every such
  // run read as "105 %" and passed.
  const moreCallsThanPlanned = callsExpected > 0 && callsDispatched > callsExpected
  // By name (`matchCallsByName`), where the capture says which plan it ran.
  const byName = dispatcher.callsByName ?? null
  const planStale =
    byName !== null &&
    byName.planHash.manifest !== null &&
    byName.planHash.capture !== null &&
    byName.planHash.manifest !== byName.planHash.capture
  const namedMissing = byName && !planStale ? byName.missing.length : 0
  const namedSkipped = byName && !planStale ? byName.skipped.length : 0
  const namedExtra = byName && !planStale ? byName.extra.length : 0
  // A planned call that was never sent, with no record of why. On the PC
  // nothing loses a log line, so one fails; a device's log drops lines.
  const callsMissingFail = byName !== null && namedMissing > (byName.device ? CALLS_MISSING_DEVICE_LIMIT : 0)

  const hardFail =
    !t0 ||
    provenance.workoutMismatch ||
    missing > 0 ||
    duplicated > 0 ||
    playbackFailures > 0 ||
    noCalls ||
    callsMissingFail ||
    (!gateSuppressed && newGates)
  const softWarn =
    late > 0 ||
    early > 0 ||
    extra > 0 ||
    deferredUnattributed > 0 ||
    reanchorRegression ||
    lowCalls ||
    moreCallsThanPlanned ||
    // The coach drops a call when its lane is busy, by design: said, not failed.
    namedSkipped > 0 ||
    (namedMissing > 0 && !callsMissingFail) ||
    namedExtra > 0 ||
    // A run that cannot be tied to its manifest's timeline is not a pass.
    identityUnknown ||
    (gateSuppressed && newGates)

  return {
    total,
    comboExpected,
    matched,
    late,
    early,
    missing,
    deferred,
    deferredUnattributed,
    assetMissing,
    wrongAsset,
    duplicated,
    extra,
    reanchorInRound1: reanchor.inRound1,
    reanchorTotal: reanchor.total,
    reanchorCount: reanchor.total, // back-compat JSON key
    observedWindowMs: reanchor.observedWindowMs,
    truncated: reanchor.truncated,
    reanchorRegression,
    notArmed,
    expectsScoreSlots,
    playbackFailures,
    callsDispatched,
    callsExpected,
    callCoveragePct,
    noCalls,
    lowCalls,
    moreCallsThanPlanned,
    ...(byName
      ? {
          callsNamed: {
            planned: byName.planned,
            matched: byName.matched,
            skipped: namedSkipped,
            missing: namedMissing,
            extra: namedExtra,
            planStale,
          },
        }
      : {}),
    identityUnknown,
    stale: provenanceStale || planStale,
    provenance: provenance.state,
    hardFail,
    softWarn,
    // STALE is checked AFTER hardFail so it can never mask a real failure,
    // and BEFORE softWarn so a stale-but-clean pair can never report green.
    verdict: hardFail ? 'FAIL' : provenanceStale || planStale ? 'STALE' : softWarn ? 'WARN' : 'PASS',
  }
}

/**
 * The report: the capture and its manifest once, then a section for each
 * round. A capture of one round reads as it always has.
 */
function renderReport(manifestPath, sessionDir, manifest, result) {
  const { provenance, rounds } = result
  const several = rounds.length > 1
  const lines = []
  lines.push(`# First-round verification — ${manifest.workoutName}`)
  lines.push('')
  lines.push(`- Manifest: \`${manifestPath}\``)
  lines.push(`- Session: \`${sessionDir}\``)
  lines.push(`- Manifest timeline hash: \`${manifest.identity.timelineHash}\``)
  if (provenance.state === 'match') {
    lines.push(`- Provenance: **verified** — the app compiled this exact timeline.`)
  } else if (provenance.state === 'mismatch') {
    lines.push(
      `- Provenance: **STALE** — the app compiled \`${provenance.deviceHash}\`, ` +
        `the manifest describes \`${provenance.manifestHash}\`. Per-event rows below ` +
        `are ADVISORY: per-word expectations may still be valid (they derive from ` +
        `\`expandTimeline\`, not from the hashed score), but nothing here is proof.`,
    )
    lines.push(
      `  Regenerate with: \`node --import ./tools/analysis/wav-stub.mjs --import tsx ` +
        `tools/analysis/first-round-manifest.ts --workout=${manifest.workoutId}\` and re-drive.`,
    )
  } else {
    lines.push(
      `- Provenance: **UNVERIFIED** — ${provenance.reason}. The capture carries no ` +
        `compiled-timeline hash, so it cannot be tied to this manifest at all.`,
    )
  }
  if (provenance.workoutMismatch) {
    lines.push(
      `- **FATAL: workout mismatch** — the device ran \`${provenance.deviceWorkout}\`, ` +
        `this manifest is for \`${manifest.workoutId}\`.`,
    )
  }
  if ((provenance.distinctHashes?.length ?? 0) > 1) {
    lines.push(
      `- Note: the dispatcher armed ${provenance.armedCount}× with ` +
        `${provenance.distinctHashes.length} distinct hashes — the capture spans a ` +
        `re-arm (${provenance.distinctHashes.join(', ')}).`,
    )
  }
  const described = manifestRounds(manifest)
  lines.push(
    `- BPM: ${manifest.bpm} · Work duration: ${described.map((r) => `${r.workDurationMs / 1000}s`).join(', ')}`,
  )
  if (several) {
    lines.push('')
    lines.push(`## Verdict: **${result.health.verdict}**`)
    lines.push('')
    lines.push(
      `${result.roundsJudged} of ${result.roundsDescribed} rounds judged` +
        (result.roundsExpected > 0 ? ` — the drive was meant to complete ${result.roundsExpected}` : '') +
        '. A round is judged only when the capture holds it whole.',
    )
    lines.push('')
    lines.push('| Round | State | Verdict | Coach events matched | Calls sent / planned |')
    lines.push('|---|---|---|---|---|')
    for (const round of rounds) {
      if (round.state !== 'judged') {
        const why = round.state === 'opened' ? 'opened, not judged — the capture ends inside it' : 'not in the capture'
        lines.push(`| ${round.roundIndex + 1} | ${why} | — | — | — |`)
        continue
      }
      const h = round.health
      lines.push(`| ${round.roundIndex + 1} | judged | ${h.verdict} | ${h.matched} of ${h.total} | ${h.callsDispatched} / ${h.callsExpected} |`)
    }
    if ((result.health.roundsNotJudged ?? []).length > 0) {
      lines.push('')
      lines.push(
        `> **Round ${result.health.roundsNotJudged.map((r) => r + 1).join(', ')} was meant to be driven and is not whole in the capture.** That fails the run: a check of every round must not quietly become a check of fewer.`,
      )
    }
  }
  // Above the rounds when there are several, so it is not below four of them.
  const ceremonyLines = renderCeremonies(result.ceremonies ?? [])
  if (several) lines.push(...ceremonyLines)
  for (const round of rounds.filter((r) => r.state === 'judged')) {
    renderRound(lines, round, several)
  }
  if (!several) lines.push(...ceremonyLines)
  return lines.join('\n')
}

/** One round of the report. `several` adds the round to its headings. */
function renderRound(lines, round, several) {
  const { t0, health, verdicts, extras, dispatcher } = round
  const label = `round ${round.roundIndex + 1}`
  const heading = (text) => (several ? `## Round ${round.roundIndex + 1} — ${text}` : `## ${text}`)
  if (several) lines.push('')
  lines.push(`- t0 anchor${several ? ` (${label})` : ''}: ${t0 ? t0.source + ' @ ' + t0.ts + 'ms' : 'MISSING (fatal)'}`)
  lines.push('')
  lines.push(heading(`Verdict: **${health.verdict}**`))
  lines.push('')
  lines.push(`| Metric | Count |`)
  lines.push(`|---|---|`)
  lines.push(`| Total expected coach events | ${health.total} |`)
  lines.push(`| Matched (within ±${MATCH_WINDOW_MS}ms) | ${health.matched} |`)
  lines.push(`| Late (fired ${MATCH_WINDOW_MS}–${LATE_WINDOW_MS}ms AFTER its mark) | ${health.late} |`)
  lines.push(`| Early (fired ${MATCH_WINDOW_MS}–${LATE_WINDOW_MS}ms BEFORE its mark) | ${health.early} |`)
  lines.push(`| Missing | ${health.missing} |`)
  lines.push(`| Deferred (coach lane busy — DROPPED) | ${health.deferred} |`)
  lines.push(`| Duplicated | ${health.duplicated} |`)
  lines.push(`| Extra (stray) | ${health.extra} |`)
  if (dispatcher.expectedCallBars > 0) {
    const pct = health.callCoveragePct
    const flag = health.noCalls
      ? ' — NONE (fail)'
      : health.lowCalls
        ? ' — LOW (warn)'
        : health.moreCallsThanPlanned
          ? ' — MORE THAN PLANNED: the manifest and the build disagree (warn)'
          : ''
    lines.push(
      `| Loop calls dispatched (${label}) | ${dispatcher.callsDispatched} / ${dispatcher.expectedCallBars} bars (${pct}%${flag}) |`,
    )
  }
  const named = health.callsNamed
  if (named) {
    lines.push(
      named.planStale
        ? `| Calls by name | not judged — the build ran another plan (${dispatcher.callsByName.planHash.capture}, manifest ${dispatcher.callsByName.planHash.manifest}): STALE |`
        : `| Calls by name | ${named.matched} of ${named.planned} sent as planned · ${named.skipped} skipped, said why · ${named.missing} missing · ${named.extra} not in the plan |`,
    )
    for (const call of (dispatcher.callsByName?.missing ?? []).slice(0, 5))
      lines.push(`| — missing | ${call.slot} at ${Math.round(call.dispatchAtMs)} ms |`)
    for (const call of (dispatcher.callsByName?.skipped ?? []).slice(0, 5))
      lines.push(`| — skipped | ${call.slot} at ${Math.round(call.dispatchAtMs)} ms (${call.reason ?? 'no reason'}) |`)
  }
  lines.push(
    `| Clips that failed to load or play (${label}) | ${health.playbackFailures}` +
      `${health.playbackFailures > 0 ? ` — ${dispatcher.clipMissingCount} did not load, ${dispatcher.playFailedCount} did not play (fail)` : ''} |`,
  )
  const windowSec = Math.round((health.observedWindowMs ?? 0) / 1000)
  const rate =
    health.observedWindowMs > 0
      ? (health.reanchorInRound1 / (health.observedWindowMs / 1000)).toFixed(2)
      : '—'
  lines.push(
    `| Transport re-anchors (${label}) | ${health.reanchorInRound1} ` +
      `(ceiling: ${RE_ANCHOR_REGRESSION_CEILING}) |`,
  )
  lines.push(
    `| Transport re-anchors (whole capture) | ${health.reanchorTotal} — ${rate}/s over ${windowSec}s` +
      `${health.truncated ? ' — capture truncated, count not comparable' : ''} |`,
  )
  lines.push('')
  lines.push(heading('Dispatcher (score path)'))
  lines.push('')
  lines.push(`| Field | Value |`)
  lines.push(`|---|---|`)
  lines.push(`| Armed | ${dispatcher.armed ? 'yes' : '**no**'} |`)
  lines.push(`| totalCompiledSlots | ${dispatcher.totalCompiledSlots ?? '—'} |`)
  lines.push(`| enqueuedSlots | ${dispatcher.enqueuedSlots ?? '—'} |`)
  lines.push(`| announceThenWorkCues | ${dispatcher.announceThenWorkCues ?? '—'} |`)
  lines.push(`| manifest combo-announce expectations (${label}) | ${health.comboExpected} |`)
  lines.push(`| deferred (dropped, lane busy) | ${dispatcher.deferredCount} |`)
  lines.push(`| ...of those, unattributed | ${health.deferredUnattributed} |`)
  lines.push(`| assetMissing | ${dispatcher.assetMissingCount} |`)
  lines.push('')
  if (health.notArmed) {
    lines.push(
      `> **The score path never armed**, yet this manifest expects ` +
        `${health.comboExpected} combo-announce(s) from it.`,
    )
    lines.push('')
  }
  if (verdicts.length > 0) {
    lines.push(heading('Per-event verdicts'))
    lines.push('')
    lines.push(`| # | Expected text | Expected @ ms | Verdict | Observed @ ms | Δ ms |`)
    lines.push(`|---|---|---|---|---|---|`)
    verdicts.forEach((v, i) => {
      const text = (v.expected.text ?? v.expected.assetId ?? '').slice(0, 40)
      const obsMs = v.observed ? Math.round(v.observed.elapsedMs) : '—'
      const dMs = v.deltaMs !== null && v.deltaMs !== undefined ? Math.round(v.deltaMs) : '—'
      lines.push(
        `| ${i + 1} | ${text} | ${Math.round(v.expected.expectedStartMs)} | ${v.verdict} | ${obsMs} | ${dMs} |`,
      )
    })
    lines.push('')
  }
  if (extras.length > 0) {
    lines.push(heading('Extra / duplicated observed events'))
    lines.push('')
    lines.push(`| # | Text | Observed @ ms | Verdict |`)
    lines.push(`|---|---|---|---|`)
    extras.forEach((e, i) => {
      lines.push(
        `| ${i + 1} | ${(e.observed.text ?? '').slice(0, 40)} | ${Math.round(e.observed.elapsedMs)} | ${e.verdict} |`,
      )
    })
    lines.push('')
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { manifest: undefined, session: undefined, rounds: undefined }
  for (const a of argv) {
    if (a.startsWith('--manifest=')) args.manifest = a.slice('--manifest='.length)
    else if (a === '--manifest') args._nextManifest = true
    else if (args._nextManifest) {
      args.manifest = a
      args._nextManifest = false
    } else if (a.startsWith('--rounds=')) args.rounds = a.slice('--rounds='.length)
    else if (a.startsWith('--session=')) args.session = a.slice('--session='.length)
    else if (a === '--session') args._nextSession = true
    else if (args._nextSession) {
      args.session = a
      args._nextSession = false
    }
  }
  if (!args.manifest || !args.session) {
    throw new Error(
      'Usage: node tools/analysis/verify-first-round.mjs --manifest <path.json> --session <sessionDir> [--rounds=<n>|all]',
    )
  }
  return args
}

/** How near a dispatch's logged time must be to the plan's to be that call: the plan's own number, rounded. */
export const CALL_TIME_MATCH_MS = 1
/** How many planned calls may go unsent, with no record of a skip, before a DEVICE drive fails: its log drops lines. A PC drive fails on one. */
export const CALLS_MISSING_DEVICE_LIMIT = 2

/**
 * A round's calls by name: every call the plan holds, held against what the
 * runner sent and what it said it skipped.
 *
 * The runner logs each dispatch with the plan's own slot and time, and each
 * call it drops with why (`workout.clickScript.skipped`), so a planned call
 * is matched, skipped or missing — never a guess. Order does not matter: a
 * section's first call may overtake one that is waiting.
 *
 * @param {{ slot: string, dispatchAtMs: number }[]} planned
 * @param {{ slot?: string, dispatchAtMs?: number }[]} sent the round's call dispatches
 * @param {{ slot?: string, dispatchAtMs?: number, reason?: string }[]} skipped the round's call skips
 */
export function matchCallsByName(planned, sent, skipped) {
  const near = (a, b) =>
    a.slot === b.slot &&
    typeof b.dispatchAtMs === 'number' &&
    Math.abs(a.dispatchAtMs - b.dispatchAtMs) <= CALL_TIME_MATCH_MS
  const unsent = [...sent]
  const missing = []
  const skips = []
  let matched = 0
  for (const call of planned) {
    const i = unsent.findIndex((d) => near(call, d))
    if (i >= 0) {
      unsent.splice(i, 1)
      matched += 1
      continue
    }
    const skip = skipped.find((s) => near(call, s))
    if (skip) skips.push({ slot: call.slot, dispatchAtMs: call.dispatchAtMs, reason: skip.reason ?? null })
    else missing.push({ slot: call.slot, dispatchAtMs: call.dispatchAtMs })
  }
  return {
    planned: planned.length,
    matched,
    skipped: skips,
    missing,
    extra: unsent.map((d) => ({ slot: d.slot ?? null, dispatchAtMs: d.dispatchAtMs ?? null })),
  }
}

/**
 * The rounds a manifest describes.
 *
 * A manifest written before manifests held every round (no `rounds` list)
 * describes round 1 and nothing else, in its top-level fields. Every stored
 * capture's manifest is one of those, and reads here as a list of one.
 */
export function manifestRounds(manifest) {
  if (Array.isArray(manifest.rounds)) return manifest.rounds
  return [
    {
      roundIndex: manifest.roundIndex ?? 0,
      workDurationMs: manifest.workDurationMs ?? 0,
      coachEvents: manifest.coachEvents ?? [],
      expectedCallBars: manifest.expectedCallBars ?? 0,
    },
  ]
}

const medianOf = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

/**
 * Where a round after the first began and ended in a capture.
 *
 * `judged` needs both ends. A round is only judged whole: the default PC
 * drive stops three seconds into round 2, and those three seconds are not a
 * round. Its start is the `work-entered` record that names it; logcat drops
 * lines, so when that one is missing the round is placed by its ring tokens,
 * each of which carries the work clock's reading. Its end is its own
 * `rest-entered`, or `completed` for the last round, which has no rest.
 */
function findLaterRound(events, roundIndex, isLast) {
  const opened = events.find(
    (e) => e.type === 'round.boundary' && e.transition === 'work-entered' && e.roundIndex === roundIndex,
  )
  let t0 = opened ? { ts: opened.ts, source: 'round.boundary work-entered' } : null
  if (!t0) {
    const zeros = events
      .filter((e) => e.type === 'cue.tokenDue' && e.roundIndex === roundIndex && Number.isFinite(e.workElapsedMs))
      // Less whatever of this round's work was spent paused before the token:
      // the round's clock stopped for it and the log's did not.
      .map((e) => e.ts - e.workElapsedMs - pausedBetween(workPausesOf(events, roundIndex), Number.NEGATIVE_INFINITY, e.ts))
    if (zeros.length > 0) {
      t0 = { ts: medianOf(zeros), source: 'cue.tokenDue — the work-entered record is not in the capture' }
    }
  }
  if (!t0) return { state: 'absent', t0: null, window: null }
  const closed = events.find(
    (e) =>
      e.type === 'round.boundary' &&
      e.ts >= t0.ts &&
      ((e.transition === 'rest-entered' && e.roundIndex === roundIndex) || (isLast && e.transition === 'completed')),
  )
  if (!closed) return { state: 'opened', t0, window: null }
  return { state: 'judged', t0, window: { endMs: closed.ts - t0.ts, bounded: true, truncated: false } }
}

/**
 * Judge one round against its part of the manifest.
 *
 * `wholeCapture` is the old behaviour of two counters — deferrals and missing
 * assets were counted across the whole capture — kept for a manifest that
 * describes one round, so that every stored verdict reads as it did. With
 * several rounds each counts its own.
 */
/**
 * The pauses that held a round's WORK, on the log's clock.
 *
 * A pause that held the rest or the countdown stops no round's clock. A
 * capture from before a pause said what it held (`heldPhase` absent) is read
 * as holding the round it names — there are none; every stored capture has
 * no pause at all.
 */
function workPausesOf(events, roundIndex) {
  return pauseSpans(events.filter((e) => e.type === 'round.boundary'), 'ts').filter(
    (span) => span.roundIndex === roundIndex && (span.heldPhase === null || span.heldPhase === 'work'),
  )
}

function judgeRound({ events, manifest, round, provenance, t0, window: wall, wholeCapture, platform }) {
  // How far into the round an event fell: the log's time since the bell, less
  // the time the round was paused before it. The round's clock stops through
  // a pause and the log's does not, so without this everything after a pause
  // reads late by its length — and a lead-in two seconds "late" is "missing".
  const pauses = t0 ? workPausesOf(events, round.roundIndex ?? 0) : []
  const elapsed = (e) => (t0 ? e.ts - t0.ts - pausedBetween(pauses, t0.ts, e.ts) : 0)
  // The round's length on its own clock. `wall` is its length in the log,
  // pauses and all, and is what is handed back: the rest that follows is
  // found on the log's clock.
  const pausedMs = t0 ? pausedBetween(pauses, t0.ts, t0.ts + wall.endMs) : 0
  const window = pausedMs > 0 ? { ...wall, endMs: wall.endMs - pausedMs } : wall
  // Scope observations to the round. Captures run long, so without the bound
  // a round was judged against the next round's traffic and the surplus all
  // landed in `extra`.
  const inWindow = (e) => {
    const ms = elapsed(e)
    return ms >= -LATE_WINDOW_MS && ms <= window.endMs + LATE_WINDOW_MS
  }
  const observed = events
    .filter(
      (e) =>
        e.type === 'voice.combo-announce' ||
        e.type === 'voice.clip' ||
        e.type === 'voice.click-script',
    )
    .map((e) => ({ ...e, elapsedMs: elapsed(e) }))
    .filter(inWindow)
  const deferrals = events
    .filter((e) => e.type === 'slotDispatcher.deferred')
    .map((e) => ({ ...e, elapsedMs: elapsed(e) }))
    .filter((e) => wholeCapture || inWindow(e))
  const reanchorAll = events.filter((e) => e.type === 'transport.reanchor')
  const reanchor = {
    total: reanchorAll.length,
    inRound1: reanchorAll.filter(inWindow).length,
    observedWindowMs: window.bounded ? window.endMs : (window.observedMs ?? window.endMs),
    truncated: window.truncated,
    bounded: window.bounded,
  }
  // Per-bar loop calls: counted against the round's expected number, not
  // itemized — some seventy near-identical verdicts would bury the report.
  const callDispatches = events
    .filter((e) => e.type === 'clickScript.dispatch' && e.kind === 'call')
    .map((e) => ({ ...e, elapsedMs: elapsed(e) }))
    .filter(inWindow)
  const callsDispatched = callDispatches.length
  // By name, when both sides can say which plan: the manifest lists the
  // round's calls and its plan's hash, and the capture logged the plan it
  // ran (a build from before `workout.round.plan` did not, and is judged by
  // count as it always was). A different hash is another plan: STALE.
  const capturePlan = events.find((e) => e.type === 'round.plan' && e.roundIndex === (round.roundIndex ?? 0))
  const byName =
    Array.isArray(round.calls) && capturePlan
      ? {
          ...matchCallsByName(
            round.calls,
            callDispatches,
            events
              .filter((e) => e.type === 'clickScript.skipped' && e.kind === 'call')
              .map((e) => ({ ...e, elapsedMs: elapsed(e) }))
              .filter(inWindow),
          ),
          planHash: { manifest: round.planHash ?? null, capture: capturePlan.planHash ?? null },
          device: platform !== 'web',
        }
      : null
  const dispatcher = {
    callsDispatched,
    // Only where the calls could be named: a report from before reads as it always has.
    ...(byName ? { callsByName: byName } : {}),
    expectedCallBars: round.expectedCallBars ?? 0,
    // Logged once, before the lead-in: it belongs to no round's window.
    armed: events.some((e) => e.type === 'slotDispatcher.armed'),
    deferredCount: deferrals.length,
    assetMissingCount: events.filter(
      (e) => e.type === 'slotDispatcher.assetMissing' && (wholeCapture || inWindow(e)),
    ).length,
    // Scoped to the round, like every other observation: a clip that fails
    // in the walkout or another round is not this round's to answer for.
    playFailedCount: events.filter((e) => e.type === 'voice.playFailed' && inWindow(e)).length,
    clipMissingCount: events.filter((e) => e.type === 'voice.clipMissing' && inWindow(e)).length,
    totalCompiledSlots: provenance.totalCompiledSlots,
    enqueuedSlots: provenance.enqueuedSlots,
    announceThenWorkCues: provenance.announceThenWorkCues,
  }
  const { verdicts, extras } = correlateCoachEvents(round.coachEvents ?? [], observed, deferrals)
  const health = classifyRunHealth(t0, reanchor, verdicts, extras, dispatcher, provenance, {
    ...manifest,
    coachEvents: round.coachEvents ?? [],
  })
  return {
    t0,
    verdicts,
    extras,
    health,
    dispatcher,
    reanchorCount: reanchor.total,
    observedCount: observed.length,
    window: wall,
    // Only where there was one: a report of a round with no pause reads as it always has.
    ...(pausedMs > 0 ? { pausedMs } : {}),
  }
}

const HEALTH_COUNTS = [
  'total',
  'comboExpected',
  'matched',
  'late',
  'early',
  'missing',
  'deferred',
  'deferredUnattributed',
  'assetMissing',
  'wrongAsset',
  'duplicated',
  'extra',
  'reanchorInRound1',
  'playbackFailures',
  'callsDispatched',
  'callsExpected',
]
const HEALTH_FLAGS = [
  'reanchorRegression',
  'notArmed',
  'expectsScoreSlots',
  'noCalls',
  'lowCalls',
  'moreCallsThanPlanned',
  'hardFail',
  'softWarn',
]

/**
 * One health for a whole capture: the counts added up, a flag set if any
 * round set it, and the verdict the worst of them. A list of one is that one,
 * untouched — which is what a single-round manifest has always produced.
 */
function combineHealth(parts) {
  if (parts.length === 1) return parts[0]
  const combined = { ...parts[0] }
  for (const key of HEALTH_COUNTS) combined[key] = parts.reduce((n, h) => n + (h[key] ?? 0), 0)
  for (const key of HEALTH_FLAGS) combined[key] = parts.some((h) => h[key] === true)
  combined.callCoveragePct =
    combined.callsExpected > 0 ? Math.round((combined.callsDispatched / combined.callsExpected) * 100) : null
  combined.stale = parts.some((h) => h.stale === true)
  const named = parts.map((h) => h.callsNamed).filter(Boolean)
  if (named.length > 0) {
    combined.callsNamed = {
      planned: named.reduce((n, c) => n + c.planned, 0),
      matched: named.reduce((n, c) => n + c.matched, 0),
      skipped: named.reduce((n, c) => n + c.skipped, 0),
      missing: named.reduce((n, c) => n + c.missing, 0),
      extra: named.reduce((n, c) => n + c.extra, 0),
      planStale: named.some((c) => c.planStale),
    }
  }
  combined.verdict = combined.hardFail ? 'FAIL' : combined.stale ? 'STALE' : combined.softWarn ? 'WARN' : 'PASS'
  return combined
}

/**
 * Judge a capture against its manifest — every round the manifest describes
 * and the capture holds whole.
 *
 * Round 1 is found as it always was (the first `work-entered`, with the
 * older anchors behind it), so a single-round manifest and every stored
 * capture read exactly as before. Later rounds are found by the boundary
 * that names them, and judged only when both their ends were captured.
 *
 * The top-level result is the whole capture's: counts summed over the
 * judged rounds, the verdict the worst of them. `rounds` has each one.
 *
 * `options.expectRounds` says how many rounds the drive was MEANT to
 * complete. Without it, fewer rounds than the manifest holds is simply a
 * shorter drive. With it, a round that was meant to be driven and is not
 * whole in the capture fails the run — so a check of every round cannot
 * quietly become a check of one.
 *
 * @param {object} manifest
 * @param {string} logcatText
 * @param {{ expectRounds?: number }} [options]
 */
export function verify(manifest, logcatText, options = {}) {
  const events = parseLogcat(logcatText)
  const provenance = checkProvenance(events, manifest)
  const platform = capturePlatform(logcatText)
  const described = manifestRounds(manifest)
  const single = described.length === 1

  const perRound = described.map((round, index) => {
    if (index === 0) {
      const t0 = findT0(events)
      const window = findRoundWindow(events, t0, { workDurationMs: round.workDurationMs })
      return {
        roundIndex: round.roundIndex ?? 0,
        state: 'judged',
        ...judgeRound({ events, manifest, round, provenance, t0, window, wholeCapture: single, platform }),
      }
    }
    const found = findLaterRound(events, round.roundIndex ?? index, index === described.length - 1)
    if (found.state !== 'judged') return { roundIndex: round.roundIndex ?? index, state: found.state, t0: found.t0 }
    return {
      roundIndex: round.roundIndex ?? index,
      state: 'judged',
      ...judgeRound({ events, manifest, round, provenance, t0: found.t0, window: found.window, wholeCapture: false, platform }),
    }
  })

  const judged = perRound.filter((r) => r.state === 'judged')
  const first = perRound[0]
  let health = combineHealth(judged.map((r) => r.health))
  // What is said around the rounds. A rest is judged between the end of the
  // round before it and the start of the round after, so each round says
  // where it began and — when its closing boundary was captured — ended.
  const ceremonies = judgeCeremonies(
    events,
    manifest,
    perRound.map((r) => ({
      t0Ts: r.t0 ? r.t0.ts : null,
      endTs: r.state === 'judged' && r.t0 && r.window?.bounded ? r.t0.ts + r.window.endMs : null,
    })),
  )
  if (ceremonies.length > 0) {
    const { hard, soft, ...counts } = ceremonyHealth(ceremonies, {
      lossless: capturePlatform(logcatText) === 'web',
      suppressed: health.stale === true || health.identityUnknown === true,
    })
    const hardFail = health.hardFail || hard
    const softWarn = health.softWarn || soft
    health = {
      ...health,
      ...counts,
      hardFail,
      softWarn,
      verdict: hardFail ? 'FAIL' : health.stale ? 'STALE' : softWarn ? 'WARN' : 'PASS',
    }
  }
  const expected = Math.min(options.expectRounds ?? 0, described.length)
  const notJudged = perRound.slice(0, expected).filter((r) => r.state !== 'judged')
  if (notJudged.length > 0) {
    // A round the drive was meant to complete is not whole in the capture.
    health = {
      ...health,
      roundsNotJudged: notJudged.map((r) => r.roundIndex),
      hardFail: true,
      verdict: 'FAIL',
    }
  }
  const tagged = (key) =>
    single ? first[key] : judged.flatMap((r) => r[key].map((item) => ({ ...item, roundIndex: r.roundIndex })))
  return {
    t0: first.t0,
    verdicts: tagged('verdicts'),
    extras: tagged('extras'),
    health,
    provenance,
    dispatcher: single
      ? first.dispatcher
      : {
          ...first.dispatcher,
          callsDispatched: judged.reduce((n, r) => n + r.dispatcher.callsDispatched, 0),
          expectedCallBars: judged.reduce((n, r) => n + r.dispatcher.expectedCallBars, 0),
          deferredCount: judged.reduce((n, r) => n + r.dispatcher.deferredCount, 0),
          assetMissingCount: judged.reduce((n, r) => n + r.dispatcher.assetMissingCount, 0),
          playFailedCount: judged.reduce((n, r) => n + r.dispatcher.playFailedCount, 0),
          clipMissingCount: judged.reduce((n, r) => n + r.dispatcher.clipMissingCount, 0),
        },
    reanchorCount: first.reanchorCount,
    observedCount: judged.reduce((n, r) => n + r.observedCount, 0),
    rounds: perRound,
    ceremonies,
    roundsDescribed: described.length,
    roundsJudged: judged.length,
    roundsExpected: expected,
  }
}

function main() {
  const args = parseArgs(process.argv.slice(2))
  if (!existsSync(args.manifest)) {
    console.error(`manifest not found: ${args.manifest}`)
    process.exit(3)
  }
  // drive-workout-first-round writes logcat.txt; monitor-session writes
  // log.txt. Accept either so a mic-monitored session verifies too.
  const sessionLogPath = [join(args.session, 'logcat.txt'), join(args.session, 'log.txt')].find(
    (p) => existsSync(p),
  )
  if (!sessionLogPath) {
    console.error(`session logcat not found: ${join(args.session, 'logcat.txt')} (or log.txt)`)
    process.exit(3)
  }
  const manifest = JSON.parse(readFileSync(args.manifest, 'utf8'))
  const logcatText = readFileSync(sessionLogPath, 'utf8')
  // How many rounds the drive was meant to complete: a number, or `all`.
  // Left out, the capture is judged for whatever rounds it holds whole.
  const expectRounds =
    args.rounds === undefined ? undefined : args.rounds === 'all' ? manifestRounds(manifest).length : Number(args.rounds)
  if (expectRounds !== undefined && !(Number.isInteger(expectRounds) && expectRounds >= 1)) {
    console.error(`--rounds takes a whole number of rounds, or all; got '${args.rounds}'`)
    process.exit(3)
  }
  const result = verify(manifest, logcatText, expectRounds === undefined ? {} : { expectRounds })
  const md = renderReport(basename(args.manifest), args.session, manifest, result)
  const reportPath = join(args.session, 'verify-report.md')
  const jsonPath = join(args.session, 'verify-report.json')
  writeFileSync(reportPath, md, 'utf8')
  writeFileSync(
    jsonPath,
    JSON.stringify(
      {
        workoutId: manifest.workoutId,
        timelineHash: manifest.identity.timelineHash,
        provenance: result.provenance,
        dispatcher: result.dispatcher,
        t0: result.t0,
        health: result.health,
        reanchorCount: result.reanchorCount,
        observedCount: result.observedCount,
        verdicts: result.verdicts,
        extras: result.extras,
        roundsDescribed: result.roundsDescribed,
        roundsJudged: result.roundsJudged,
        roundsExpected: result.roundsExpected,
        ceremonies: result.ceremonies,
        rounds: result.rounds.map((round) => ({
          roundIndex: round.roundIndex,
          state: round.state,
          t0: round.t0 ?? null,
          health: round.health ?? null,
          dispatcher: round.dispatcher ?? null,
        })),
      },
      null,
      2,
    ),
    'utf8',
  )
  console.log(md)
  console.log(`\nWrote ${reportPath}`)
  console.log(`Wrote ${jsonPath}`)
  process.exit(
    result.health.hardFail ? 1 : result.health.stale ? 4 : result.health.softWarn ? 2 : 0,
  )
}

const invokedDirectly = process.argv[1]?.endsWith('verify-first-round.mjs')
if (invokedDirectly) {
  main()
}
