/**
 * The snapshot tool: every judge's whole report, hashed, to be diffed.
 *
 * What is tested here is the part that decides whether "nothing moved" can be
 * believed: that two reports saying the same thing hash the same whatever
 * order their keys came in, that a report which says something else does not,
 * and that the diff names what moved.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { diffSnapshots, hashOf, parseArgs, scriptOf, stableJson, workoutOf } from '../report-snapshot.mjs'

describe('stableJson and hashOf', () => {
  it('reads the same whatever order the keys were written in', () => {
    const a = { verdict: 'PASS', health: { matched: 3, late: 0 }, rounds: [{ b: 1, a: 2 }] }
    const b = { rounds: [{ a: 2, b: 1 }], health: { late: 0, matched: 3 }, verdict: 'PASS' }
    expect(stableJson(a)).toBe(stableJson(b))
    expect(hashOf(a)).toBe(hashOf(b))
  })

  it('moves when one number moves, however deep', () => {
    const report = (lateMs) => ({ rounds: [{ rings: [{ lateMs }] }] })
    expect(hashOf(report(13.4))).not.toBe(hashOf(report(13.5)))
  })

  it('keeps the order of a list: a report’s rows are in order for a reason', () => {
    expect(hashOf([1, 2])).not.toBe(hashOf([2, 1]))
  })

  it('reads a Set and a Map, and a number that is not finite', () => {
    expect(stableJson({ called: new Set(['b', 'a']) })).toBe('{"called":["b","a"]}')
    expect(stableJson({ end: Number.POSITIVE_INFINITY })).toBe('{"end":"Infinity"}')
    expect(stableJson({ gone: undefined, kept: null })).toBe('{"kept":null}')
  })
})

describe('workoutOf', () => {
  it('reads the workout and its manifest from the folder’s name', () => {
    expect(workoutOf('runs/full/body-work')).toEqual({ workout: 'body-work', manifest: 'body-work.json' })
    expect(workoutOf('runs/full/body-work.techniques').manifest).toBe('body-work.techniques.json')
    // A drive that was re-driven, and a hand capture stamped with its time.
    expect(workoutOf('suites/x/quick-one-two.retry').manifest).toBe('quick-one-two.json')
    expect(workoutOf('sessions/heavy-hands-1789071396290').manifest).toBe('heavy-hands.json')
  })
})

describe('diffSnapshots', () => {
  const entry = (hash, digest) => ({ hash, digest })
  const before = {
    captures: {
      'pc:runs/a/body-work': { verify: entry('h1', 'PASS'), rings: entry('h2', 'PASS') },
      'pc:runs/a/heavy-hands': { verify: entry('h3', 'PASS') },
    },
  }

  it('finds nothing moved between a snapshot and itself', () => {
    expect(diffSnapshots(before, before)).toEqual({ same: 3, moved: [] })
  })

  it('names the capture and the judge whose report moved, with both digests', () => {
    const after = structuredClone(before)
    after.captures['pc:runs/a/body-work'].rings = entry('h9', 'WARN')
    expect(diffSnapshots(before, after)).toEqual({
      same: 2,
      moved: [{ capture: 'pc:runs/a/body-work', judge: 'rings', was: 'PASS', now: 'WARN' }],
    })
  })

  it('counts a report that appeared or went as moved', () => {
    const after = structuredClone(before)
    delete after.captures['pc:runs/a/heavy-hands']
    after.captures['pc:runs/a/body-work'].sound = entry('h7', 'clips 81/81')
    const { moved } = diffSnapshots(before, after)
    expect(moved).toEqual([
      { capture: 'pc:runs/a/body-work', judge: 'sound', was: null, now: 'clips 81/81' },
      { capture: 'pc:runs/a/heavy-hands', judge: 'verify', was: 'PASS', now: null },
    ])
  })
})

describe('parseArgs', () => {
  it('takes an output file and roots of the three kinds', () => {
    expect(parseArgs(['--out', 'x.json', '--pc', 'runs', '--device', 'suites', '--tablet', 'T'])).toEqual({
      out: 'x.json',
      diff: null,
      roots: [
        { kind: 'pc', dir: 'runs' },
        { kind: 'device', dir: 'suites' },
        { kind: 'tablet', dir: 'T' },
      ],
    })
  })

  it('takes two snapshots to diff', () => {
    expect(parseArgs(['--diff', 'a.json', 'b.json']).diff).toEqual(['a.json', 'b.json'])
  })

  it('refuses what it cannot act on', () => {
    expect(() => parseArgs(['--out', 'x.json'])).toThrow(/at least one/)
    expect(() => parseArgs(['--pc'])).toThrow(/needs a value/)
    expect(() => parseArgs(['--everything'])).toThrow(/unknown argument/)
  })
})

describe('scriptOf', () => {
  const dirs = []
  const capture = (row) => {
    const dir = mkdtempSync(join(tmpdir(), 'snapshot-'))
    dirs.push(dir)
    if (row !== undefined) writeFileSync(join(dir, 'drive.json'), typeof row === 'string' ? row : JSON.stringify(row))
    return dir
  }
  afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

  it('reads the script a scripted drive was sent, from its row', () => {
    expect(scriptOf(capture({ script: { name: 'pause', steps: 'work~1~20030~3000' } }))).toBe('work~1~20030~3000')
  })

  it('reads it from the link, on a row written before rows named it', () => {
    expect(scriptOf(capture({ url: 'http://127.0.0.1:9/qa/run?workout=x&script=work~1~20030~3000%2Cexit~300' }))).toBe('work~1~20030~3000,exit~300')
    expect(scriptOf(capture({ url: 'punchcraft://qa/run?workout=x&script=exit~300' }))).toBe('exit~300')
  })

  it('is null for a plain drive, a capture with no row, and a row it cannot read', () => {
    expect(scriptOf(capture({ url: 'http://127.0.0.1:9/qa/run?workout=x' }))).toBeNull()
    expect(scriptOf(capture())).toBeNull()
    expect(scriptOf(capture('not json'))).toBeNull()
  })
})
