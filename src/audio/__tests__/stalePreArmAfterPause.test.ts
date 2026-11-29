/**
 * A timer from before a pause cannot touch a later call (N-26).
 *
 * Every per-bar call parks its player back at the start once the clip has
 * finished, from a timer set when the call was sent. The timer carries the
 * call's generation and does nothing if the clip has been sent again since.
 *
 * A pause clears the generations (`cancel(safety)`). They used to be a
 * per-clip counter, so the next send of the same clip started again at 1 —
 * the number the old timer held — and the old timer paused the player
 * sounding the new call. They now come from one counter that never restarts.
 *
 * And a call sent just before a pause, on a player still rewinding, used to
 * start once the rewind settled — inside the pause.
 */
jest.mock('expo-audio', () => ({
  createAudioPlayer: () => {
    throw new Error('expo-audio is not available in tests; inject createPlayer')
  },
  setAudioModeAsync: async () => undefined,
}))
jest.mock('expo-speech', () => ({ speak: () => {}, stop: () => {} }))

import { CLICK_SCRIPT_PREARM_PAD_MS, VoiceOutputExpo } from '../VoiceOutputExpo'
import { AUDIO_PRIORITY } from '@domain/coach/VoiceOutputPort'

function rig() {
  let clock = 0
  let nextId = 1
  const timers: { at: number; fn: () => void; id: number }[] = []
  /** When the click-script player was played and paused, on the rig's clock. */
  const plays: number[] = []
  const pauses: number[] = []
  /** What `seekTo` returns; a test may hold a rewind in flight. */
  let seek: () => Promise<void> = () => Promise.resolve()
  const output = new VoiceOutputExpo({
    clock: () => clock,
    schedule: (fn, delayMs) => {
      const id = nextId++
      timers.push({ at: clock + delayMs, fn, id })
      return id
    },
    cancelScheduled: (handle) => {
      const i = timers.findIndex((t) => t.id === handle)
      if (i >= 0) timers.splice(i, 1)
    },
    createClickScriptPlayer: (() =>
      ({
        volume: 1,
        seekTo: () => seek(),
        play: () => plays.push(clock),
        pause: () => pauses.push(clock),
        remove: () => {},
      }) as never) as never,
    setAudioMode: (async () => {}) as never,
  })
  return {
    output,
    plays,
    pauses,
    setSeek(next: () => Promise<void>): void {
      seek = next
    },
    /** Move the clock on, firing each timer as it falls due, and let promises settle. */
    async advance(ms: number): Promise<void> {
      const until = clock + ms
      for (;;) {
        const due = [...timers].sort((a, b) => a.at - b.at)[0]
        if (!due || due.at > until) break
        clock = Math.max(clock, due.at)
        timers.splice(timers.indexOf(due), 1)
        due.fn()
      }
      clock = until
      for (let i = 0; i < 4; i++) await Promise.resolve()
    },
  }
}

const CALL = { text: 'One, two!', module: 77, durationMs: 700 }

describe('a timer from before a pause', () => {
  it('leaves the same call alone when it is sent again after the resume', async () => {
    const h = rig()
    h.output.playClickScript(CALL) // sent at 0; its timer is due at 700 + the pad
    await h.advance(300)
    h.output.cancel(AUDIO_PRIORITY.safety) // the pause, 300 ms into the call
    expect(h.pauses).toEqual([300])

    await h.advance(200)
    h.output.playClickScript(CALL) // the resume: the same bar's call comes round
    await h.advance(0) // its rewind settles, and it plays
    expect(h.plays).toEqual([0, 500]) // sounding from 500, for 700 ms

    // The first call's timer falls due while the second is still sounding,
    // and does nothing to it.
    const staleAt = CALL.durationMs + CLICK_SCRIPT_PREARM_PAD_MS
    expect(staleAt).toBeLessThan(500 + CALL.durationMs)
    await h.advance(staleAt - 500)
    expect(h.pauses).toEqual([300])
    // The second call's own timer still parks its player once it is done.
    await h.advance(500 + CALL.durationMs + CLICK_SCRIPT_PREARM_PAD_MS - staleAt)
    expect(h.pauses).toEqual([300, 500 + CALL.durationMs + CLICK_SCRIPT_PREARM_PAD_MS])
  })

  it('leaves it alone when there was no pause: the counter has moved on', async () => {
    const h = rig()
    h.output.playClickScript(CALL)
    await h.advance(500)
    h.output.playClickScript(CALL) // sent again with no pause between
    await h.advance(CALL.durationMs + CLICK_SCRIPT_PREARM_PAD_MS - 500)
    // The first timer saw a newer generation and did nothing.
    expect(h.pauses).toEqual([])
  })
})

describe('a call sent just before a pause', () => {
  it('does not start inside the pause once its rewind settles', async () => {
    const h = rig()
    h.output.playClickScript(CALL)
    // Sent again before it was re-armed: this send has to rewind first.
    await h.advance(500)
    let settle: () => void = () => {}
    h.setSeek(() => new Promise<void>((resolve) => (settle = resolve)))
    h.output.playClickScript(CALL) // its rewind is still in flight…
    h.output.cancel(AUDIO_PRIORITY.safety) // …when the workout is paused
    settle()
    await h.advance(0)
    expect(h.plays).toEqual([0])
  })

  it('still starts once its rewind settles when nothing paused it', async () => {
    const h = rig()
    h.output.playClickScript(CALL)
    await h.advance(500)
    let settle: () => void = () => {}
    h.setSeek(() => new Promise<void>((resolve) => (settle = resolve)))
    h.output.playClickScript(CALL)
    settle()
    await h.advance(0)
    expect(h.plays).toEqual([0, 500])
  })
})
