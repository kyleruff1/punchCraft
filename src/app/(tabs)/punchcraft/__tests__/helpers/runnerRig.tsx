/**
 * The workout runner, mounted for a test: a fake clock, fake timers, a voice
 * output that only counts, and every log record kept.
 *
 * `roundOpening.test.tsx` and `pauseBetweenTicks.test.tsx` each carry a copy
 * of this; it is here so that the next test does not carry a third.
 *
 * Two things it does that matter. The runner's clock and the frame stamp are
 * the same fake clock, as they are both `performance.now()` on a device. And
 * `drift()` moves the clock with NO tick — which is where a tap really lands,
 * and what time away from the app looks like to the runner.
 */
import React, { useImperativeHandle } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { View } from 'react-native'

import { useWorkoutRunner, TICK_INTERVAL_MS, type WorkoutRunner } from '../../_useWorkoutRunner'
import { createFakeClock, type FakeClock } from '@testing/fakeClock'
import { defaultRecipe } from '@domain/workout/WorkoutRecipe'
import { defaultVoiceCoachPolicy, type VoiceCoachPolicy } from '@domain/coach/VoiceCoachPolicy'
import { StaticPlaybackDetector } from '@audio/ThirdPartyPlaybackDetector'
import { SHARED_WORK_CLOCK_STOPPED, type SharedWorkClock } from '@domain/timing/SharedWorkClock'
import { resetLive, useLiveStore } from '@state/useWorkoutStore'
import { replaceSinks } from '@diagnostics/logger'
import type { VoiceAssetId, VoiceOutputPort } from '@domain/coach/VoiceOutputPort'
import type { GeneratedWorkout } from '@domain/workout/GeneratedWorkout'
import type { PunchEventSource } from '@domain/punch/PunchEventSource'
import type { ProgramRound } from '@domain/workout/WorkoutTokens'

export const WORK_MS = 8_000
export const REST_MS = 2_000
export const COUNTDOWN_MS = 1_000

/** A round of one-two bars, a call to each: `bars` of them, two seconds apart. */
function round(order: number, isLast: boolean): ProgramRound {
  return {
    id: `r${order}`,
    order,
    kind: 'round',
    countsTowardGoal: true,
    theme: `Round ${order}`,
    workDurationMs: WORK_MS,
    restAfterMs: isLast ? 0 : REST_MS,
    targetPunches: 6,
    blocks: [
      {
        id: `r${order}-b1`,
        kind: 'repeated-combo',
        stance: 'inherit',
        startOffsetMs: 2_000,
        durationMs: 6_000,
        gapBeats: 2,
        repeat: 3,
        tokens: [
          { kind: 'punch', number: 1, body: false, beatOffset: 0 },
          { kind: 'punch', number: 2, body: false, beatOffset: 1 },
        ],
      },
    ],
  }
}

export const RIG_WORKOUT: GeneratedWorkout = {
  id: 'runner-rig-fixture',
  recipe: { ...defaultRecipe(), metronome: { enabled: true, volume: 0.6 } },
  schedule: [round(1, false), round(2, true)],
  roundPunchTargets: [6, 6],
  expectedTechniqueDistribution: {},
  estimatedActivePunchesPerMinute: 60,
  warnings: [],
}

class SilentSource implements PunchEventSource {
  readonly id = 'silent'
  readonly capability = { hand: true, timestamp: true, punchType: 'none' as const, velocity: true }
  subscribe(): () => void {
    return () => {}
  }
  start(): void {}
  stop(): void {}
}

/** A voice output that plays nothing and counts what it was asked for. */
export class CountingOutput implements VoiceOutputPort {
  bells = 0
  /** Every click-script clip it was asked to play, by its words. */
  readonly spoken: string[] = []
  /** When the coach lane reports itself busy until; 0 is quiet. */
  busyUntilMs = 0
  readonly metronome = {
    starts: 0,
    stops: 0,
    start(): void {
      this.starts += 1
    },
    stop(): void {
      this.stops += 1
    },
    setVolume(): void {},
  }
  playAsset(id: VoiceAssetId): void {
    if (id === 'bell') this.bells += 1
  }
  speak(): void {}
  tone(): void {}
  cancel(): void {}
  playClickScript(clip: { text: string }): void {
    this.spoken.push(clip.text)
  }
  setVolumes(): void {}
  audibleUntilMs(): number {
    return this.busyUntilMs
  }
}

/** One log record: its code, level, message and fields as logged. */
export interface Logged {
  code: string
  message: string
  fields: Record<string, unknown>
}

export interface RunnerRig {
  runner: WorkoutRunner
  clock: FakeClock
  output: CountingOutput
  /** Every record logged since the mount, in order. */
  log: Logged[]
  /** The records with this code. */
  logged(code: string): Logged[]
  ringClock(): SharedWorkClock
  /** Run `n` whole ticks: the clock and the interval timer together. */
  tick(n?: number): void
  /** Let time pass with no tick. */
  drift(ms: number): void
  do(action: (runner: WorkoutRunner) => void): void
  unmount(): void
}

export const ticksIn = (ms: number): number => Math.ceil(ms / TICK_INTERVAL_MS)

/** Call from `beforeEach`. */
export function beforeEachRunnerTest(): void {
  jest.useFakeTimers()
  resetLive()
}

/** Call from `afterEach`. */
export function afterEachRunnerTest(): void {
  replaceSinks([])
  jest.restoreAllMocks()
  jest.useRealTimers()
  act(() => {
    useLiveStore.getState().resetLive()
  })
}

export async function mountRunner(
  options: { workout?: GeneratedWorkout; policy?: Partial<VoiceCoachPolicy> } = {},
): Promise<RunnerRig> {
  const clock = createFakeClock()
  const slot: { value: SharedWorkClock } = { value: SHARED_WORK_CLOCK_STOPPED }
  const log: Logged[] = []
  const ref = React.createRef<WorkoutRunner>()
  const output = new CountingOutput()
  const voice = {
    output,
    policy: { ...defaultVoiceCoachPolicy(), ...options.policy },
    detector: new StaticPlaybackDetector(false),
  }
  jest.spyOn(performance, 'now').mockImplementation(() => clock.now())
  replaceSinks([
    {
      write: (record) => {
        log.push({
          code: record.code,
          message: record.message,
          fields: Object.fromEntries(
            Object.entries(record.fields).map(([name, field]) => [name, field?.value]),
          ),
        })
      },
    },
  ])

  function Probe(): React.JSX.Element {
    const runner = useWorkoutRunner({
      workout: options.workout ?? RIG_WORKOUT,
      source: new SilentSource(),
      stance: 'orthodox',
      clock,
      countdownMs: COUNTDOWN_MS,
      persistence: null,
      voice,
      workClock: slot,
    })
    useImperativeHandle(ref, () => runner, [runner])
    return <View />
  }

  let tree!: ReactTestRenderer
  act(() => {
    tree = create(<Probe />)
  })
  // The voice gate opens on the detector's first answer — a microtask.
  await act(async () => {
    await Promise.resolve()
  })

  return {
    get runner() {
      return ref.current as WorkoutRunner
    },
    clock,
    output,
    log,
    logged: (code) => log.filter((r) => r.code === code),
    ringClock: () => slot.value,
    tick: (n = 1) => {
      act(() => {
        for (let i = 0; i < n; i++) {
          clock.advance(TICK_INTERVAL_MS)
          jest.advanceTimersByTime(TICK_INTERVAL_MS)
        }
      })
    },
    drift: (ms) => {
      act(() => {
        clock.advance(ms)
      })
    },
    do: (action) => {
      act(() => {
        action(ref.current as WorkoutRunner)
      })
    },
    unmount: () => {
      act(() => {
        tree.unmount()
      })
    },
  }
}
