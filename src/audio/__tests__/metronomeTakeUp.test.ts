/**
 * The click taken up where the round is in its beat (N-29, N-30).
 *
 * After a resume, or at a section's subdivision swap, the click used to
 * start its loop from the top wherever the round was — and so played off
 * the rings for as long as it ran: up to 437 ms on the emulator. It now
 * starts where the round is in the loop. Started part-way, it is silent
 * until its seek lands, so no click from the top is heard; and it reports no
 * position until then, so the transport is not told the click is somewhere
 * it is not.
 */
interface FakePlaylist {
  volume: number
  playing: boolean
  plays: number
  seeks: number[]
  /** Volume at each play() call. */
  volumesAtPlay: number[]
  destroyed: boolean
  /** Settles the seek in flight, if one is held. */
  settle: () => void
  report: (currentTime: number) => void
  play(): void
  pause(): void
  seekTo(sec: number): Promise<void>
  destroy(): void
  addListener(event: string, cb: (s: { currentTime: number; duration: number }) => void): () => void
}

const mockBuilt: FakePlaylist[] = []
const mockSeek = { hold: false }

jest.mock('expo-audio', () => ({
  createAudioPlaylist: (): FakePlaylist => {
    let listener: ((s: { currentTime: number; duration: number }) => void) | null = null
    const pl: FakePlaylist = {
      volume: 1,
      playing: false,
      plays: 0,
      seeks: [],
      volumesAtPlay: [],
      destroyed: false,
      settle: () => {},
      report(currentTime) {
        listener?.({ currentTime, duration: 1 })
      },
      play() {
        this.plays += 1
        this.volumesAtPlay.push(this.volume)
        this.playing = true
      },
      pause() {
        this.playing = false
      },
      seekTo(sec) {
        this.seeks.push(sec)
        if (!mockSeek.hold) return Promise.resolve()
        return new Promise<void>((resolve) => (this.settle = resolve))
      },
      destroy() {
        this.destroyed = true
      },
      addListener(_event, cb) {
        listener = cb
        return () => {
          listener = null
        }
      },
    }
    mockBuilt.push(pl)
    return pl
  },
}))

import { MetronomePlayer, type MetronomePositionReport } from '../MetronomePlayer'
import type { MetronomeLoop } from '../voiceAssets/metronomeAssets'

const LOOP_A: MetronomeLoop = {
  baseBpm: 60,
  division: 2,
  swing: 0.5,
  durationMs: 1_000,
  module: 42,
}
const LOOP_B: MetronomeLoop = {
  baseBpm: 60,
  division: 3,
  swing: 0.5,
  durationMs: 1_000,
  module: 43,
}
const settled = async (): Promise<void> => {
  for (let i = 0; i < 4; i += 1) await Promise.resolve()
}
const observer = (reports: MetronomePositionReport[]) => ({
  now: () => 0,
  onPositionReport: (r: MetronomePositionReport) => reports.push(r),
})

beforeEach(() => {
  mockBuilt.length = 0
  mockSeek.hold = false
})

describe('a loop started part-way into its beat', () => {
  it('is taken up there, silent until its seek lands, then at its volume', async () => {
    mockSeek.hold = true
    const p = new MetronomePlayer()
    p.start(LOOP_A, 0.6, undefined, 400)
    const pl = mockBuilt[0]!
    expect(pl.seeks).toEqual([0.4])
    expect(pl.volume).toBe(0)
    pl.settle()
    await settled()
    expect(pl.volume).toBeCloseTo(0.6, 5)
  })

  it('is silent from the moment it plays, on a new loop and the same one: no click from its top', () => {
    const p = new MetronomePlayer()
    p.start(LOOP_A, 0.6, undefined, 400)
    expect(mockBuilt[0]!.volumesAtPlay).toEqual([0])
    p.start(LOOP_A, 0.6, undefined, 700)
    expect(mockBuilt[0]!.volumesAtPlay).toEqual([0, 0])
  })

  it('reports no position until its seek has landed', async () => {
    mockSeek.hold = true
    const reports: MetronomePositionReport[] = []
    const p = new MetronomePlayer()
    p.start(LOOP_A, 0.6, observer(reports), 400)
    const pl = mockBuilt[0]!
    pl.report(0.02) // still at the top
    expect(reports).toEqual([])
    pl.settle()
    await settled()
    pl.report(0.45)
    expect(reports.map((r) => r.wrappedPositionSec)).toEqual([0.45])
  })

  it('is taken up there on the same loop too — a resume', async () => {
    const p = new MetronomePlayer()
    p.start(LOOP_A, 0.6)
    p.start(LOOP_A, 0.6, undefined, 750)
    const pl = mockBuilt[0]!
    expect(mockBuilt).toHaveLength(1)
    expect(pl.seeks).toEqual([0.75])
    await settled()
    expect(pl.volume).toBeCloseTo(0.6, 5)
  })

  it('starts from its top as before at 0: a round opening on its bell', () => {
    const p = new MetronomePlayer()
    p.start(LOOP_A, 0.6)
    const pl = mockBuilt[0]!
    expect(pl.seeks).toEqual([])
    expect(pl.volumesAtPlay).toEqual([expect.closeTo(0.6, 5)])
    p.start(LOOP_A, 0.6, undefined, 0)
    expect(pl.seeks).toEqual([0])
  })

  it('does not let a seek that lands late turn up a later start', async () => {
    mockSeek.hold = true
    const p = new MetronomePlayer()
    p.start(LOOP_A, 0.6, undefined, 400)
    const first = mockBuilt[0]!
    p.start(LOOP_B, 0.6, undefined, 300) // a swap before the first seek landed
    first.settle()
    await settled()
    // The first playlist is gone; its late seek turned nothing up.
    expect(first.destroyed).toBe(true)
    expect(mockBuilt[1]!.volume).toBe(0)
  })
})
