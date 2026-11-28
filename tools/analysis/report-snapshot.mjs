#!/usr/bin/env node
/**
 * Every judge's whole report, over every stored capture — to be diffed.
 *
 * A change to a judge is meant to change what it says about some captures and
 * nothing about the rest. `rejudge-captures.mjs` checks one judge's verdict
 * word. That is not enough to change how every judge reads time: a report
 * can keep its verdict and move every number in it. This runs each judge
 * over each stored capture, hashes the whole report, and keeps the hashes
 * with a one-line digest. Take one before a change and one after;
 * `--diff` names every capture and judge whose report moved.
 *
 * It was written for teaching the judges to read a pause, where the claim to
 * prove is: a capture with no pause in it reads exactly as before.
 *
 *   node tools/analysis/report-snapshot.mjs --out before.json --pc tools/pc/suite/runs --device tools/analysis/suites
 *   node tools/analysis/report-snapshot.mjs --out after.json  --pc tools/pc/suite/runs --device tools/analysis/suites
 *   node tools/analysis/report-snapshot.mjs --diff before.json after.json
 *
 * Three kinds of root, because what may be judged differs:
 *
 *   --pc <dir>      PC suite runs: the correlator, the rings (from the page's
 *                   records), the sound report, the parity schedule.
 *   --device <dir>  Device suite runs, emulator or tablet: the correlator, the
 *                   rings (from the log), the parity schedule. No timing.
 *   --tablet <dir>  Captures the TABLET wrote: the above, and the tablet's
 *                   timing analyzer and observer summary. Only ever name a
 *                   folder of tablet captures here — the analyzer's own
 *                   refusal of anything else (N-19) lives in its command line,
 *                   which this does not go through.
 *
 * Reads only; the one file it writes is `--out`. Exit: 0 written or nothing
 * moved, 1 something moved, 3 usage.
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

import { summarizeObserved, TRUNCATION_MS } from './observed-summary.mjs'
import { analyze } from './observed-timing.mjs'
import { ringReportFromLogcat, ringVerdict } from './rings.mjs'
import { scriptedDriveReport, scriptedDriveText, scriptedDriveVerdict } from './scripted-drive.mjs'
import { loadTimingConstants } from './timing-constants.mjs'
import { verify } from './verify-first-round.mjs'

// `import.meta.url` is empty when jest transforms this file.
const HERE = import.meta.url ? dirname(fileURLToPath(import.meta.url)) : join('tools', 'analysis')
const MANIFESTS = join(HERE, 'manifests')

/**
 * JSON with every object's keys in order, so two reports that say the same
 * thing hash the same. `undefined` and functions are dropped, as JSON does.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function stableJson(value) {
  /** @type {(v: unknown) => unknown} */
  const ordered = (v) => {
    if (Array.isArray(v)) return v.map(ordered)
    if (v instanceof Set) return [...v].map(ordered)
    if (v instanceof Map) return [...v].map(ordered)
    if (v !== null && typeof v === 'object') {
      /** @type {Record<string, unknown>} */
      const out = {}
      for (const key of Object.keys(v).sort()) out[key] = ordered(/** @type {any} */ (v)[key])
      return out
    }
    return typeof v === 'number' && !Number.isFinite(v) ? String(v) : v
  }
  return JSON.stringify(ordered(value))
}

/** @param {unknown} value */
export const hashOf = (value) => createHash('sha1').update(stableJson(value)).digest('hex').slice(0, 16)

/**
 * The workout and vocabulary a capture folder is of, from its name:
 * `body-work`, `body-work.techniques`, `body-work.retry`,
 * `body-work-1789071396290` (a hand capture). Null vocabulary is numbers.
 *
 * @param {string} dir
 */
export function workoutOf(dir) {
  const name = basename(dir).replace(/\.retry$/, '')
  const techniques = name.endsWith('.techniques')
  return {
    workout: name.replace(/\.techniques$/, '').replace(/-\d{10,}$/, ''),
    manifest: `${name.replace(/\.techniques$/, '').replace(/-\d{10,}$/, '')}${techniques ? '.techniques' : ''}.json`,
  }
}

/** The capture's log: `logcat.txt`, or `log.txt` in an older hand capture. */
const LOG_NAMES = ['logcat.txt', 'log.txt']

/** Every folder under `root` that holds a capture log. @param {string} root */
export function captureDirs(root) {
  /** @type {string[]} */
  const out = []
  /** @param {string} dir */
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true })
    if (entries.some((e) => e.isFile() && LOG_NAMES.includes(e.name))) out.push(dir)
    for (const e of entries) if (e.isDirectory()) walk(join(dir, e.name))
  }
  walk(root)
  return out.sort()
}

/**
 * One judge's report as an entry: its hash, and a line a person can read.
 * A judge that throws is an entry too — a judge that starts throwing on a
 * capture it used to read is exactly the kind of change this exists to show.
 *
 * @param {() => { report: unknown, digest: string }} run
 */
function entry(run) {
  try {
    const { report, digest } = run()
    return { hash: hashOf(report), digest }
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err).slice(0, 120)
    return { hash: hashOf({ threw: message }), digest: `THREW ${message}` }
  }
}

/** @param {any} r the correlator's result */
const verifyDigest = (r) =>
  `${r.health.verdict} · rounds ${r.roundsJudged}/${r.roundsDescribed} · matched ${r.health.matched}/${r.health.total} · calls ${r.health.callsDispatched}/${r.health.callsExpected}` +
  (r.health.ceremoniesJudged === undefined ? '' : ` · ceremonies ${r.health.ceremoniesMatched}/${r.health.ceremoniesJudged}`)

/** @param {any} r a ring report */
const ringsDigest = (r) =>
  `${ringVerdict(r).verdict} · rings ${r.rings} · lit ${r.rows?.lit} · unlit ${r.unlit.length} · late ${r.late.length} · painted ${r.paintedLate?.medianMs}/${r.paintedLate?.maxMs}`

/**
 * The script a capture's drive was sent, from the row its suite wrote beside
 * it; null for a plain drive, or a capture with no row.
 *
 * @param {string} dir
 * @returns {string | null}
 */
export function scriptOf(dir) {
  const rowPath = join(dir, 'drive.json')
  if (!existsSync(rowPath)) return null
  try {
    const row = JSON.parse(readFileSync(rowPath, 'utf8'))
    if (typeof row.script?.steps === 'string' && row.script.steps !== '') return row.script.steps
    return typeof row.url === 'string' ? new URL(row.url).searchParams.get('script') || null : null
  } catch {
    return null
  }
}

/**
 * Every judge that applies to one capture.
 *
 * @param {string} dir the capture's folder
 * @param {'pc' | 'device' | 'tablet'} kind
 * @param {{ pc: null | { ringReport: Function, soundReport: Function, scheduleOf: Function } }} judges the PC suite's, loaded only when a root needs them
 * @returns {Record<string, { hash: string, digest: string }>}
 */
export function judgeCapture(dir, kind, judges) {
  const logPath = LOG_NAMES.map((name) => join(dir, name)).find((p) => existsSync(p))
  const text = readFileSync(/** @type {string} */ (logPath), 'utf8')
  /** @type {Record<string, { hash: string, digest: string }>} */
  const out = {}

  const { manifest } = workoutOf(dir)
  const manifestPath = join(MANIFESTS, manifest)
  out.verify = existsSync(manifestPath)
    ? entry(() => {
        const result = verify(JSON.parse(readFileSync(manifestPath, 'utf8')), text, {})
        return { report: result, digest: verifyDigest(result) }
      })
    : { hash: 'no-manifest', digest: `no manifest named ${manifest}` }

  out.ringsFromLog = entry(() => {
    const report = ringReportFromLogcat(text)
    return { report, digest: ringsDigest(report) }
  })

  if (judges.pc) {
    const { ringReport, soundReport, scheduleOf } = judges.pc
    out.schedule = entry(() => {
      const schedule = scheduleOf(text)
      return {
        report: schedule,
        digest: schedule
          ? `${schedule.rounds.filter((/** @type {any} */ r) => r.whole).length} whole of ${schedule.rounds.length} rounds · ${schedule.rounds.reduce((/** @type {number} */ n, /** @type {any} */ r) => n + r.dispatches.length, 0)} dispatches`
          : 'never reached a round',
      }
    })
    const recordsPath = join(dir, 'records.json')
    if (kind === 'pc' && existsSync(recordsPath)) {
      const records = JSON.parse(readFileSync(recordsPath, 'utf8'))
      out.ringsFromPage = entry(() => {
        const report = ringReport(records)
        return { report, digest: ringsDigest(report) }
      })
      const soundPath = join(dir, 'sound-events.json')
      if (existsSync(soundPath)) {
        const sound = JSON.parse(readFileSync(soundPath, 'utf8'))
        out.sound = entry(() => {
          const limits = { floorMs: loadTimingConstants().breath.MIN_BREATH_MS, truncationMs: TRUNCATION_MS }
          const report = soundReport(records, sound, limits)
          return {
            report,
            digest: `clips ${report.clips.heard}/${report.clips.played} · silent ${report.clips.silent.length} · cut ${report.clips.cutShort.length} · least gap ${report.calls?.breath?.minMs}`,
          }
        })
      }
    }
  }

  // A scripted drive is held to the scripted rules as well. Its row says what
  // the link carried; a plain drive's says nothing, and has no such report.
  const script = scriptOf(dir)
  if (script) {
    out.scripted = entry(() => {
      const report = scriptedDriveReport(text, { script })
      const { hard, soft } = scriptedDriveVerdict(report)
      return { report: { report, hard, soft }, digest: `${scriptedDriveText(report)} · ${hard.length} hard, ${soft.length} soft` }
    })
  }

  if (kind === 'tablet') {
    out.timing = entry(() => {
      const report = analyze(text)
      return { report, digest: `${/** @type {any} */ (report).verdict ?? '?'}` }
    })
    out.observed = entry(() => {
      const report = summarizeObserved(text)
      return { report, digest: `${/** @type {any} */ (report).voiceObserved ?? '?'} observed plays` }
    })
  }
  return out
}

/**
 * Two snapshots: which capture-and-judge entries moved, appeared or went.
 *
 * @param {{ captures: Record<string, Record<string, { hash: string, digest: string }>> }} before
 * @param {{ captures: Record<string, Record<string, { hash: string, digest: string }>> }} after
 */
export function diffSnapshots(before, after) {
  /** @type {{ capture: string, judge: string, was: string | null, now: string | null }[]} */
  const moved = []
  let same = 0
  for (const capture of new Set([...Object.keys(before.captures), ...Object.keys(after.captures)])) {
    const a = before.captures[capture] ?? {}
    const b = after.captures[capture] ?? {}
    for (const judge of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (a[judge]?.hash === b[judge]?.hash) same += 1
      else moved.push({ capture, judge, was: a[judge]?.digest ?? null, now: b[judge]?.digest ?? null })
    }
  }
  return { same, moved: moved.sort((x, y) => (x.capture + x.judge).localeCompare(y.capture + y.judge)) }
}

/** @param {string[]} argv */
export function parseArgs(argv) {
  /** @type {{ out: string | null, diff: string[] | null, roots: { kind: 'pc' | 'device' | 'tablet', dir: string }[] }} */
  const args = { out: null, diff: null, roots: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]
    const value = () => {
      const v = argv[(i += 1)]
      if (v === undefined) throw new Error(`${a} needs a value`)
      return v
    }
    if (a === '--out') args.out = value()
    else if (a === '--diff') args.diff = [value(), value()]
    else if (a === '--pc' || a === '--device' || a === '--tablet') {
      args.roots.push({ kind: /** @type {'pc' | 'device' | 'tablet'} */ (a.slice(2)), dir: value() })
    } else throw new Error(`unknown argument: ${a}`)
  }
  if (args.diff === null && (args.out === null || args.roots.length === 0)) {
    throw new Error('give --out <file> and at least one --pc, --device or --tablet <dir>; or --diff <before> <after>')
  }
  return args
}

async function main() {
  let args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err))
    return 3
  }
  if (args.diff) {
    const [a, b] = args.diff.map((file) => JSON.parse(readFileSync(file, 'utf8')))
    const { same, moved } = diffSnapshots(a, b)
    console.info(`${same} report(s) the same · ${moved.length} moved`)
    for (const m of moved) {
      console.info(`- ${m.capture} · ${m.judge}`)
      console.info(`    was: ${m.was ?? '(not there)'}`)
      console.info(`    now: ${m.now ?? '(not there)'}`)
    }
    return moved.length === 0 ? 0 : 1
  }
  // The PC suite's judges are loaded only when asked for: they sit under
  // tools/pc, and a device-only snapshot should not need them.
  const pc = {
    ringReport: (await import('../pc/suite/rings.mjs')).ringReport,
    soundReport: (await import('../pc/suite/sound.mjs')).soundReport,
    scheduleOf: (await import('../pc/suite/schedule.mjs')).scheduleOf,
  }
  /** @type {Record<string, Record<string, { hash: string, digest: string }>>} */
  const captures = {}
  for (const root of args.roots) {
    const dirs = captureDirs(root.dir)
    console.info(`${root.kind} · ${root.dir} · ${dirs.length} capture(s)`)
    for (const dir of dirs) {
      const key = `${root.kind}:${basename(root.dir)}/${relative(root.dir, dir).split(sep).join('/')}`
      captures[key] = judgeCapture(dir, root.kind, { pc })
    }
  }
  writeFileSync(/** @type {string} */ (args.out), JSON.stringify({ captures }, null, 1) + '\n', 'utf8')
  const reports = Object.values(captures).reduce((n, c) => n + Object.keys(c).length, 0)
  console.info(`${Object.keys(captures).length} capture(s), ${reports} report(s) → ${args.out}`)
  return 0
}

if (process.argv[1]?.endsWith('report-snapshot.mjs')) {
  main().then((code) => process.exit(code))
}
