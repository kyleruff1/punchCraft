/**
 * A call the coach drops is logged.
 *
 * A per-bar call waits for the coach lane to fall quiet, and gives up once
 * its bar has started: a late call is worse than none. That is by design, and
 * it was silent — only a dropped LEAD-IN wrote a record. So a capture could
 * not tell a call the coach chose to drop from one that was never sent, and a
 * check of each call by name would have had to call both "missing".
 *
 * Driven with a real sample workout: the fixture workouts are not on the
 * click path and plan no calls at all.
 */
import { getSampleWorkout } from '@domain/workout/samples'

import {
  afterEachRunnerTest,
  beforeEachRunnerTest,
  COUNTDOWN_MS,
  mountRunner,
  ticksIn,
  type RunnerRig,
} from './helpers/runnerRig'

const ONE_TWO = getSampleWorkout('quick-one-two').workout
/** Long enough for the first four calls of round 1, one every four seconds. */
const INTO_ROUND_MS = 16_000

const drive = async (
  options: Parameters<typeof mountRunner>[0],
  before?: (h: RunnerRig) => void,
): Promise<RunnerRig> => {
  const h = await mountRunner({ workout: ONE_TWO, ...options })
  before?.(h)
  h.do((runner) => runner.start())
  h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(INTO_ROUND_MS))
  return h
}
const calls = (h: RunnerRig, code: string) => h.logged(code).filter((r) => r.fields.kind === 'call')

beforeEach(beforeEachRunnerTest)
afterEach(afterEachRunnerTest)

describe('a call the coach drops', () => {
  it('is not logged when nothing is dropped', async () => {
    const h = await drive({})
    expect(calls(h, 'workout.clickScript.dispatch').length).toBeGreaterThanOrEqual(3)
    expect(h.logged('workout.clickScript.skipped')).toEqual([])
    h.unmount()
  })

  it('is logged with its name and time when the lane never fell quiet', async () => {
    // What the round plans: the calls that go out when nothing is in the way.
    const free = await drive({})
    const planned = calls(free, 'workout.clickScript.dispatch').map((r) => r.fields.dispatchAtMs)
    free.unmount()
    expect(planned.length).toBeGreaterThanOrEqual(3)

    // The lane reads busy for the whole stretch. A section's first call goes
    // out regardless; every other call waits, and gives up as its bar starts.
    const h = await drive({}, (rig) => {
      rig.output.busyUntilMs = Number.MAX_SAFE_INTEGER
    })
    const sent = calls(h, 'workout.clickScript.dispatch').map((r) => r.fields.dispatchAtMs)
    const dropped = calls(h, 'workout.clickScript.skipped')
    expect(sent).toEqual([planned[0]])
    expect(dropped[0]?.fields).toMatchObject({
      kind: 'call',
      slot: 'call/1-2-.-.',
      dispatchAtMs: planned[1],
      reason: 'window-passed',
    })
    // Each planned call is either sent or dropped — never neither, never both.
    const accounted = [...sent, ...dropped.map((r) => r.fields.dispatchAtMs)]
    expect(accounted).toEqual(planned.slice(0, accounted.length))
    expect(accounted.length).toBeGreaterThanOrEqual(planned.length - 1)
    h.unmount()
  })
  it('says so when the coach was silent on purpose', async () => {
    // Minimal leaves punch commands to the visuals: nothing is sent.
    const h = await drive({ policy: { mode: 'minimal' } })
    expect(calls(h, 'workout.clickScript.dispatch')).toEqual([])
    const dropped = calls(h, 'workout.clickScript.skipped')
    expect(dropped.length).toBeGreaterThanOrEqual(3)
    expect(new Set(dropped.map((r) => r.fields.reason))).toEqual(new Set(['coach-silent']))
    h.unmount()
  })
})
