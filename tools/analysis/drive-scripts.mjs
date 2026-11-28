// The scripted drives: what a suite asks the app to do to itself.
//
// A drive used to start a workout and let it run. These make it do what an
// athlete does. Each is a list of steps in the app's own script language
// (`src/state/qaScript.ts`), sent on the QA link, plus — for `away` — what
// the suite's driver does from outside, since an app cannot send itself to
// the background.
//
//   pause   pauses in the countdown, the round and the rest — one just after
//           a call is sent, several between ticks, one in each rest ceremony
//   leave   the whole workout, then out by Exit inside the closing bell
//   away    the app sent away mid-round and again mid-rest, and brought back
//
// The times are read from the manifest, so a script names real moments of
// the workout it is for: when a call is due is in the round's plan.

export const SCRIPT_NAMES = ['pause', 'leave', 'away']

/** Off the 50 ms tick grid on purpose: a tap lands between two ticks. */
const OFF_GRID_MS = 30

/** How long the app is kept away, and how long after returning it resumes. */
export const AWAY_FOR_MS = 20_000
export const RESUME_AFTER_RETURN_MS = 2_000

/**
 * How long past the longest hold a script makes a pause may stand before a
 * drive gives up on it. A pause nobody resumes would otherwise run out the
 * drive's whole budget — twenty minutes of nothing — and be reported as a
 * timeout.
 */
export const LINGERING_PAUSE_GRACE_MS = 15_000

/**
 * @typedef {object} DriveScript
 * @property {string} name
 * @property {string} steps the `script=` value for the QA link; '' for none
 * @property {boolean} wholeWorkout the drive must run to the last bell
 * @property {boolean} click the click is played aloud — it is muted by default, and a muted click builds no loop to judge
 * @property {number} holdsMs time the script holds the workout paused — added to the drive's budget
 * @property {number} longestHoldMs the longest it keeps the workout paused in one go, an absence and the wait after it included
 * @property {{ phase: 'work' | 'rest', roundIndex: number, afterMs: number, forMs: number }[]} away
 *   when the driver sends the app away: so long after a round's `work-entered`
 *   or `rest-entered` record, for so long
 */

/**
 * The script of that name for one workout.
 *
 * @param {string} name one of `SCRIPT_NAMES`
 * @param {{ rounds?: { workDurationMs: number, restAfterMs: number, coachEvents?: { kind: string, expectedStartMs: number }[] }[] }} manifest
 * @returns {DriveScript}
 */
export function driveScript(name, manifest) {
  const first = manifest.rounds?.[0]
  if (!first) throw new Error('the manifest describes no round — regenerate it')
  const workMs = first.workDurationMs
  const restMs = first.restAfterMs

  if (name === 'leave') {
    // Three tenths of a second into a bell that rings for 1.18 s.
    return { name, steps: 'exit~300', wholeWorkout: true, click: true, holdsMs: 0, longestHoldMs: 0, away: [] }
  }

  if (name === 'away') {
    return {
      name,
      steps: `return~${RESUME_AFTER_RETURN_MS}`,
      wholeWorkout: false,
      click: true,
      // The driver's absences and the wait after each return stand in for holds.
      holdsMs: 2 * (AWAY_FOR_MS + RESUME_AFTER_RETURN_MS),
      longestHoldMs: AWAY_FOR_MS + RESUME_AFTER_RETURN_MS,
      away: [
        // Mid-round, with calls and the click going.
        { phase: 'work', roundIndex: 0, afterMs: Math.min(30_000, workMs / 3) + OFF_GRID_MS, forMs: AWAY_FOR_MS },
        // Mid-rest, while the rest line is being spoken.
        ...(restMs >= 20_000 ? [{ phase: /** @type {'rest'} */ ('rest'), roundIndex: 0, afterMs: 4_000 + OFF_GRID_MS, forMs: AWAY_FOR_MS }] : []),
      ],
    }
  }

  if (name === 'pause') {
    // A lead-in's time is in the manifest; a call's is not yet. A pause just
    // after the first lead-in is sent catches a clip mid-sentence either way.
    const leadIn = (first.coachEvents ?? []).find((e) => e.kind === 'lead-in')
    /** @type {{ kind: string, round?: number, atMs: number, holdMs: number }[]} */
    const pauses = [
      { kind: 'countdown', atMs: 4_000 + OFF_GRID_MS, holdMs: 1_500 },
      // Several in one round: a pause that drops time drops it once each.
      { kind: 'work', round: 1, atMs: Math.round(workMs * 0.1) + OFF_GRID_MS, holdMs: 3_000 },
      { kind: 'work', round: 1, atMs: Math.round(workMs * 0.3) + OFF_GRID_MS + 7, holdMs: 500 },
      { kind: 'work', round: 1, atMs: Math.round(workMs * 0.55) + OFF_GRID_MS + 13, holdMs: 2_000 },
      ...(leadIn && leadIn.expectedStartMs + 400 < workMs
        ? [{ kind: 'work', round: 1, atMs: Math.round(leadIn.expectedStartMs) + 400, holdMs: 1_000 }]
        : []),
      // In the last tick of the round: the pause that must ring the bell and hold the rest.
      { kind: 'work', round: 1, atMs: workMs - 20, holdMs: 1_500 },
      ...(restMs >= 20_000
        ? [
            // While the rest line is spoken, and again inside the countdown.
            { kind: 'rest', round: 1, atMs: 5_000 + OFF_GRID_MS, holdMs: 3_000 },
            { kind: 'rest', round: 1, atMs: restMs - 6_000 + OFF_GRID_MS, holdMs: 2_000 },
          ]
        : []),
    ]
    return {
      name,
      steps: pauses
        .map((p) => (p.kind === 'countdown' ? `countdown~${p.atMs}~${p.holdMs}` : `${p.kind}~${p.round}~${p.atMs}~${p.holdMs}`))
        .join(','),
      wholeWorkout: false,
      click: true,
      holdsMs: pauses.reduce((sum, p) => sum + p.holdMs, 0),
      longestHoldMs: Math.max(...pauses.map((p) => p.holdMs)),
      away: [],
    }
  }

  throw new Error(`unknown script '${name}' (known: ${SCRIPT_NAMES.join(', ')})`)
}

/**
 * @typedef {{ transition?: string, roundIndex?: number, monotonicTimeMs?: number }} LoggedBoundary a `workout.round.boundary` record, as any parser reads it
 */

/**
 * The boundary an absence is timed from — the bell that opened its round,
 * or its rest — once the log holds it; undefined until then.
 *
 * @param {DriveScript['away'][number]} absence
 * @param {LoggedBoundary[]} boundaries
 */
export function absenceOpening(absence, boundaries) {
  return boundaries.find((b) => b.transition === `${absence.phase}-entered` && b.roundIndex === absence.roundIndex)
}

/**
 * The boundary that ends a scripted drive, or null while it runs.
 *
 * A script that is over with round 1 ends at the bell that opens round 2,
 * so the rest and the countdown into that bell are in the capture; a
 * one-round workout simply completes. A script that leaves the screen runs
 * to the last bell.
 *
 * @param {LoggedBoundary[]} boundaries in the order logged
 * @param {{ wholeWorkout: boolean }} script
 * @returns {string | null}
 */
export function scriptedDriveEnd(boundaries, { wholeWorkout }) {
  for (const b of boundaries) {
    if (b.transition === 'completed' || b.transition === 'cancelled') return b.transition
    if (!wholeWorkout && b.transition === 'work-entered' && (b.roundIndex ?? 0) >= 1) return b.transition
  }
  return null
}

/** Whether the log ends on a pause that nothing has resumed yet. @param {LoggedBoundary[]} boundaries */
export const endsOnAPause = (boundaries) => boundaries.at(-1)?.transition === 'paused'

/**
 * Why a drive should give up on the pause it is standing in, or null.
 *
 * @param {DriveScript} script
 * @param {number} standingMs how long the log has ended on a pause, by the driver's clock
 */
export function lingeringPause(script, standingMs) {
  const allowed = script.longestHoldMs + LINGERING_PAUSE_GRACE_MS
  return standingMs > allowed
    ? `the workout was paused and nothing resumed it within ${Math.round(allowed / 1000)} s — the longest the script holds one is ${Math.round(script.longestHoldMs / 1000)} s`
    : null
}
