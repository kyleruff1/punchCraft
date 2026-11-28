/**
 * The QA return probe: every change of app state on the record, and — a
 * moment after a return to the front — which players native has playing.
 */
import React from 'react'
import { AppState } from 'react-native'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'

import { replaceSinks } from '@diagnostics/logger'

import { QA_RETURN_PROBE_AFTER_MS, useQaReturnProbe, type Sounding } from '../_useQaReturnProbe'

const QUIET: Sounding = {
  pool: 0,
  oneShots: 0,
  clickScripts: 0,
  metronome: false,
  walkout: false,
  countdown: false,
  restLine: false,
}

function mount(enabled: boolean, sounding: () => Sounding) {
  const log: { code: string; fields: Record<string, unknown> }[] = []
  // The test environment's AppState is one mock for the whole file, and keeps
  // the calls earlier tests made.
  const listen = jest.spyOn(AppState, 'addEventListener')
  listen.mockClear()
  replaceSinks([
    {
      write: (record) =>
        log.push({
          code: record.code,
          fields: Object.fromEntries(Object.entries(record.fields).map(([k, f]) => [k, f?.value])),
        }),
    },
  ])
  function Host(): null {
    useQaReturnProbe({ enabled, phase: () => 'paused', sounding })
    return null
  }
  let tree!: ReactTestRenderer
  act(() => {
    tree = create(<Host />)
  })
  return {
    log,
    listening: () => listen.mock.calls.length,
    appState: (state: string) => {
      const handler = listen.mock.calls.at(-1)?.[1] as ((s: string) => void) | undefined
      if (!handler) throw new Error('nothing is listening')
      act(() => handler(state))
    },
    advance: (ms: number) => act(() => jest.advanceTimersByTime(ms)),
    unmount: () => act(() => tree.unmount()),
  }
}

beforeEach(() => jest.useFakeTimers())
afterEach(() => {
  replaceSinks([])
  jest.restoreAllMocks()
  jest.useRealTimers()
})

describe('the QA return probe', () => {
  it('logs the app leaving and coming back, then what is sounding half a second on', () => {
    let sounding: Sounding = QUIET
    const h = mount(true, () => sounding)
    h.appState('background')
    h.appState('active')
    expect(h.log.map((r) => [r.code, r.fields.state])).toEqual([
      ['workout.qa.appState', 'background'],
      ['workout.qa.appState', 'active'],
    ])
    // Native has restarted the countdown by the time it is asked.
    sounding = { ...QUIET, countdown: true }
    h.advance(QA_RETURN_PROBE_AFTER_MS - 1)
    expect(h.log).toHaveLength(2)
    h.advance(1)
    expect(h.log[2]).toMatchObject({
      code: 'workout.qa.afterReturn',
      fields: { phase: 'paused', countdown: true, metronome: false, pool: 0, restLine: false },
    })
    h.unmount()
  })

  it('asks nothing when the app only went away', () => {
    const h = mount(true, () => QUIET)
    h.appState('background')
    h.advance(5_000)
    expect(h.log.map((r) => r.code)).toEqual(['workout.qa.appState'])
    h.unmount()
  })

  it('does not listen at all outside a QA drive', () => {
    const h = mount(false, () => QUIET)
    expect(h.listening()).toBe(0)
    h.unmount()
  })
})
