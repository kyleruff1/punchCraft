/**
 * E8-01 (engine ADR 0003): punchCraft installs the engine from git, pinned by
 * commit, and reaches it as `@punchcraft/engine`. One domain test through the
 * package: the engine's combo notation reads and writes every combo in
 * punchCraft's corpus exactly as punchCraft's own does.
 */
import { PUNCHCRAFT_SOURCE } from '@punchcraft/engine'
import {
  formatCombo as engineFormatCombo,
  parseCombo as engineParseCombo,
} from '@punchcraft/engine/workout/WorkoutTokens'

import { BUILD_UP_SETS, COMBO_CORPUS } from '../workout/corpus/comboCorpusV1'
import { formatCombo, parseCombo } from '../workout/WorkoutTokens'

const NOTATIONS = [
  ...new Set([
    ...COMBO_CORPUS.map((c) => c.notation),
    ...BUILD_UP_SETS.flatMap((s) => s.stages.map((stage) => stage.notation)),
  ]),
]

describe('the engine package', () => {
  it('is the engine lifted from this repository', () => {
    expect(PUNCHCRAFT_SOURCE.repository).toBe('kyleruff1/punchCraft')
  })

  it('found the corpus to compare', () => {
    expect(NOTATIONS.length).toBeGreaterThan(50)
  })

  it.each(NOTATIONS)('parses and formats %s as punchCraft does', (notation) => {
    const tokens = engineParseCombo(notation)
    expect(tokens).toEqual(parseCombo(notation))
    expect(engineFormatCombo(tokens)).toBe(formatCombo(parseCombo(notation)))
  })
})
