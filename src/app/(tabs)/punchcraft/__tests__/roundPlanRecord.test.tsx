/**
 * A round logs the plan it is about to run.
 *
 * `workout.round.plan`, at each round's first bell: how many calls and
 * lead-ins, and a fingerprint of all of it (`coachPlanHash`). A manifest
 * carries the same fingerprint, so a judge can tell a build that planned
 * something else from one that did not do what it planned.
 */
import { coachPlanHash, planRoundCoachSchedule } from '@domain/coach/roundCoachSchedule'
import { expandTimeline } from '@domain/programs/CueTimeline'
import { bpmForRecipe } from '@domain/workout/cadence'
import { disciplineOf } from '@domain/workout/discipline'
import { getSampleWorkout } from '@domain/workout/samples'
import { findCallClip } from '@audio/voiceAssets/callClips'
import { findClickScript } from '@audio/voiceAssets/clickScriptManifest'

import {
  afterEachRunnerTest,
  beforeEachRunnerTest,
  COUNTDOWN_MS,
  mountRunner,
  ticksIn,
} from './helpers/runnerRig'

const ONE_TWO = getSampleWorkout('quick-one-two').workout

beforeEach(beforeEachRunnerTest)
afterEach(afterEachRunnerTest)

describe('the round’s plan record', () => {
  it('is logged as the round opens, with the fingerprint of the plan the domain makes', async () => {
    const h = await mountRunner({ workout: ONE_TWO })
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + 2)
    const records = h.logged('workout.round.plan')
    expect(records).toHaveLength(1)
    const fields = records[0]!.fields
    expect(fields.roundIndex).toBe(0)

    // The same plan, made here from the domain function the runner calls.
    const vocabulary = fields.vocabulary as 'numbers' | 'techniques'
    const cues = expandTimeline(ONE_TWO, 'orthodox', bpmForRecipe(ONE_TWO.recipe))[0]!.cues
    const planned = planRoundCoachSchedule({
      workoutId: ONE_TWO.id,
      roundIndex: 0,
      cues,
      vocabulary,
      findCall: (motif) => findCallClip(motif, vocabulary, disciplineOf(ONE_TWO)),
      findLeadIn: (slot) => findClickScript(slot, vocabulary),
    })
    expect(fields).toMatchObject({
      calls: planned.entries.filter((e) => e.kind === 'call').length,
      leadIns: planned.entries.filter((e) => e.kind === 'lead-in').length,
      planHash: coachPlanHash(planned.entries),
    })
    expect(fields.calls).toBeGreaterThan(50)
    h.unmount()
  })
})
