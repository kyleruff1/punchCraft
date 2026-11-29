/**
 * The closing bell rings out.
 *
 * The last round ends on the same ding-ding as every other, and the screen
 * may then free its audio: the workout is over, so nothing holds it once the
 * athlete leaves — Exit, or "See summary". `release()` freed every player at
 * once, the bell among them. The bell is 1,180 ms long, so leaving within
 * about a second of it cut it off.
 *
 * The live screen does wait before it frees — `msUntilQuiet()` — but that
 * window is the coach's SPEECH. Bells are kept out of it on purpose (a bell
 * must never make the coach wait, GH #305), so for the closing bell the wait
 * read zero: the one sound it was written to protect was the one sound it
 * could not see.
 *
 * So the bell is spared by the teardown itself: `release()` frees everything
 * except a bell that is still ringing, and frees that when its ring ends.
 * And a bell still never blocks speech.
 */
import type { AudioPlayer } from 'expo-audio'

// The native audio modules need a binding this workstation does not have;
// every player here is injected.
jest.mock('expo-audio', () => ({
  createAudioPlayer: () => {
    throw new Error('expo-audio is not available in tests; inject createPlayer')
  },
  setAudioModeAsync: async () => undefined,
}))
jest.mock('expo-speech', () => ({ speak: () => {}, stop: () => {} }))

import { BELL_RELEASE_CAP_MS, VoiceOutputExpo } from '../VoiceOutputExpo'
import { replaceSinks } from '@diagnostics/logger'

interface FakePlayer {
  /** What native reports; left undefined, as most players in these tests do. */
  playing?: boolean
  duration: number
  volume: number
  currentTime: number
  plays: number
  seekTo: () => Promise<void>
  play: () => void
  pause: () => void
  remove: () => void
}

/** The bell clip's measured length. */
const BELL_MS = 1_180

function rig({ bellSeconds = BELL_MS / 1000 }: { bellSeconds?: number } = {}) {
  let now = 10_000
  const timers: { fn: () => void; atMs: number; cancelled: boolean }[] = []
  const made: FakePlayer[] = []
  const freed: FakePlayer[] = []
  const makeFake = (): AudioPlayer => {
    const player: FakePlayer = {
      duration: bellSeconds,
      volume: 1,
      currentTime: 0,
      plays: 0,
      seekTo: () => Promise.resolve(),
      play: () => {
        player.plays += 1
      },
      pause: () => {},
      remove: () => {
        freed.push(player)
      },
    }
    made.push(player)
    return player as unknown as AudioPlayer
  }
  const output = new VoiceOutputExpo({
    clock: () => now,
    schedule: (fn, delayMs) => {
      const timer = { fn, atMs: now + delayMs, cancelled: false }
      timers.push(timer)
      return timer
    },
    cancelScheduled: (handle) => {
      ;(handle as { cancelled: boolean }).cancelled = true
    },
    createPlayer: makeFake,
    createClickScriptPlayer: makeFake as never,
    setAudioMode: (async () => {}) as never,
  })
  return {
    output,
    made,
    freed,
    /** Move the clock on, firing every timer that falls due, in order. */
    advance(ms: number): void {
      const until = now + ms
      for (;;) {
        const due = timers
          .filter((t) => !t.cancelled && t.atMs <= until)
          .sort((a, b) => a.atMs - b.atMs)[0]
        if (!due) break
        now = Math.max(now, due.atMs)
        due.cancelled = true
        due.fn()
      }
      now = until
    },
    /** The player the bell is sounding on: the one that has been played. */
    bell(): FakePlayer {
      const ringing = made.filter((p) => p.plays > 0)
      expect(ringing).toHaveLength(1)
      return ringing[0] as FakePlayer
    },
  }
}

describe('a bell that is still ringing when the screen frees its audio', () => {
  it('is spared: everything else is freed at once, the bell when its ring ends', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    const warmed = h.made.length
    expect(warmed).toBeGreaterThan(1)

    h.output.playAsset('bell')
    const bell = h.bell()
    // The athlete taps "See summary" a fifth of a second into the bell.
    h.advance(200)
    h.output.release()

    expect(h.freed).not.toContain(bell)
    expect(h.freed).toHaveLength(warmed - 1)

    // Still ringing a moment before its end…
    h.advance(BELL_MS - 200 - 1)
    expect(h.freed).not.toContain(bell)
    // …and freed once it has rung out. Nothing is left behind.
    h.advance(100)
    expect(h.freed).toContain(bell)
    expect(h.freed).toHaveLength(warmed)
  })

  it('is freed once, and only once, if the audio is freed again while it rings', async () => {
    // A blur and an unmount can both free: the screen's two teardown sites.
    const h = rig()
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    const bell = h.bell()
    h.advance(100)
    h.output.release()
    h.advance(100)
    h.output.release()
    expect(h.freed).not.toContain(bell)
    h.advance(BELL_MS)
    expect(h.freed.filter((p) => p === bell)).toHaveLength(1)
  })

  it('does not come back into the pool: a workout started meanwhile gets a bell of its own', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    const warmed = h.made.length
    h.output.playAsset('bell')
    const old = h.bell()
    h.advance(100)
    h.output.release()

    // Back to the lobby while the old bell is still ringing out.
    await h.output.preload({ light: true })
    expect(h.made).toHaveLength(warmed * 2)
    h.advance(BELL_MS)
    // The old bell was freed; none of the new players was.
    expect(h.freed).toContain(old)
    expect(h.freed).toHaveLength(warmed)
  })
})

describe('a spared bell that began to sound late (N-31)', () => {
  it('is kept until its player says it has stopped, not freed when its length is up', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    const bell = h.bell()
    // Its player started sounding 200 ms after it was told to.
    bell.playing = true
    h.advance(300)
    h.output.release()
    h.advance(BELL_MS - 300 + 100)
    // Its length since it was rung is up; it is still sounding.
    expect(h.freed).not.toContain(bell)
    h.advance(100)
    bell.playing = false
    h.advance(50)
    expect(h.freed).toContain(bell)
  })

  it('is freed a second past its length at the latest, if its player never says', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    const bell = h.bell()
    bell.playing = true
    h.advance(200)
    h.output.release()
    h.advance(BELL_MS - 200 + BELL_RELEASE_CAP_MS - 60)
    expect(h.freed).not.toContain(bell)
    h.advance(120)
    expect(h.freed).toContain(bell)
  })
})

describe('the record of a spared bell', () => {
  // Nobody is listening on a device. These two lines are how a capture says
  // the closing bell rang out.
  const bellLog = (): { message: string; fields: Record<string, unknown> }[] => {
    const lines: { message: string; fields: Record<string, unknown> }[] = []
    replaceSinks([
      {
        write: (record) => {
          if (record.code !== 'workout.voice.bell') return
          lines.push({
            message: record.message,
            fields: Object.fromEntries(
              Object.entries(record.fields).map(([k, f]) => [k, f?.value]),
            ),
          })
        },
      },
    ])
    return lines
  }
  afterEach(() => replaceSinks([]))

  it('says it was spared, and then that it was freed once it had rung', async () => {
    const lines = bellLog()
    const h = rig()
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    h.advance(200)
    h.output.release()
    expect(lines).toEqual([
      {
        message: 'a ringing bell was spared at release',
        fields: { sinceRungMs: 200, ringsForMs: BELL_MS - 200 },
      },
    ])
    h.advance(BELL_MS)
    expect(lines[1]).toEqual({
      message: 'bell freed after its ring',
      // Where its playhead was, and the clip's length: the fake does not move.
      fields: { sinceRungMs: BELL_MS, how: 'ended', positionMs: 0, lengthMs: BELL_MS },
    })
    expect(lines).toHaveLength(2)
  })

  it('says nothing when no bell was ringing', async () => {
    const lines = bellLog()
    const h = rig()
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    h.advance(BELL_MS + 1)
    h.output.release()
    expect(lines).toEqual([])
  })
})

describe('what is sounding now', () => {
  it('counts the players native reports as playing — for the QA return probe', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    expect(h.output.soundingNow()).toEqual({
      pool: 0,
      oneShots: 0,
      clickScripts: 0,
      metronome: false,
    })
    // Native restarted two of them behind the session's back.
    ;(h.made[0] as unknown as { playing: boolean }).playing = true
    ;(h.made[1] as unknown as { playing: boolean }).playing = true
    expect(h.output.soundingNow().pool).toBe(2)
  })
})

describe('a bell that is not ringing', () => {
  it('is freed with everything else once its ring has ended', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    const warmed = h.made.length
    h.output.playAsset('bell')
    h.advance(BELL_MS + 1)
    h.output.release()
    expect(h.freed).toHaveLength(warmed)
  })

  it('is freed with everything else when it was never rung', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    const warmed = h.made.length
    h.output.release()
    expect(h.freed).toHaveLength(warmed)
  })
})

describe('a bell whose length is not known yet', () => {
  it('is given long enough to ring out all the same', async () => {
    // A player reports a length of 0 until its clip has loaded.
    const h = rig({ bellSeconds: 0 })
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    const bell = h.bell()
    h.output.release()
    h.advance(BELL_MS)
    expect(h.freed).not.toContain(bell)
    h.advance(2_000)
    expect(h.freed).toContain(bell)
  })
})

describe('a bell still never blocks speech', () => {
  it('leaves the coach lane quiet: nothing waits on a bell', async () => {
    const h = rig()
    await h.output.preload({ light: true })
    h.output.playAsset('bell')
    expect(h.output.audibleUntilMs()).toBe(0)
    expect(h.output.msUntilQuiet()).toBe(0)
  })
})
