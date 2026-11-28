/**
 * A scripted QA drive: what the app does to itself after Hit It.
 *
 * Every verification drive so far started a workout and let it run. Nothing
 * paused, nothing left the screen — and the faults in exactly those places
 * (a pause that dropped time, a header that read 0:00, a closing bell cut
 * off) were each found by a unit test that finally did what an athlete does.
 * A script makes a real build do it: the same link, and so the same steps,
 * on the PC, the emulator and the tablet.
 *
 * It rides the QA deep link (`script=`) and is honoured only in QA mode, like
 * autostart — which a link cannot switch on.
 *
 * ## The steps
 *
 * Steps are joined by `,`; a step's parts by `~`. Times are milliseconds.
 *
 *   work~<round>~<at>~<hold>     pause `at` ms into round's work, resume after `hold`
 *   rest~<round>~<at>~<hold>     the same, `at` ms into the rest after that round
 *   countdown~<at>~<hold>        the same, `at` ms into the countdown
 *   return~<after>               resume `after` ms after the app is back in front
 *   exit~<after>                 leave by Exit `after` ms after the workout ends
 *
 * Rounds are 1-based, as a person counts them. A phase may have several
 * pauses; each is timed from the round's own clock, so an earlier hold does
 * not move a later pause.
 *
 * There is no "pause after the third call": when a call is due is in the
 * round's plan, so whoever writes the script can name the time.
 *
 * Going to the background is not a step. The app cannot do that to itself;
 * the suite's driver does it, and `return` is what answers it.
 */

export type QaPauseStep =
  | { kind: 'work'; round: number; atMs: number; holdMs: number }
  | { kind: 'rest'; round: number; atMs: number; holdMs: number }
  | { kind: 'countdown'; atMs: number; holdMs: number }

export type QaScriptStep =
  QaPauseStep | { kind: 'return'; afterMs: number } | { kind: 'exit'; afterMs: number }

export type QaScriptParse = { ok: true; steps: QaScriptStep[] } | { ok: false; error: string }

/** A script longer than this is a mistake, not a drive. */
export const QA_SCRIPT_MAX_STEPS = 32
/** No workout runs longer than this; a larger time is a typo. */
const MAX_MS = 3 * 60 * 60 * 1000

const whole = (text: string | undefined, least: number, most: number): number | null => {
  if (text === undefined || !/^\d+$/.test(text)) return null
  const n = Number(text)
  return n >= least && n <= most ? n : null
}

function parseStep(text: string): QaScriptStep | string {
  const [kind, ...parts] = text.split('~')
  const bad = (shape: string): string => `'${text}': expected ${shape}`
  if (kind === 'work' || kind === 'rest') {
    const round = whole(parts[0], 1, 99)
    const atMs = whole(parts[1], 0, MAX_MS)
    const holdMs = whole(parts[2], 1, MAX_MS)
    if (parts.length !== 3 || round === null || atMs === null || holdMs === null) {
      return bad(`${kind}~<round>~<at ms>~<hold ms>`)
    }
    return { kind, round, atMs, holdMs }
  }
  if (kind === 'countdown') {
    const atMs = whole(parts[0], 0, MAX_MS)
    const holdMs = whole(parts[1], 1, MAX_MS)
    if (parts.length !== 2 || atMs === null || holdMs === null) {
      return bad('countdown~<at ms>~<hold ms>')
    }
    return { kind, atMs, holdMs }
  }
  if (kind === 'return' || kind === 'exit') {
    const afterMs = whole(parts[0], 0, MAX_MS)
    if (parts.length !== 1 || afterMs === null) return bad(`${kind}~<after ms>`)
    return { kind, afterMs }
  }
  return `'${text}': unknown step (work, rest, countdown, return, exit)`
}

/** Read a `script=` value. One bad step refuses the whole script. */
export function parseQaScript(text: string): QaScriptParse {
  const pieces = text.split(',').filter((piece) => piece !== '')
  if (pieces.length === 0) return { ok: false, error: 'no steps' }
  if (pieces.length > QA_SCRIPT_MAX_STEPS) {
    return { ok: false, error: `${pieces.length} steps; at most ${QA_SCRIPT_MAX_STEPS}` }
  }
  const steps: QaScriptStep[] = []
  for (const piece of pieces) {
    const step = parseStep(piece)
    if (typeof step === 'string') return { ok: false, error: step }
    steps.push(step)
  }
  for (const kind of ['return', 'exit'] as const) {
    if (steps.filter((step) => step.kind === kind).length > 1) {
      return { ok: false, error: `more than one ${kind} step` }
    }
  }
  return { ok: true, steps }
}

/** One step as it is written in a link, and in the log. */
export function formatQaStep(step: QaScriptStep): string {
  switch (step.kind) {
    case 'work':
    case 'rest':
      return `${step.kind}~${step.round}~${step.atMs}~${step.holdMs}`
    case 'countdown':
      return `countdown~${step.atMs}~${step.holdMs}`
    case 'return':
    case 'exit':
      return `${step.kind}~${step.afterMs}`
  }
}

/** A script as it is written in a link: what `parseQaScript` reads back. */
export function formatQaScript(steps: readonly QaScriptStep[]): string {
  return steps.map(formatQaStep).join(',')
}

/**
 * The pauses a script holds for one phase of one round, in the order they
 * fall. `roundIndex` is the session's, 0-based; the countdown has no round.
 */
export function pausesFor(
  steps: readonly QaScriptStep[],
  phase: 'countdown' | 'work' | 'rest',
  roundIndex: number,
): QaPauseStep[] {
  const mine: QaPauseStep[] = []
  for (const step of steps) {
    if (step.kind === 'countdown' && phase === 'countdown') mine.push(step)
    if ((step.kind === 'work' || step.kind === 'rest') && step.kind === phase) {
      if (step.round === roundIndex + 1) mine.push(step)
    }
  }
  return mine.sort((a, b) => a.atMs - b.atMs)
}
