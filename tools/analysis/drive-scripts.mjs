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
 * @typedef {object} DriveScript
 * @property {string} name
 * @property {string} steps the `script=` value for the QA link; '' for none
 * @property {boolean} wholeWorkout the drive must run to the last bell
 * @property {boolean} click the click is played aloud — it is muted by default, and a muted click builds no loop to judge
 * @property {number} holdsMs time the script holds the workout paused — added to the drive's budget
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
    return { name, steps: 'exit~300', wholeWorkout: true, click: true, holdsMs: 0, away: [] }
  }

  if (name === 'away') {
    return {
      name,
      steps: `return~${RESUME_AFTER_RETURN_MS}`,
      wholeWorkout: false,
      click: true,
      // The driver's absences and the wait after each return stand in for holds.
      holdsMs: 2 * (AWAY_FOR_MS + RESUME_AFTER_RETURN_MS),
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
      away: [],
    }
  }

  throw new Error(`unknown script '${name}' (known: ${SCRIPT_NAMES.join(', ')})`)
}
