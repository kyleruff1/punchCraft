/**
 * A pause lands between two ticks.
 *
 * The runner ticks every 50 ms and a pause is a tap, so the session clock is
 * up to a tick behind when it arrives. Every other suite pauses ON a tick,
 * where there is nothing behind to count — which is how a pause that dropped
 * that time, and a header that read 0:00 for as long as the pause lasted,
 * both went unseen. Same shape as the round that opened a tick early (N-18):
 * here the tap lands between two ticks, as it does on a device.
 */
import React, { useImperativeHandle } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { AppState, View } from 'react-native'

import { HeaderRoundClock } from '../../_layout'
import {
  clickLoopOffsetMs,
  useWorkoutRunner,
  TICK_INTERVAL_MS,
  UNHEARD_ABSENCE_MS,
  type WorkoutRunner,
} from '../_useWorkoutRunner'
import { createFakeClock, type FakeClock } from '@testing/fakeClock'
import { defaultRecipe } from '@domain/workout/WorkoutRecipe'
import { defaultVoiceCoachPolicy } from '@domain/coach/VoiceCoachPolicy'
import { StaticPlaybackDetector } from '@audio/ThirdPartyPlaybackDetector'
import { SHARED_WORK_CLOCK_STOPPED, type SharedWorkClock } from '@domain/timing/SharedWorkClock'
import { getLive, resetLive, useLiveStore } from '@state/useWorkoutStore'
import { replaceSinks } from '@diagnostics/logger'
import type { VoiceAssetId, VoiceOutputPort } from '@domain/coach/VoiceOutputPort'
import type { GeneratedWorkout } from '@domain/workout/GeneratedWorkout'
import type { PunchEventSource } from '@domain/punch/PunchEventSource'
import type { ProgramRound } from '@domain/workout/WorkoutTokens'

const WORK_MS = 4_000
const REST_MS = 2_000
const COUNTDOWN_MS = 1_000
/** Not a multiple of the tick: the tap must land between two of them. */
const SINCE_LAST_TICK_MS = 30

function round(order: number, isLast: boolean): ProgramRound {
  return {
    id: `r${order}`,
    order,
    kind: 'round',
    countsTowardGoal: true,
    theme: `Round ${order}`,
    workDurationMs: WORK_MS,
    restAfterMs: isLast ? 0 : REST_MS,
    targetPunches: 4,
    blocks: [
      {
        id: `r${order}-b1`,
        kind: 'repeated-combo',
        stance: 'inherit',
        startOffsetMs: 500,
        durationMs: 1_000,
        gapBeats: 1,
        repeat: 2,
        tokens: [
          { kind: 'punch', number: 1, body: false, beatOffset: 0 },
          { kind: 'punch', number: 2, body: false, beatOffset: 0.6 },
        ],
      },
    ],
  }
}

const WORKOUT: GeneratedWorkout = {
  id: 'pause-between-ticks-fixture',
  // The click on, as every sample workout has it: a resume restarts it.
  recipe: { ...defaultRecipe(), metronome: { enabled: true, volume: 0.6 } },
  schedule: [round(1, false), round(2, true)],
  roundPunchTargets: [4, 4],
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

/** A voice output that only counts the bells, and the click starts, it was asked for. */
class CountingBells implements VoiceOutputPort {
  bells = 0
  /** The click track: only how often it was started and stopped. */
  readonly metronome = {
    starts: 0,
    stops: 0,
    /** Each start: its loop's length, and where in the loop it began (undefined: its top). */
    started: [] as { loopMs: number; fromMs: number | undefined }[],
    start(loop: { durationMs: number }, _volume: number, _baseBpm?: number, fromMs?: number): void {
      this.starts += 1
      this.started.push({ loopMs: loop.durationMs, fromMs })
    },
    stop(): void {
      this.stops += 1
    },
    setVolume(): void {},
  }
  /** How often every player was hushed (`VoiceOutputPort.hush`). */
  hushes = 0
  hush(): void {
    this.hushes += 1
  }
  playAsset(id: VoiceAssetId): void {
    if (id === 'bell') this.bells += 1
  }
  speak(): void {}
  tone(): void {}
  cancel(): void {}
  playClickScript(): void {}
  setVolumes(): void {}
}

interface Harness {
  runner: WorkoutRunner
  clock: FakeClock
  output: CountingBells
  /** Every `workout.round.boundary` logged so far, as `transition@roundIndex`. */
  boundaries: string[]
  /** The same records, with every field as it was logged. */
  records: Record<string, unknown>[]
  ringClock(): SharedWorkClock
  tick(n?: number): void
  drift(ms: number): void
  do(action: (runner: WorkoutRunner) => void): void
  unmount(): void
}

async function mount(): Promise<Harness> {
  const clock = createFakeClock()
  const slot: { value: SharedWorkClock } = { value: SHARED_WORK_CLOCK_STOPPED }
  const boundaries: string[] = []
  const records: Record<string, unknown>[] = []
  const ref = React.createRef<WorkoutRunner>()
  const output = new CountingBells()
  const voice = {
    output,
    policy: defaultVoiceCoachPolicy(),
    detector: new StaticPlaybackDetector(false),
  }
  jest.spyOn(performance, 'now').mockImplementation(() => clock.now())
  replaceSinks([
    {
      write: (record) => {
        if (record.code !== 'workout.round.boundary') return
        records.push(
          Object.fromEntries(
            Object.entries(record.fields).map(([name, field]) => [name, field?.value]),
          ),
        )
        boundaries.push(
          `${String(record.fields.transition?.value)}@${String(record.fields.roundIndex?.value)}`,
        )
      },
    },
  ])

  function Probe(): React.JSX.Element {
    const runner = useWorkoutRunner({
      workout: WORKOUT,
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
    boundaries,
    records,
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

const ticksIn = (ms: number): number => Math.ceil(ms / TICK_INTERVAL_MS)

/** Start, and run to `intoRoundMs` of round 1's work, on a tick. */
async function inRoundOne(intoRoundMs: number): Promise<Harness> {
  const h = await mount()
  h.do((runner) => runner.start())
  h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(intoRoundMs))
  expect(getLive()).toMatchObject({ phase: 'work', roundIndex: 0 })
  return h
}

beforeEach(() => {
  jest.useFakeTimers()
  resetLive()
})

afterEach(() => {
  replaceSinks([])
  jest.restoreAllMocks()
  jest.useRealTimers()
  act(() => {
    useLiveStore.getState().resetLive()
  })
})

// ---------------------------------------------------------------------------

describe('a pause between two ticks', () => {
  it('counts the time up to the pause, and the round ends when it has been worked', async () => {
    const h = await inRoundOne(1_000)
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    expect(getLive().phase).toBe('paused')
    // The ring clock is published stopped, at the instant of the tap.
    expect(h.ringClock()).toMatchObject({ running: false, workElapsedAtPublishMs: 1_030 })

    h.drift(20_000)
    h.do((runner) => runner.resume())
    // 2,970 ms of the round are left: it ends inside the 60th tick from here,
    // not the 61st — the 30 ms were worked, and are not worked again.
    h.tick(59)
    expect(getLive().phase).toBe('work')
    h.tick(1)
    expect(getLive().phase).toBe('rest')
    h.unmount()
  })

  it('rings the bell and enters the rest, then pauses, when the round ended since the last tick', async () => {
    const h = await inRoundOne(WORK_MS - TICK_INTERVAL_MS)
    const bells = h.output.bells
    // 80 ms on: 30 ms past the end of the round, and no tick has seen it.
    h.drift(TICK_INTERVAL_MS + SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())

    expect(h.boundaries.slice(-2)).toEqual(['rest-entered@0', 'paused@0'])
    expect(h.output.bells).toBe(bells + 1)
    expect(getLive()).toMatchObject({ phase: 'paused', roundIndex: 0 })

    h.drift(20_000)
    h.do((runner) => runner.resume())
    expect(getLive()).toMatchObject({ phase: 'rest', roundIndex: 0 })
    // The rest was 30 ms old when the pause landed, and runs its full length.
    h.tick(ticksIn(REST_MS) - 1)
    expect(getLive().phase).toBe('rest')
    h.tick(1)
    expect(getLive()).toMatchObject({ phase: 'work', roundIndex: 1 })
    h.unmount()
  })
})

describe('the header while paused', () => {
  /** What the header prints for the time left: the tabs header, as rendered. */
  const headerClock = (): string => {
    let tree!: ReactTestRenderer
    act(() => {
      tree = create(<HeaderRoundClock />)
    })
    const text = tree.root.findByProps({ testID: 'round-countdown' }).props.children as string
    act(() => {
      tree.unmount()
    })
    return text
  }

  it('shows the time left in the round, not 0:00', async () => {
    // 2.6 s left: clear of a whole second, where the store's throttle would
    // decide which side of it the header shows.
    const h = await inRoundOne(1_400)
    expect(headerClock()).toBe('0:03')
    h.do((runner) => runner.pause())
    expect(getLive().phase).toBe('paused')
    // It read 0:00 for as long as the pause lasted: a paused session has no
    // phase of its own to be part-way through, and "none" was shown as zero.
    expect(headerClock()).toBe('0:03')
    h.drift(45_000)
    h.tick(3)
    expect(headerClock()).toBe('0:03')

    h.do((runner) => runner.resume())
    h.tick(ticksIn(1_000))
    expect(headerClock()).toBe('0:02')
    h.unmount()
  })

  it('shows the time left in a rest and in the countdown too', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(400))
    h.do((runner) => runner.pause())
    expect(headerClock()).toBe('0:01')
    h.do((runner) => runner.resume())
    h.tick(ticksIn(COUNTDOWN_MS - 400) + ticksIn(WORK_MS) + ticksIn(500))
    expect(getLive().phase).toBe('rest')
    h.do((runner) => runner.pause())
    expect(headerClock()).toBe('0:02')
    h.unmount()
  })
})

// ---------------------------------------------------------------------------
// Found, not fixed (findings doc, §3j). Each test below PINS TODAY'S
// BEHAVIOUR so that it is on the record and a fix has something to turn
// over. None of them says the behaviour is wanted.

describe('time away from the app (N-24)', () => {
  // The test environment's AppState is one mock for the whole file: the
  // runner's listener is the last one added since this test began.
  const appState = jest.spyOn(AppState, 'addEventListener')
  beforeEach(() => appState.mockClear())
  const becomes = (state: string): void => {
    const handlers = appState.mock.calls.map((call) => call[1] as (s: string) => void)
    if (handlers.length === 0) throw new Error('nothing is listening')
    act(() => {
      for (const handler of handlers) handler(state)
    })
  }

  it('is not counted: the workout is held at the last tick, and nothing fires', async () => {
    // The tick is a JS interval, which a backgrounded app does not get, and
    // the session clock is monotonic. The first tick back used to see all the
    // time away as one step: ten minutes fired the rest, round 2 and the end
    // at once, with three bells.
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(500))
    expect(getLive()).toMatchObject({ phase: 'work', roundIndex: 0 })
    const before = h.boundaries.length
    const bells = h.output.bells

    // Heard of a moment late, as Android may tell it.
    h.drift(SINCE_LAST_TICK_MS)
    becomes('background')
    h.drift(10 * 60_000)
    h.tick(1)

    expect(h.boundaries.slice(before)).toEqual(['paused@0'])
    expect(h.records.at(-1)).toMatchObject({
      transition: 'paused',
      heldPhase: 'work',
      reason: 'away',
    })
    expect(h.output.bells).toBe(bells)
    expect(getLive().phase).toBe('paused')
    h.unmount()
  })

  it('counts the time up to leaving when it hears promptly, and nothing after the last tick when it hears late', async () => {
    const h = await inRoundOne(1_000)
    const held = (): number => h.records.at(-1)!.workElapsedMs as number
    // Prompt: 30 ms after a tick, which were worked, and are counted.
    h.drift(SINCE_LAST_TICK_MS)
    becomes('background')
    expect(held()).toBe(1_000 + SINCE_LAST_TICK_MS)
    h.do((runner) => runner.resume())
    h.tick(4)
    // Late: heard 500 ms after the last tick, the timers long stopped.
    h.drift(500)
    becomes('background')
    expect(held()).toBe(1_000 + SINCE_LAST_TICK_MS + 4 * TICK_INTERVAL_MS)
    h.unmount()
  })

  it('stays paused on return, and hushes what Android restarted', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(500))
    becomes('background')
    h.drift(20_000)
    becomes('active')
    h.tick(10)
    expect(getLive().phase).toBe('paused')
    expect(h.output.hushes).toBe(1)
    // Resume is the way back, and the round goes on where it was held.
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.resume())
    expect(getLive().phase).toBe('work')
    h.unmount()
  })

  it('holds a rest and the countdown too', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    becomes('background')
    expect(h.records.at(-1)).toMatchObject({
      transition: 'paused',
      heldPhase: 'countdown',
      reason: 'away',
    })
    h.do((runner) => runner.resume())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(WORK_MS) + ticksIn(500))
    expect(getLive().phase).toBe('rest')
    becomes('background')
    expect(h.records.at(-1)).toMatchObject({
      transition: 'paused',
      heldPhase: 'rest',
      reason: 'away',
    })
    h.unmount()
  })

  it('leaves a paused workout alone, and does not hush one that is running', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(500))
    h.do((runner) => runner.pause())
    const before = h.boundaries.length
    becomes('background')
    expect(h.boundaries.length).toBe(before)
    // The athlete's pause stays the athlete's.
    expect(h.records.at(-1)).toMatchObject({ transition: 'paused', reason: 'athlete' })
    h.do((runner) => runner.resume())
    becomes('active')
    expect(h.output.hushes).toBe(0)
    h.unmount()
  })
})

describe('time away the app never heard about: the backstop', () => {
  it('holds the workout at the last tick, and fires nothing', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(500))
    const before = h.boundaries.length
    const bells = h.output.bells
    h.drift(UNHEARD_ABSENCE_MS + 1)
    h.tick(1)
    expect(h.boundaries.slice(before)).toEqual(['paused@0'])
    expect(h.records.at(-1)).toMatchObject({
      transition: 'paused',
      heldPhase: 'work',
      reason: 'away',
    })
    expect(h.output.bells).toBe(bells)
    expect(getLive().phase).toBe('paused')
    h.unmount()
  })

  it('leaves a stall it has seen before alone', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(500))
    // 3.5 s: the longest the tablet's own log shows its loop stalling in front.
    // In a round this fixture's length that ends the round; it is not held.
    h.drift(3_500)
    h.tick(1)
    expect(getLive().phase).toBe('rest')
    expect(h.records.some((r) => r.transition === 'paused')).toBe(false)
    h.unmount()
  })

  it('does not take a long pause for a gap', async () => {
    const h = await inRoundOne(1_000)
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    h.drift(UNHEARD_ABSENCE_MS * 3)
    h.do((runner) => runner.resume())
    h.tick(1)
    expect(getLive().phase).toBe('work')
    h.unmount()
  })
})

describe('the click on a resume (N-25)', () => {
  it('is not started by resuming a rest', async () => {
    // The click plays in work only, and every rest tears it down. A pause
    // and resume inside a rest started it again, and it played through the
    // rest until the next bell. Paused between two ticks, as a tap is.
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS) + ticksIn(WORK_MS) + ticksIn(500))
    expect(getLive().phase).toBe('rest')
    const starts = h.output.metronome.starts
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    h.drift(2_000)
    h.do((runner) => runner.resume())
    expect(getLive().phase).toBe('rest')
    expect(h.output.metronome.starts).toBe(starts)
    // And the next round's bell still starts it.
    h.tick(ticksIn(REST_MS))
    expect(getLive().phase).toBe('work')
    expect(h.output.metronome.starts).toBe(starts + 1)
    h.unmount()
  })

  it('is not started by resuming the countdown', async () => {
    const h = await mount()
    h.do((runner) => runner.start())
    h.tick(ticksIn(COUNTDOWN_MS / 2))
    expect(getLive().phase).toBe('countdown')
    const starts = h.output.metronome.starts
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    h.do((runner) => runner.resume())
    expect(h.output.metronome.starts).toBe(starts)
    h.unmount()
  })

  it('is started again by resuming work where the round is in its loop (N-29)', async () => {
    // Paused about 1.3 s into the round, between two ticks.
    const h = await inRoundOne(1_280)
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    h.drift(2_000)
    h.do((runner) => runner.resume())
    const { loopMs, fromMs } = h.output.metronome.started.at(-1)!
    // Where the round's own clock was held, from the pause's record.
    const held = h.records.filter((r) => r.transition === 'paused').at(-1)!.workElapsedMs as number
    expect(fromMs).toBe(clickLoopOffsetMs(held, loopMs))
    expect(fromMs).toBeGreaterThan(0)
    // The round's first start is from its top, as it always was.
    expect(h.output.metronome.started[0]!.fromMs).toBe(0)
    h.unmount()
  })

  it('is started again by resuming work', async () => {
    const h = await inRoundOne(1_000)
    const starts = h.output.metronome.starts
    h.drift(SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    h.do((runner) => runner.resume())
    expect(getLive().phase).toBe('work')
    expect(h.output.metronome.starts).toBe(starts + 1)
    h.unmount()
  })
})

describe('the boundary record of a pause', () => {
  const lastPause = (h: Harness): Record<string, unknown> =>
    h.records.filter((r) => r.transition === 'paused').at(-1) as Record<string, unknown>

  it('says what the pause is holding, and that the athlete asked for it', async () => {
    const h = await inRoundOne(1_000)
    h.do((runner) => runner.pause())
    expect(lastPause(h)).toMatchObject({ roundIndex: 0, heldPhase: 'work', reason: 'athlete' })

    h.do((runner) => runner.resume())
    h.tick(ticksIn(WORK_MS - 1_000) + ticksIn(500))
    expect(getLive().phase).toBe('rest')
    h.do((runner) => runner.pause())
    expect(lastPause(h)).toMatchObject({ roundIndex: 0, heldPhase: 'rest', reason: 'athlete' })
    h.unmount()
  })

  it('says when it was a QA script, or the app leaving the front', async () => {
    const h = await inRoundOne(1_000)
    h.do((runner) => runner.pause('script'))
    expect(lastPause(h).reason).toBe('script')
    h.do((runner) => runner.resume())
    h.do((runner) => runner.pause('away'))
    expect(lastPause(h).reason).toBe('away')
    h.do((runner) => runner.resume())
    // The reason is the last pause’s, not one remembered from before.
    h.do((runner) => runner.pause())
    expect(lastPause(h).reason).toBe('athlete')
    h.unmount()
  })

  it('holds the rest when the pause’s own slice ended the round', async () => {
    const h = await inRoundOne(WORK_MS - TICK_INTERVAL_MS)
    h.drift(TICK_INTERVAL_MS + SINCE_LAST_TICK_MS)
    h.do((runner) => runner.pause())
    expect(lastPause(h)).toMatchObject({ heldPhase: 'rest', reason: 'athlete' })
    h.unmount()
  })

  it('leaves every other boundary record as it was: no held phase, no reason', async () => {
    const h = await inRoundOne(1_000)
    const opened = h.records.find((r) => r.transition === 'work-entered') as Record<string, unknown>
    expect(Object.keys(opened).sort()).toEqual([
      'monotonicTimeMs',
      'roundIndex',
      'transition',
      'workElapsedMs',
    ])
    h.unmount()
  })
})

describe('clickLoopOffsetMs', () => {
  it('is where the round is in the loop', () => {
    expect(clickLoopOffsetMs(58_378, 1_000)).toBe(378)
    expect(clickLoopOffsetMs(127_600, 1_000)).toBe(600)
    expect(clickLoopOffsetMs(119_700, 600)).toBe(300)
  })

  it('is the top within a tick of the loop starting: a round opening on its bell', () => {
    expect(clickLoopOffsetMs(0, 1_000)).toBe(0)
    expect(clickLoopOffsetMs(TICK_INTERVAL_MS - 1, 1_000)).toBe(0)
    expect(clickLoopOffsetMs(1_000 + 20, 1_000)).toBe(0)
    expect(clickLoopOffsetMs(TICK_INTERVAL_MS, 1_000)).toBe(TICK_INTERVAL_MS)
  })

  it('is the top for a loop it cannot place', () => {
    expect(clickLoopOffsetMs(5_000, 0)).toBe(0)
    expect(clickLoopOffsetMs(Number.NaN, 1_000)).toBe(0)
    expect(clickLoopOffsetMs(-40, 1_000)).toBe(0)
  })
})
