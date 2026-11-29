/**
 * The avatar after a resume (N-27).
 *
 * The avatar's pose is a function of how long ago its punch began, measured
 * in transport ticks: the tick now, less the tick sampled when the punch was
 * adopted. A pause stops the transport and a resume starts a NEW one at tick
 * 0 (`MetronomeTransport.start`: "Absolute tick resets to 0"), with a new
 * generation. The sampled tick is from the old transport, so "now less then"
 * is negative — and the pose clamps a negative age to the strike. The avatar
 * held the strike (or a pump's retract) until the next punch, or until the
 * new transport had counted back up to the old tick.
 *
 * The frame's pose is now decided by `avatarStepForFrame`, which knows the
 * generation the punch was adopted on: a frame on a later one is guard. The
 * hook that calls it is a worklet and is not run here; an emulator drive
 * that pauses is what sees it.
 */
// Reanimated needs a native binding this workstation does not have. The
// helpers under test never touch it; a stub of the imported names lets the
// module load.
jest.mock('react-native-reanimated', () => ({
  runOnJS:
    <A extends unknown[]>(fn: (...args: A) => void) =>
    (...args: A) =>
      fn(...args),
  useSharedValue: <T>(init: T) => ({ value: init }),
  useFrameCallback: () => ({ setActive: () => {} }),
}))
import {
  sharedAnchorCurrentTick,
  type SharedTransportAnchor,
} from '@domain/timing/SharedTransportAnchor'

import { avatarFrameAtWorklet, avatarStepForFrame } from '../useAvatarFrameClock'

const TICKS_PER_MS = 0.96 // 120 bpm
const anchor = (over: Partial<SharedTransportAnchor>): SharedTransportAnchor =>
  ({
    running: true,
    generation: 1,
    anchorTick: 0,
    anchorFrameTimestampMs: 0,
    ticksPerMillisecond: TICKS_PER_MS,
    ...over,
  }) as SharedTransportAnchor

describe('the two halves, which alone still read a negative age as the strike', () => {
  // A punch adopted 60 s into the round, with a 500 ms window.
  const WINDOW_MS = 500
  const adoptedAtMs = 60_000
  const before = anchor({})
  const startedAtTick = sharedAnchorCurrentTick(before, adoptedAtMs)

  it('runs its cycle while the transport that adopted it keeps running', () => {
    const ageAt = (frameMs: number): number =>
      (sharedAnchorCurrentTick(before, frameMs) - startedAtTick) / TICKS_PER_MS
    expect(avatarFrameAtWorklet(ageAt(adoptedAtMs + 100), WINDOW_MS, false)).toBe('step1')
    expect(avatarFrameAtWorklet(ageAt(adoptedAtMs + 2_000), WINDOW_MS, false)).toBe('guard')
  })

  it('reads a negative age once a resume has restarted the transport at tick 0', () => {
    // Paused at 60.2 s, resumed half a minute later: a new transport, from 0.
    const resumedAtMs = 90_200
    const after = anchor({ generation: 2, anchorTick: 0, anchorFrameTimestampMs: resumedAtMs })
    const ageAt = (frameMs: number): number =>
      (sharedAnchorCurrentTick(after, frameMs) - startedAtTick) / TICKS_PER_MS
    expect(ageAt(resumedAtMs + 1_000)).toBeCloseTo(-59_000, 0)
    // Negative is clamped to "just begun": the strike, held…
    expect(avatarFrameAtWorklet(ageAt(resumedAtMs + 1_000), WINDOW_MS, false)).toBe('step1')
    expect(avatarFrameAtWorklet(ageAt(resumedAtMs + 30_000), WINDOW_MS, false)).toBe('step1')
    // …or, for a repeated punch, its retract.
    expect(avatarFrameAtWorklet(ageAt(resumedAtMs + 1_000), WINDOW_MS, false, true)).toBe('step2')
    // It settles to guard by itself only when the new transport has counted
    // back up to the old tick: as long as the round had already run.
    expect(avatarFrameAtWorklet(ageAt(resumedAtMs + adoptedAtMs + 2_000), WINDOW_MS, false)).toBe(
      'guard',
    )
  })
})

describe('avatarStepForFrame', () => {
  const WINDOW_MS = 500
  const frame = (over: Partial<Parameters<typeof avatarStepForFrame>[0]>) =>
    avatarStepForFrame({
      adoptedGeneration: 1,
      generation: 1,
      elapsedMs: 100,
      windowMs: WINDOW_MS,
      isLast: false,
      pump: false,
      ...over,
    })

  it('runs the punch cycle on the transport it was adopted on', () => {
    expect(frame({ elapsedMs: 100 })).toBe('step1')
    expect(frame({ elapsedMs: 100, pump: true })).toBe('step2')
    expect(frame({ elapsedMs: 2_000 })).toBe('guard')
  })

  it('is guard on a later transport, whatever the age reads: a resume restarted it', () => {
    // The age a resume produces: negative by the round's run so far.
    expect(frame({ generation: 2, elapsedMs: -59_000 })).toBe('guard')
    expect(frame({ generation: 2, elapsedMs: -59_000, pump: true })).toBe('guard')
    expect(frame({ generation: 2, elapsedMs: 100 })).toBe('guard')
  })

  it('matches the pose function exactly when the generation has not moved', () => {
    for (const elapsedMs of [-50, 0, 90, 300, 410, 499, 600, 5_000])
      for (const pump of [false, true])
        expect(frame({ elapsedMs, pump })).toBe(
          avatarFrameAtWorklet(elapsedMs, WINDOW_MS, false, pump),
        )
  })
})
