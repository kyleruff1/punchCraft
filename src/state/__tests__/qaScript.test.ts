/**
 * The QA script's language: what a `script=` value may say, and how it reads.
 */
import {
  formatQaScript,
  parseQaScript,
  pausesFor,
  QA_SCRIPT_MAX_STEPS,
  type QaScriptStep,
} from '../qaScript'

const steps = (text: string): QaScriptStep[] => {
  const parsed = parseQaScript(text)
  if (!parsed.ok) throw new Error(parsed.error)
  return parsed.steps
}
const errorOf = (text: string): string => {
  const parsed = parseQaScript(text)
  return parsed.ok ? '' : parsed.error
}

describe('parseQaScript', () => {
  it('reads each kind of step', () => {
    expect(
      steps('work~1~20030~3000,rest~1~5000~2500,countdown~4000~1500,return~2000,exit~300'),
    ).toEqual([
      { kind: 'work', round: 1, atMs: 20_030, holdMs: 3_000 },
      { kind: 'rest', round: 1, atMs: 5_000, holdMs: 2_500 },
      { kind: 'countdown', atMs: 4_000, holdMs: 1_500 },
      { kind: 'return', afterMs: 2_000 },
      { kind: 'exit', afterMs: 300 },
    ])
  })

  it('writes a script back as it read it', () => {
    const text = 'work~1~20030~3000,work~1~40070~500,rest~2~0~1000,exit~0'
    expect(formatQaScript(steps(text))).toBe(text)
  })

  it('refuses the whole script for one bad step, and says which', () => {
    expect(errorOf('work~1~20030~3000,nap~5')).toMatch(/'nap~5': unknown step/)
    expect(errorOf('work~1~20030')).toMatch(/expected work~<round>~<at ms>~<hold ms>/)
    expect(errorOf('work~0~1000~1000')).toMatch(/expected work/) // rounds are counted from 1
    expect(errorOf('work~1~1000~0')).toMatch(/expected work/) // a pause has to hold
    expect(errorOf('rest~1~-5~100')).toMatch(/expected rest/)
    expect(errorOf('exit~soon')).toMatch(/expected exit~<after ms>/)
    expect(errorOf('countdown~1000')).toMatch(/expected countdown/)
    expect(errorOf('')).toBe('no steps')
  })

  it('allows one way out and one answer to a return', () => {
    expect(errorOf('exit~100,exit~200')).toBe('more than one exit step')
    expect(errorOf('return~100,return~200')).toBe('more than one return step')
  })

  it('refuses a script too long to be a drive', () => {
    const many = Array.from({ length: QA_SCRIPT_MAX_STEPS + 1 }, (_, i) => `work~1~${i * 1000}~10`)
    expect(errorOf(many.join(','))).toMatch(/at most 32/)
  })
})

describe('pausesFor', () => {
  const script = steps(
    'work~1~40000~500,work~1~20030~3000,work~2~1000~100,rest~1~5000~2500,countdown~4000~1500,exit~300',
  )

  it('gives a phase of a round its pauses, in the order they fall', () => {
    expect(pausesFor(script, 'work', 0).map((s) => s.atMs)).toEqual([20_030, 40_000])
    expect(pausesFor(script, 'work', 1).map((s) => s.atMs)).toEqual([1_000])
    expect(pausesFor(script, 'rest', 0).map((s) => s.atMs)).toEqual([5_000])
    expect(pausesFor(script, 'countdown', -1).map((s) => s.atMs)).toEqual([4_000])
  })

  it('gives nothing to a phase the script does not name', () => {
    expect(pausesFor(script, 'work', 2)).toEqual([])
    expect(pausesFor(script, 'rest', 1)).toEqual([])
  })
})
