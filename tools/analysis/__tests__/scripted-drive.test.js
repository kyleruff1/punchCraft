/**
 * What a scripted drive must show — each rule passing on a drive that did
 * it right, and failing on the same drive with the one thing wrong.
 *
 * The clock in these fixtures: the log's clock starts at 10:00:00.000, and
 * the app's is 100,000 ms ahead of it. The countdown opens 1 s in and round 1
 * 10 s in. The script pauses the round 10.4 s into its work for 5 s, so the
 * round's 60 s end 75 s into the log.
 */
import {
  CLICK_OFF_RINGS_MS,
  LEAVE_INSIDE_BELL_MS,
  PAUSE_DRIFT_HARD_MS,
  SAME_PASS_MS,
  logEvents,
  scriptedDriveReport,
  scriptedDriveText,
  scriptedDriveVerdict,
} from '../scripted-drive.mjs'

const NL = String.fromCharCode(10)
const APP = 100_000
const SCRIPT = 'work~1~10400~5000'

const clock = (ms) => {
  const s = Math.floor(ms / 1000)
  const two = (n) => String(n).padStart(2, '0')
  return `10:${two(Math.floor(s / 60))}:${two(s % 60)}.${String(ms % 1000).padStart(3, '0')}`
}
const show = (v) => (typeof v === 'string' ? `'${v}'` : String(v))
/** One record, as the app writes it to logcat: a head line, a line a field, a closing brace. */
const rec = (ms, code, message, fields) => {
  const line = (body) => `11-28 ${clock(ms)} I/ReactNativeJS( 8286): ${body}`
  const [first, ...rest] = Object.entries(fields)
  return [
    line(`'[INFO] ${code}', '${message}', { ${first[0]}: ${show(first[1])},`),
    ...rest.map(([k, v]) => line(`  ${k}: ${show(v)},`)),
    line('}'),
  ].join(NL)
}
const boundary = (ms, transition, roundIndex, workElapsedMs, over = {}) =>
  rec(ms, 'workout.round.boundary', 'session phase boundary', { transition, roundIndex, workElapsedMs, monotonicTimeMs: APP + ms, ...over })
const step = (ms, action, stepText, phase, roundIndex = 0) =>
  rec(ms, 'workout.qa.script', 'script step', { action, step: stepText, phase, roundIndex, monotonicTimeMs: APP + ms })
const transport = (ms, generation) => rec(ms, 'workout.transport', 'transport started', { generation, baseBpm: 120 })
const loop = (ms, over = {}) => rec(ms, 'workout.metronome', 'loop started', { division: 2, durationMs: 1000, ...over })
/** A ring token `work` ms into round 1, `held` ms of pause before it. */
const token = (work, held = 0, roundIndex = 0) =>
  rec(10_000 + work + held + 20, 'workout.cue.tokenDue', 'token due', {
    roundIndex,
    cueId: 'a',
    ordinal: work / 2000,
    tokenIndex: work / 2000,
    scheduledMs: work,
    workElapsedMs: work + 20,
    monotonicTimeMs: APP + 10_000 + work + held + 20,
  })
const observed = (ms, kind, label, dispatchMs, onsetMs, endMs) =>
  rec(ms, 'workout.voice.observed', 'coach play observed', { playId: `p-${ms}`, kind, label, dispatchMs: APP + dispatchMs, onsetMs: APP + onsetMs, endMs: APP + endMs })

/**
 * The drive. Every option changes one thing.
 *
 * @param {object} [o]
 * @param {string | null} [o.echo] the script the run record says it will run
 * @param {string[]} [o.actions] what the pause step logged
 * @param {number} [o.lost] ms the round's clock fell behind across the pause
 * @param {number | null} [o.loopFrom] where in the loop the click was started again; null for a build that does not say
 * @param {boolean} [o.aloud] the click is audible: a loop is built
 * @param {string[]} [o.extra] records to add, anywhere
 */
const drive = ({ echo = SCRIPT, actions = ['pause', 'resume'], lost = 0, loopFrom = 400, aloud = true, extra = [] } = {}) =>
  [
    rec(0, 'workout.qa.run', 'QA run staged from deep link', { workout: 'quick-one-two', ...(echo === null ? {} : { script: echo }), click: aloud, qaEnabled: true }),
    rec(10, 'workout.qa.script', 'script armed', { action: 'armed', script: SCRIPT, steps: 1, monotonicTimeMs: APP + 10 }),
    boundary(1_000, 'countdown-entered', -1, 0),
    boundary(10_000, 'work-entered', 0, 0),
    transport(10_000, 1),
    ...(aloud ? [loop(10_000)] : []),
    ...[2000, 4000, 6000, 8000, 10000].map((w) => token(w)),
    ...(actions.includes('pause') ? [step(20_400, 'pause', SCRIPT, 'work')] : actions.map((a) => step(20_400, a, SCRIPT, 'work'))),
    ...(actions.includes('pause')
      ? [
          boundary(20_400, 'paused', 0, 10_400, { heldPhase: 'work', reason: 'script' }),
          step(25_400, 'resume', SCRIPT, 'paused'),
          boundary(25_400, 'resumed', 0, 10_400),
          transport(25_400, 2),
          ...(aloud ? [loop(25_400, loopFrom === null ? {} : { fromMs: loopFrom })] : []),
        ]
      : []),
    ...[12000, 14000, 16000, 18000].map((w) => token(w, (actions.includes('pause') ? 5_000 : 0) + lost)),
    boundary(75_000, 'rest-entered', 0, 60_000),
    ...extra,
    '',
  ].join(NL)

/**
 * The same records as a log holds them: by time, then as written. The fixtures
 * are written in the order that reads well.
 */
const sorted = (text) => {
  const records = []
  for (const line of text.split(NL)) {
    if (line.includes("'[INFO]")) records.push([line])
    else if (line !== '') records.at(-1).push(line)
  }
  const at = (r) => r[0].slice(6, 18)
  return (
    records
      .map((r, i) => ({ r, i }))
      .sort((a, b) => (at(a.r) < at(b.r) ? -1 : at(a.r) > at(b.r) ? 1 : a.i - b.i))
      .map(({ r }) => r.join(NL))
      .join(NL) + NL
  )
}
const judge = (options, expected) => {
  const report = scriptedDriveReport(sorted(drive(options)), { script: SCRIPT })
  return { report, ...scriptedDriveVerdict(report, expected) }
}

describe('a scripted drive that did everything right', () => {
  const { report, hard, soft } = judge()

  it('has nothing against it', () => {
    expect(hard).toEqual([])
    expect(soft).toEqual([])
  })

  it('says what it saw, in a line', () => {
    expect(scriptedDriveText(report)).toBe('1 of 1 steps · 1 pause(s), drift ≤ 0 ms · click started 2×, 0 outside a round · loop ≤ 0 ms off')
  })

  it('reads every record with its code and its words', () => {
    const events = logEvents(sorted(drive()))
    expect(events.find((e) => e.tag === 'workout.transport')).toMatchObject({ message: 'transport started' })
    expect(events.filter((e) => e.tag === 'workout.round.boundary')).toHaveLength(5)
  })
})

describe('the script ran', () => {
  it('fails a build that never read the script: it echoes none', () => {
    const { hard } = judge({ echo: null })
    expect(hard[0]).toMatch(/the build did not take the script: the link carried "work~1~10400~5000" and the app says it will run none — a build from before scripts ignores the parameter/)
  })

  it('fails a build that ran a different one', () => {
    expect(judge({ echo: 'work~1~999~1' }).hard[0]).toMatch(/the app says it will run "work~1~999~1"/)
  })

  it('fails a step that left no record of being done, and says what it did log', () => {
    const { hard, report } = judge({ actions: ['missed'] })
    expect(report.script.steps).toEqual([{ step: SCRIPT, actions: ['missed'], ran: false }])
    expect(hard).toContain("1 of the script's 1 step(s) left no record of being done — first: work~1~10400~5000 (missed)")
  })
})

describe('a pause is its length', () => {
  it('measures what the pause took out of the round against how long it lasted', () => {
    expect(judge().report.pauses).toEqual([{ roundIndex: 0, heldPhase: 'work', reason: 'script', lastedMs: 5_000, driftMs: 0 }])
  })

  it('fails a pause that lost the round time', () => {
    // After the pause every ring is 40 ms further from the round's clock: the
    // part-tick before the tap was dropped.
    const { hard, report } = judge({ lost: 40 })
    expect(report.pauses[0].driftMs).toBe(40)
    expect(hard).toContain('1 pause(s) did not take out of the round what they lasted — worst: a pause of round 1 lasted 5000 ms and lost the round 40 ms more')
  })

  it('fails a pause that was counted as work', () => {
    expect(judge({ lost: -3_000 }).hard[0]).toMatch(/lasted 5000 ms and was counted as 3000 ms of work/)
  })

  it('allows what the clocks themselves disagree by', () => {
    expect(judge({ lost: PAUSE_DRIFT_HARD_MS }).hard).toEqual([])
    expect(judge({ lost: PAUSE_DRIFT_HARD_MS + 1 }).hard).toHaveLength(1)
  })
})

describe('the click is a round’s', () => {
  // A pause in the rest, resumed: the build as it is starts the click there.
  const restPause = (startsClick, aloud = false) => [
    boundary(80_000, 'paused', 0, 60_000, { heldPhase: 'rest', reason: 'script' }),
    boundary(82_000, 'resumed', 0, 60_000),
    ...(startsClick ? [transport(82_001, 3), ...(aloud ? [loop(82_002)] : [])] : []),
  ]

  it('passes a rest that was paused and resumed with no click', () => {
    expect(judge({ extra: restPause(false) }).hard).toEqual([])
  })

  it('fails the click started in a rest as a pause is resumed', () => {
    const { hard, report } = judge({ extra: restPause(true) })
    expect(report.click.outsideWork).toEqual([{ phase: 'rest', roundIndex: 0, asResumed: true, aloud: false }])
    expect(hard).toContain('the click was started 1 time(s) outside a round — first: in the rest after round 1, as a pause was resumed')
  })

  it('does not blame a resume for a later start in the same stretch', () => {
    // A section swap a minute after the resume starts a new loop.
    const { report } = judge({ extra: [loop(45_300, { fromMs: 0 })] })
    expect(report.click.offRings.map((l) => l.asResumed)).toEqual([false])
  })

  it('says so when that click was aloud', () => {
    expect(judge({ extra: restPause(true, true) }).hard[0]).toMatch(/outside a round, aloud — first: in the rest after round 1/)
  })

  it('fails it in the countdown too', () => {
    const { hard } = judge({
      extra: [
        boundary(4_000, 'paused', -1, 0, { heldPhase: 'countdown', reason: 'script' }),
        boundary(5_500, 'resumed', -1, 0),
        transport(5_501, 0),
      ],
    })
    expect(hard).toContain('the click was started 1 time(s) outside a round — first: in the countdown, as a pause was resumed')
  })

  it('reads the phase a pause held from the phase it interrupted, on a build that does not say', () => {
    const { report } = judge({
      extra: [boundary(80_000, 'paused', 0, 60_000), boundary(82_000, 'resumed', 0, 60_000), transport(82_001, 3)],
    })
    expect(report.click.outsideWork).toMatchObject([{ phase: 'rest' }])
  })
})

describe('…and in its place', () => {
  it('passes a loop started again where the round is in it', () => {
    // 10.4 s into the round, a loop of 1 s is 400 ms in.
    expect(judge({ loopFrom: 400 }).report.click).toMatchObject({ loops: 2, offRings: [], worstOffMs: 0 })
  })

  it('fails a loop started again from its top', () => {
    const { hard, report } = judge({ loopFrom: null })
    expect(report.click.offRings).toEqual([{ roundIndex: 0, workMs: 10_400, loopMs: 1000, fromMs: 0, offMs: 400, asResumed: true }])
    expect(hard).toContain(
      'the click was started 1 time(s) out of its place in the round — worst: 400 ms off, 10.4 s into round 1, as a pause was resumed (a loop of 1000 ms started at 0 ms)',
    )
  })

  it('holds the click to what a ring is held to', () => {
    expect(judge({ loopFrom: 400 - CLICK_OFF_RINGS_MS }).hard).toEqual([])
    expect(judge({ loopFrom: 400 - CLICK_OFF_RINGS_MS - 1 }).hard).toHaveLength(1)
  })

  it('measures the nearer way round the loop', () => {
    // Started 950 ms in where the round is 400 ms in: 450 ms off, not 550.
    expect(judge({ loopFrom: 950 }).report.click.worstOffMs).toBe(450)
  })

  it('has nothing to say of a muted click: no loop is built', () => {
    const { hard, report } = judge({ aloud: false })
    expect(report.click).toMatchObject({ starts: 2, loops: 0, worstOffMs: null })
    expect(hard).toEqual([])
  })
})

describe('nothing starts paused', () => {
  it('passes what the resume itself starts, logged a fraction of a millisecond before the resume', () => {
    // The pause ends at 25,400; the observer rounds the click's start down to 25,400.
    expect(judge({ extra: [observed(26_000, 'metronome', 'loop-d2', 25_399.6, 25_400, 26_400)] }).hard).toEqual([])
  })

  it('fails a clip sent while the workout was paused', () => {
    const { hard } = judge({ extra: [observed(24_000, 'click-script', 'call/1-2', 22_000, 22_050, 22_900)] })
    expect(hard).toContain('1 clip(s) were sent while the workout was paused — first: click-script call/1-2, 1600 ms into a pause')
  })

  it('fails a clip sent before a pause that began to sound in it and sounded on', () => {
    const { hard } = judge({ extra: [observed(24_000, 'click-script', 'call/1-2', 20_380, 20_450, 21_400)] })
    expect(hard).toContain(
      '1 clip(s) began to sound while the workout was paused — first: click-script call/1-2, 50 ms into a pause, sounding for 950 ms of it',
    )
  })

  it('passes a clip the pause caught as it started: it is stopped at once', () => {
    expect(judge({ extra: [observed(24_000, 'click-script', 'call/1-2', 20_380, 20_410, 20_410 + SAME_PASS_MS)] }).hard).toEqual([])
  })

  it('passes a bell rung before a pause that rings on through it', () => {
    expect(judge({ extra: [observed(24_000, 'clip', 'bell', 20_160, 20_425, 21_340)] }).hard).toEqual([])
  })

  it('passes the bell of a round the pause ended: rung in the pass that paused', () => {
    // A pause in the round's last tick counts the time up to the tap, which
    // ends the round — and then holds the rest.
    const { hard } = judge({
      extra: [
        boundary(75_000, 'paused', 0, 60_000, { heldPhase: 'rest', reason: 'script' }),
        observed(76_300, 'clip', 'bell', 75_000, 75_260, 76_200),
        boundary(76_500, 'resumed', 0, 60_000),
      ],
    })
    expect(hard).toEqual([])
  })

  it('fails a bell sent inside a pause', () => {
    const { hard } = judge({ extra: [observed(24_000, 'clip', 'bell', 21_000, 21_260, 22_200)] })
    expect(hard[0]).toMatch(/1 clip\(s\) were sent while the workout was paused — first: clip bell, 600 ms into a pause/)
  })

  it('fails a call sent, or a ring falling due, inside a pause', () => {
    const { hard, report } = judge({
      extra: [
        rec(23_000, 'workout.clickScript.dispatch', 'dispatch', { kind: 'call', slot: 'call/1-2', monotonicTimeMs: APP + 23_000 }),
        rec(23_500, 'workout.cue.tokenDue', 'token due', { roundIndex: 0, cueId: 'z', ordinal: 0, tokenIndex: 0, scheduledMs: 10_500, workElapsedMs: 10_400, monotonicTimeMs: APP + 23_500 }),
      ],
    })
    expect(report.paused).toMatchObject({ dispatched: 1, rings: 1 })
    expect(hard).toContain('1 call(s) or lead-in(s) were sent and 1 ring(s) fell due while the workout was paused')
  })
})

describe('a line is said once', () => {
  const restLine = (resumedAt) => [
    rec(76_000, 'workout.recovery', 'recovery loaded', { scriptId: 'rr-1', plannedMs: 14_000, tracks: 1 }),
    rec(77_000, 'workout.recovery', 'recovery playing', { scriptId: 'rr-1', playId: 'recovery-1' }),
    boundary(resumedAt - 2_000, 'paused', 0, 60_000, { heldPhase: 'rest', reason: 'script' }),
    rec(resumedAt - 1_999, 'workout.recovery', 'recovery paused in place', { scriptId: 'rr-1' }),
    boundary(resumedAt, 'resumed', 0, 60_000),
    rec(resumedAt + 1, 'workout.recovery', 'recovery resumed in place', { scriptId: 'rr-1' }),
  ]

  it('passes a rest line paused part-way and taken up again', () => {
    // Started at 77 s, 14 s long; held from 82 s to 84 s with nine left to say.
    const { soft, report } = judge({ extra: restLine(84_000) })
    expect(report.retaken).toEqual([])
    expect(soft).toEqual([])
  })

  it('warns of one taken up again long after it had finished', () => {
    // The same line, "resumed" at 130 s: it finished at 91 s.
    const { soft, hard, report } = judge({ extra: restLine(130_000) })
    expect(report.retaken).toEqual([{ name: 'rest line', roundIndex: 0, afterEndMs: 37_001 }])
    expect(soft).toEqual(['the rest line of the rest after round 1 was taken up again 37 s after it had finished — where that plays, it is said twice'])
    // The log says what the app did; whether anybody heard it is the PC's to say.
    expect(hard).toEqual([])
  })
})

describe('away is held', () => {
  const SOUNDING = { pool: 0, oneShots: 0, clickScripts: 0, metronome: false, walkout: false, countdown: false, restLine: false }
  /**
   * The app sent away 30 s into the log for 20 s. `held`: the workout paused
   * as it left, and stayed so; `sounding`: what the probe found on return.
   */
  const absence = ({ held = true, sounding = SOUNDING, probe = true, phaseOnReturn = held ? 'paused' : 'work', fired = false } = {}) => [
    rec(30_000, 'workout.qa.appState', 'app state changed', { state: 'background', phase: 'work', monotonicTimeMs: APP + 30_000 }),
    ...(held ? [boundary(30_002, 'paused', 0, 15_000, { heldPhase: 'work', reason: 'away' })] : []),
    ...(fired ? [rec(40_000, 'workout.clickScript.dispatch', 'dispatch', { kind: 'call', slot: 'call/1-2', monotonicTimeMs: APP + 40_000 })] : []),
    rec(50_000, 'workout.qa.appState', 'app state changed', { state: 'active', phase: phaseOnReturn, monotonicTimeMs: APP + 50_000 }),
    ...(probe ? [rec(50_500, 'workout.qa.afterReturn', 'what is sounding after a return', { phase: phaseOnReturn, ...sounding, afterMs: 500, monotonicTimeMs: APP + 50_500 })] : []),
    step(52_000, held ? 'resume' : 'nothing-to-resume', 'return~2000', phaseOnReturn),
    ...(held ? [boundary(52_001, 'resumed', 0, 15_000)] : []),
  ]
  // These drives hold no scripted pause: the absence is the only one.
  const away = (options, expected = { absences: 1 }) => {
    const text = sorted(drive({ actions: [], extra: absence(options) }))
    const report = scriptedDriveReport(text, { script: 'return~2000' })
    return { report, ...scriptedDriveVerdict({ ...report, script: { ...report.script, echoed: 'return~2000' } }, expected) }
  }

  it('passes a workout held while the app was away, paused and silent on return', () => {
    const { hard, report } = away()
    expect(report.away).toEqual([
      {
        phaseAtLeaving: 'work',
        goneMs: 20_000,
        countedMs: 2,
        heldBy: 'away',
        firedWhileGone: { calls: 0, rings: 0 },
        phaseOnReturn: 'paused',
        soundingOnReturn: [],
        answered: 'resume',
      },
    ])
    expect(hard).toEqual([])
  })

  it('fails a workout that ran on: time away was counted', () => {
    const { hard } = away({ held: false })
    expect(hard).toContain('absence 1 (20 s, left in work): the workout ran on for 20 s of it — time away was counted')
    expect(hard).toContain('absence 1 (20 s, left in work): back, the workout was in work, not paused')
  })

  it('fails what was sent before the app said it was back', () => {
    expect(away({ held: false, fired: true }).hard).toContain('absence 1 (20 s, left in work): 1 call(s) were sent and 0 ring(s) fell due before the app said it was back')
  })

  it('fails anything sounding over a paused workout on return', () => {
    // What Android does to a player that was sounding when the app left.
    const { hard } = away({ sounding: { ...SOUNDING, metronome: true, countdown: true, pool: 2 } })
    expect(hard).toEqual(['absence 1 (20 s, left in work): back, with the workout paused, these were sounding: pool, metronome, countdown'])
  })

  it('fails a build that does not say what it was doing on return', () => {
    expect(away({ probe: false }).hard).toContain('absence 1 (20 s, left in work): the app did not say what it was doing after its return')
  })

  it('fails a drive whose driver never sent the app away', () => {
    const report = scriptedDriveReport(sorted(drive({ actions: [] })), { script: 'return~2000' })
    expect(scriptedDriveVerdict(report, { absences: 2 }).hard).toContain('the driver was to send the app away 2 time(s), and the app saw 0')
  })
})

describe('the last bell rings out', () => {
  const bell = (message, fields) => rec(fields.at, 'workout.voice.bell', message, { sinceRungMs: fields.sinceRungMs, ...(fields.ringsForMs ? { ringsForMs: fields.ringsForMs } : {}) })
  /** The workout ends 90 s in; the script leaves `after` ms later. */
  const leave = ({ after = 300, spared = true, freedAfter = 1_190 } = {}) => [
    boundary(90_000, 'completed', 0, 60_000),
    step(90_000 + after, 'exit', 'exit~300', 'completed'),
    ...(spared ? [bell('a ringing bell was spared at release', { at: 90_000 + after + 5, sinceRungMs: after + 5, ringsForMs: 1_180 })] : []),
    ...(spared && freedAfter !== null ? [bell('bell freed after its ring', { at: 90_000 + freedAfter, sinceRungMs: freedAfter })] : []),
  ]
  const left = (options) => {
    const report = scriptedDriveReport(sorted(drive({ actions: [], extra: leave(options) })), { script: 'exit~300' })
    return { report, ...scriptedDriveVerdict({ ...report, script: { ...report.script, echoed: 'exit~300' } }) }
  }

  it('passes a bell spared when the screen was left, and freed after its ring', () => {
    const { hard, report } = left()
    expect(report.closingBell).toEqual({
      needsMs: null,
      leftAfterMs: 300,
      spared: { sinceRungMs: 305, ringsForMs: 1_180 },
      freedAfterMs: 1_190,
      // A build from before the playhead was logged.
      freedAtPositionMs: null,
      clipLengthMs: null,
    })
    expect(hard).toEqual([])
  })

  it('fails a leave inside the bell that the app does not say it spared the bell from', () => {
    expect(left({ spared: false }).hard).toEqual(['the screen was left 300 ms into the last bell, and the app does not say it spared the bell'])
  })

  it('fails a bell freed before its ring was out', () => {
    expect(left({ freedAfter: 700 }).hard).toEqual(['the last bell was freed 700 ms after it was rung, before its 1180 ms were out'])
  })

  it('fails a spared bell that was never freed', () => {
    expect(left({ freedAfter: null }).hard).toEqual(['the last bell was spared when the screen was left, and never freed'])
  })

  it('only notes a leave too late to be a test of the bell', () => {
    const { hard, soft } = left({ after: LEAVE_INSIDE_BELL_MS + 200, spared: false })
    expect(hard).toEqual([])
    expect(soft).toEqual(['the screen was left 1200 ms after the last bell — too late to be a test of it'])
  })

  it('fails a bell freed when its length had passed, if it began to sound late', () => {
    // Rung at 90 s; the observer saw it begin to sound 164 ms later, from its top.
    const seen = [
      rec(90_000, 'workout.voice.play', 'clip playing', { asset: 'bell', playId: 'b-1', dispatchMs: APP + 90_000 }),
      rec(91_300, 'workout.voice.observed', 'coach play observed', { playId: 'b-1', kind: 'clip', label: 'bell', dispatchMs: APP + 90_000, onsetMs: APP + 90_164, endMs: APP + 91_183, expectedDurationMs: 1_180, onsetLatencyMs: 164, positionAtOnsetMs: 0, outcome: 'released' }),
    ]
    const report = scriptedDriveReport(sorted(drive({ actions: [], extra: [...leave({ freedAfter: 1_183 }), ...seen] })), { script: 'exit~300' })
    const { hard } = scriptedDriveVerdict({ ...report, script: { ...report.script, echoed: 'exit~300' } })
    expect(report.closingBell.needsMs).toBe(1_344)
    expect(hard).toEqual(['the last bell was freed 1183 ms after it was rung, and it needed 1344: it began to sound late, so its last 161 ms were cut'])
  })

  it('takes the app’s word for where the bell’s playhead was, over any estimate of its onset', () => {
    // The observer says it began to sound 258 ms late; the player says it played to its end.
    const seen = [
      rec(90_000, 'workout.voice.play', 'clip playing', { asset: 'bell', playId: 'b-1', dispatchMs: APP + 90_000 }),
      rec(91_300, 'workout.voice.observed', 'coach play observed', { playId: 'b-1', kind: 'clip', label: 'bell', dispatchMs: APP + 90_000, onsetMs: APP + 90_258, endMs: APP + 90_600, expectedDurationMs: 1_180, onsetLatencyMs: 258, positionAtOnsetMs: 0, outcome: 'released' }),
    ]
    const judgeWith = (positionMs) => {
      const extra = [
        boundary(90_000, 'completed', 0, 60_000),
        step(90_300, 'exit', 'exit~300', 'completed'),
        rec(90_305, 'workout.voice.bell', 'a ringing bell was spared at release', { sinceRungMs: 305, ringsForMs: 875 }),
        rec(91_318, 'workout.voice.bell', 'bell freed after its ring', { sinceRungMs: 1_318, how: 'ended', positionMs, lengthMs: 1_180 }),
        ...seen,
      ]
      const report = scriptedDriveReport(sorted(drive({ actions: [], extra })), { script: 'exit~300' })
      return scriptedDriveVerdict({ ...report, script: { ...report.script, echoed: 'exit~300' } }).hard
    }
    expect(judgeWith(1_189)).toEqual([])
    expect(judgeWith(900)).toEqual(['the last bell was freed with 280 ms of its 1180 still to play (its playhead at 900 ms)'])
  })

  it('has nothing to say on a drive that did not leave', () => {
    expect(judge().report.closingBell).toBeNull()
  })
})
