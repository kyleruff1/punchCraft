/**
 * The scripted drives: what each asks of the app, read from a manifest.
 *
 * The steps have to be ones the app will read — `parseQaScript` is the app's
 * own reader, so every script here is put through it.
 */
import { parseQaScript } from '../../../src/state/qaScript'
import {
  absenceOpening,
  AWAY_FOR_MS,
  driveScript,
  endsOnAPause,
  LINGERING_PAUSE_GRACE_MS,
  lingeringPause,
  RESUME_AFTER_RETURN_MS,
  SCRIPT_NAMES,
  scriptedDriveEnd,
} from '../drive-scripts.mjs'
import { runQuery } from '../verify-suite.mjs'

const MANIFEST = {
  rounds: [
    {
      roundIndex: 0,
      workDurationMs: 240_000,
      restAfterMs: 60_000,
      coachEvents: [{ kind: 'lead-in', expectedStartMs: 57_965 }],
    },
    { roundIndex: 1, workDurationMs: 240_000, restAfterMs: 0, coachEvents: [] },
  ],
}
const stepsOf = (name, manifest = MANIFEST) => {
  const parsed = parseQaScript(driveScript(name, manifest).steps)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.steps
}

describe('every script', () => {
  it.each(SCRIPT_NAMES)('%s is one the app can read', (name) => {
    expect(stepsOf(name).length).toBeGreaterThan(0)
  })

  it.each(SCRIPT_NAMES)('%s plays the click aloud: muted, the app builds no loop to judge', (name) => {
    expect(driveScript(name, MANIFEST).click).toBe(true)
  })

  it('refuses a name it does not know, and a manifest with no rounds', () => {
    expect(() => driveScript('nap', MANIFEST)).toThrow(/unknown script 'nap' \(known: pause, leave, away\)/)
    expect(() => driveScript('pause', {})).toThrow(/describes no round/)
  })
})

describe('pause', () => {
  const script = driveScript('pause', MANIFEST)
  const steps = stepsOf('pause')

  it('pauses in the countdown, the round and the rest', () => {
    expect(new Set(steps.map((s) => s.kind))).toEqual(new Set(['countdown', 'work', 'rest']))
  })

  it('pauses the round several times: a pause that drops time drops it once each', () => {
    expect(steps.filter((s) => s.kind === 'work').length).toBeGreaterThanOrEqual(4)
  })

  it('lands off the 50 ms tick grid, where a tap lands', () => {
    const offGrid = steps.filter((s) => s.kind !== 'exit' && s.kind !== 'return' && s.atMs % 50 !== 0)
    expect(offGrid.length).toBeGreaterThanOrEqual(5)
  })

  it('pauses just after the first lead-in is sent, mid-sentence', () => {
    expect(steps).toContainEqual({ kind: 'work', round: 1, atMs: 58_365, holdMs: 1_000 })
  })

  it('pauses in the round’s last tick: the pause that must ring the bell and hold the rest', () => {
    expect(steps).toContainEqual({ kind: 'work', round: 1, atMs: 239_980, holdMs: 1_500 })
  })

  it('pauses in both rest ceremonies: the rest line, and the countdown', () => {
    expect(steps.filter((s) => s.kind === 'rest').map((s) => s.atMs)).toEqual([5_030, 54_030])
  })

  it('says how long it holds the workout, for the drive’s budget', () => {
    expect(script.holdsMs).toBe(steps.reduce((sum, s) => sum + (s.holdMs ?? 0), 0))
    expect(script).toMatchObject({ wholeWorkout: false, away: [] })
  })

  it('leaves a short rest alone', () => {
    const short = structuredClone(MANIFEST)
    short.rounds[0].restAfterMs = 10_000
    expect(stepsOf('pause', short).some((s) => s.kind === 'rest')).toBe(false)
  })
})

describe('leave', () => {
  it('runs the whole workout, then goes out by Exit inside the closing bell', () => {
    expect(driveScript('leave', MANIFEST)).toEqual({ name: 'leave', steps: 'exit~300', wholeWorkout: true, click: true, holdsMs: 0, longestHoldMs: 0, away: [] })
  })
})

describe('away', () => {
  const script = driveScript('away', MANIFEST)

  it('has the app answer its own return, and the driver send it away twice', () => {
    expect(script.steps).toBe(`return~${RESUME_AFTER_RETURN_MS}`)
    expect(script.away).toEqual([
      { phase: 'work', roundIndex: 0, afterMs: 30_030, forMs: AWAY_FOR_MS },
      { phase: 'rest', roundIndex: 0, afterMs: 4_030, forMs: AWAY_FOR_MS },
    ])
  })

  it('counts the absences and the waits in the drive’s budget', () => {
    expect(script.holdsMs).toBe(2 * (AWAY_FOR_MS + RESUME_AFTER_RETURN_MS))
  })
})

describe('the link', () => {
  it('carries a script, and carries none for a plain drive', () => {
    const plain = runQuery({ workout: 'quick-one-two', vocab: 'numbers', sim: 'captured-jam', nonce: 'n' })
    expect(plain).not.toContain('script=')
    const scripted = runQuery({ workout: 'quick-one-two', vocab: 'numbers', sim: 'captured-jam', nonce: 'n', script: 'work~1~20030~3000,exit~300' })
    // `~` and the digits need no escaping; the comma does.
    expect(scripted).toContain('&script=work~1~20030~3000%2Cexit~300')
  })

  it('asks for the click aloud only when the drive wants it', () => {
    const run = { workout: 'quick-one-two', vocab: 'numbers', sim: 'captured-jam', nonce: 'n' }
    expect(runQuery(run)).not.toContain('click=')
    expect(runQuery({ ...run, click: false })).not.toContain('click=')
    expect(runQuery({ ...run, click: true })).toMatch(/&click=1$/)
  })
})

describe('what the driver reads from the log as a scripted drive runs', () => {
  const b = (transition, roundIndex, monotonicTimeMs = 0) => ({ transition, roundIndex, monotonicTimeMs })

  it('times an absence from the bell that opens its phase, once that bell is in the log', () => {
    const [inRound, inRest] = driveScript('away', MANIFEST).away
    const log = [b('countdown-entered', -1), b('work-entered', 0, 31_000)]
    expect(absenceOpening(inRound, log)).toEqual(log[1])
    expect(absenceOpening(inRest, log)).toBeUndefined()
    expect(absenceOpening(inRest, [...log, b('rest-entered', 0, 271_000)])).toMatchObject({ monotonicTimeMs: 271_000 })
  })

  it('ends a round-1 drive at the bell of round 2, and a whole one at the last', () => {
    const r1 = [b('work-entered', 0), b('rest-entered', 0)]
    expect(scriptedDriveEnd(r1, { wholeWorkout: false })).toBeNull()
    expect(scriptedDriveEnd([...r1, b('work-entered', 1)], { wholeWorkout: false })).toBe('work-entered')
    expect(scriptedDriveEnd([...r1, b('work-entered', 1)], { wholeWorkout: true })).toBeNull()
    expect(scriptedDriveEnd([...r1, b('work-entered', 1), b('completed', 1)], { wholeWorkout: true })).toBe('completed')
    // A one-round workout simply completes; a stopped one is over too.
    expect(scriptedDriveEnd([...r1, b('completed', 0)], { wholeWorkout: false })).toBe('completed')
    expect(scriptedDriveEnd([b('work-entered', 0), b('cancelled', 0)], { wholeWorkout: true })).toBe('cancelled')
  })

  it('knows a log that ends on a pause nothing has resumed', () => {
    expect(endsOnAPause([b('work-entered', 0), b('paused', 0)])).toBe(true)
    expect(endsOnAPause([b('work-entered', 0), b('paused', 0), b('resumed', 0)])).toBe(false)
    expect(endsOnAPause([])).toBe(false)
  })

  it('gives up on a pause that outstands the longest the script holds one', () => {
    const pause = driveScript('pause', MANIFEST)
    expect(pause.longestHoldMs).toBe(3_000)
    expect(lingeringPause(pause, 3_000 + LINGERING_PAUSE_GRACE_MS)).toBeNull()
    expect(lingeringPause(pause, 3_001 + LINGERING_PAUSE_GRACE_MS)).toBe(
      'the workout was paused and nothing resumed it within 18 s — the longest the script holds one is 3 s',
    )
    // Away holds the workout for the absence and the wait after it.
    expect(driveScript('away', MANIFEST).longestHoldMs).toBe(AWAY_FOR_MS + RESUME_AFTER_RETURN_MS)
  })
})
