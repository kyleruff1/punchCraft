/**
 * The QA script, run: pauses chained from timers, a pause somebody else made
 * left alone, the answer to a return, and the way out.
 *
 * The host here is a stand-in for the live screen: a phase that `pause` and
 * `resume` move the way the session does.
 */
import React, { useRef, useState } from 'react'
import { AppState } from 'react-native'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'

import { replaceSinks } from '@diagnostics/logger'
import type { SessionPhase } from '@domain/session/WorkoutSessionClock'
import { parseQaScript, type QaScriptStep } from '@state/qaScript'

import { useQaScript } from '../_useQaScript'

const steps = (text: string): QaScriptStep[] => {
  const parsed = parseQaScript(text)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.steps
}

interface Rig {
  /** What the script did, each with the time since the mount: `pause:script@1000`. */
  did: string[]
  /** `workout.qa.script` records, as `action step`. */
  said: string[]
  /** Move the session to a phase, as a boundary would. */
  enter(phase: SessionPhase, roundIndex?: number): void
  /** A pause the script did not make: the athlete's, or the app going away. */
  pauseFromOutside(): void
  advance(ms: number): void
  /** The app comes back to the front. */
  comeBack(): void
  phase(): SessionPhase
  unmount(): void
}

/** `workClock`: the round's own clock, as the live screen reads it; absent, steps are chained. */
function mount(script: QaScriptStep[] | undefined, workClock?: () => number): Rig {
  let at = 0
  const did: string[] = []
  const said: string[] = []
  const api: {
    enter?: Rig['enter']
    pauseFromOutside?: () => void
    phase?: SessionPhase
  } = {}
  const onAppState = jest.spyOn(AppState, 'addEventListener')
  replaceSinks([
    {
      write: (record) => {
        if (record.code !== 'workout.qa.script') return
        said.push(
          `${String(record.fields.action?.value)}${record.fields.step ? ` ${String(record.fields.step.value)}` : ''}`,
        )
      },
    },
  ])

  function Host(): null {
    const [phase, setPhase] = useState<SessionPhase>('idle')
    const [roundIndex, setRoundIndex] = useState(-1)
    const held = useRef<SessionPhase>('idle')
    api.phase = phase
    api.enter = (next, round) => {
      setPhase(next)
      if (round !== undefined) setRoundIndex(round)
    }
    api.pauseFromOutside = () => {
      held.current = phase
      setPhase('paused')
    }
    useQaScript({
      steps: script,
      phase,
      roundIndex,
      pause: (reason) => {
        did.push(`pause:${reason}@${at}`)
        held.current = phase
        setPhase('paused')
      },
      resume: () => {
        did.push(`resume@${at}`)
        setPhase(held.current)
      },
      exit: () => {
        did.push(`exit@${at}`)
      },
      ...(workClock ? { workElapsedMs: workClock } : {}),
    })
    return null
  }

  let tree!: ReactTestRenderer
  act(() => {
    tree = create(<Host />)
  })
  return {
    did,
    said,
    enter: (phase, roundIndex) => act(() => api.enter?.(phase, roundIndex)),
    pauseFromOutside: () => act(() => api.pauseFromOutside?.()),
    advance: (ms) => {
      // One millisecond at a time, so that `at` is right when a timer fires.
      for (let i = 0; i < ms; i++) {
        at += 1
        act(() => {
          jest.advanceTimersByTime(1)
        })
      }
    },
    comeBack: () => {
      const handler = onAppState.mock.calls.at(-1)?.[1] as ((state: string) => void) | undefined
      if (!handler) throw new Error('the script is not listening for the app coming back')
      act(() => handler('active'))
    },
    phase: () => api.phase as SessionPhase,
    unmount: () => act(() => tree.unmount()),
  }
}

beforeEach(() => {
  jest.useFakeTimers()
})

afterEach(() => {
  replaceSinks([])
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('pauses in a round', () => {
  it('pauses at its time, holds, resumes — and times the next from the round, not the wall', () => {
    const h = mount(steps('work~1~1000~300,work~1~2000~100'))
    h.enter('countdown')
    h.advance(500)
    h.enter('work', 0)
    h.advance(1_000)
    expect(h.did).toEqual(['pause:script@1500'])
    expect(h.phase()).toBe('paused')
    h.advance(300)
    expect(h.did).toEqual(['pause:script@1500', 'resume@1800'])
    // The second pause is due at 2,000 ms of the round: 1,000 ms of work after
    // the first, which the 300 ms hold did not use up.
    h.advance(999)
    expect(h.did).toHaveLength(2)
    h.advance(1)
    expect(h.did[2]).toBe('pause:script@2800')
    h.advance(100)
    expect(h.did[3]).toBe('resume@2900')
    expect(h.said).toEqual([
      'armed',
      'pause work~1~1000~300',
      'resume work~1~1000~300',
      'pause work~1~2000~100',
      'resume work~1~2000~100',
    ])
    h.unmount()
  })

  it('aims a step by the round’s own clock, where the host can read it', () => {
    // Timers fire late, and chained ones add their lateness up: on an
    // emulator a pause meant for a round's last tick fell after the bell. Here
    // the round's clock has run 40 ms past where the chain assumes when the
    // first hold ends, so the second pause comes 40 ms sooner.
    let workMs = 0
    const h = mount(steps('work~1~1000~300,work~1~2000~100'), () => workMs)
    h.enter('work', 0)
    h.advance(1_000)
    expect(h.did).toEqual(['pause:script@1000'])
    workMs = 1_040
    h.advance(300)
    expect(h.did[1]).toBe('resume@1300')
    h.advance(959)
    expect(h.did).toHaveLength(2)
    h.advance(1)
    expect(h.did[2]).toBe('pause:script@2260')
    h.unmount()
  })

  it('belongs to its own round and its own phase', () => {
    const h = mount(steps('work~2~500~100,rest~1~400~100,countdown~200~100'))
    h.enter('countdown')
    h.advance(300)
    expect(h.did).toEqual(['pause:script@200', 'resume@300'])
    h.enter('work', 0)
    h.advance(2_000)
    expect(h.did).toHaveLength(2) // nothing in round 1's work
    h.enter('rest', 0)
    h.advance(500)
    expect(h.did.slice(2)).toEqual(['pause:script@2700', 'resume@2800'])
    h.enter('work', 1)
    h.advance(600)
    expect(h.did.slice(4)).toEqual(['pause:script@3300', 'resume@3400'])
    h.unmount()
  })

  it('leaves alone a pause it did not make: the step is skipped, the chain goes on', () => {
    const h = mount(steps('work~1~1000~300,work~1~2000~100'))
    h.enter('work', 0)
    h.advance(900)
    h.pauseFromOutside()
    h.advance(200)
    expect(h.did).toEqual([])
    expect(h.said).toContain('skipped work~1~1000~300')
    h.unmount()
  })

  it('says a step was missed when the phase moved on first', () => {
    const h = mount(steps('work~1~5000~100'))
    h.enter('work', 0)
    h.advance(1_000)
    h.enter('rest', 0)
    h.advance(5_000)
    expect(h.did).toEqual([])
    expect(h.said).toContain('missed work~1~5000~100')
    h.unmount()
  })

  it('starts afresh on the next workout', () => {
    const h = mount(steps('work~1~100~50'))
    h.enter('work', 0)
    h.advance(200)
    h.enter('completed')
    h.enter('idle')
    h.enter('work', 0)
    h.advance(200)
    expect(h.did).toEqual(['pause:script@100', 'resume@150', 'pause:script@300', 'resume@350'])
    h.unmount()
  })
})

describe('the way out', () => {
  it('leaves by Exit, once, the given time after the workout ends', () => {
    const h = mount(steps('exit~300'))
    h.enter('work', 0)
    h.advance(1_000)
    h.enter('completed')
    h.advance(299)
    expect(h.did).toEqual([])
    h.advance(1)
    expect(h.did).toEqual(['exit@1300'])
    h.advance(5_000)
    expect(h.did).toHaveLength(1)
    h.unmount()
  })
})

describe('the answer to a return', () => {
  it('resumes a session it finds paused, after the wait', () => {
    const h = mount(steps('return~2000'))
    h.enter('work', 0)
    h.advance(1_000)
    h.pauseFromOutside() // the app went away, and the session was held
    h.advance(10_000)
    h.comeBack()
    h.advance(1_999)
    expect(h.did).toEqual([])
    h.advance(1)
    expect(h.did).toEqual(['resume@13000'])
    expect(h.said.at(-1)).toBe('resume return~2000')
    h.unmount()
  })

  it('says so when it finds nothing paused: that is the finding, not a script error', () => {
    const h = mount(steps('return~500'))
    h.enter('work', 0)
    h.advance(1_000)
    h.comeBack()
    h.advance(500)
    expect(h.did).toEqual([])
    expect(h.said.at(-1)).toBe('nothing-to-resume return~500')
    h.unmount()
  })

  it('does not answer a pause the script itself is holding', () => {
    const h = mount(steps('work~1~1000~5000,return~500'))
    h.enter('work', 0)
    h.advance(1_000)
    h.comeBack()
    h.advance(500)
    expect(h.did).toEqual(['pause:script@1000'])
    h.unmount()
  })
})

describe('an ordinary workout', () => {
  it('has no script: nothing is logged, nothing listens', () => {
    // The test environment's AppState is one mock for the whole file, and
    // keeps the calls the tests above made.
    const listen = jest.spyOn(AppState, 'addEventListener')
    listen.mockClear()
    const h = mount(undefined)
    h.enter('work', 0)
    h.advance(1_000)
    h.enter('completed')
    h.advance(1_000)
    expect(h.did).toEqual([])
    expect(h.said).toEqual([])
    expect(listen).not.toHaveBeenCalled()
    h.unmount()
  })
})
