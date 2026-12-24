import { describe, expect, test } from 'claude-code/testing'
import { estimateTokens, pairingProblem, type Row } from './plan'
import { directoryOf } from './archive'
import { applyFolds, filesOf, findGroups, groupsOf, offerFold, planFolds, FoldRefusal, NOTICE_TOKENS, type Grant } from './fold'
import { PolicyController, type Decision } from './policy'

const FOLDER = '/home/u/.claude/live-compact/shadow/s1'

function round(id: string, tokens = 3_000, tool = 'Bash', input: Record<string, unknown> = { command: `run ${id}` }): Row[] {
  return [
    { role: 'assistant', text: `next: ${id}`, toolUses: [{ tool_use_id: id, tool, input }], handle: `a-${id}` },
    { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: id, text: `${id} ${'x'.repeat(tokens * 4)}` }], handle: `r-${id}` },
  ]
}

const said = (role: Row['role'], text: string): Row => ({ role, text, toolUses: [], handle: `h-${text.slice(0, 8)}` })

/** Two finished tasks, then the one at hand. */
function history(): Row[] {
  return [
    said('user', 'first task'),
    ...round('a1'),
    ...round('a2'),
    said('assistant', 'first task done'),
    said('user', 'second task'),
    ...round('b1'),
    said('assistant', 'second task done'),
    said('user', 'third task'),
    ...round('c1'),
  ]
}

function urgent(rows: Row[], options = {}): { grant: Grant; decision: Decision } {
  const groups = groupsOf(rows, options)
  const policy = new PolicyController({ usableWindow: 20_000, lambda: 1 })
  const decision = policy.decide(groups, 14_000)
  const grant = offerFold(groups, decision, { headroom: 6_000, fidelity: false })
  if (!grant) throw new Error('expected an offer')
  return { grant, decision }
}

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    if (error instanceof FoldRefusal) return error.message
    throw error
  }
  throw new Error('expected a refusal')
}

describe('groups', () => {
  test('a message, its calls and their results stand together', () => {
    const groups = groupsOf(history())
    expect(groups.map((group) => group.id).join(' ')).toBe('u0000 r0001 r0003 r0005 u0006 r0007 r0009 u0010 r0011')
    expect(groups.every((group) => group.complete)).toBe(true)
  })

  test('rows split one block at a time are one group', () => {
    const rows: Row[] = [
      said('user', 'go'),
      { role: 'assistant', text: 'both', toolUses: [] },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'x', tool: 'Bash', input: {} }] },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'y', tool: 'Bash', input: {} }] },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'x', text: '1' }] },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'y', text: '2' }] },
    ]
    const groups = groupsOf(rows)
    expect(groups.length).toBe(2)
    expect(groups[1]?.last).toBe(5)
  })

  test('a stretch the host lists twice is offered once', () => {
    const rows = history()
    // After a compaction the preserved rows come again, behind the first list.
    const { grant } = urgent([...rows.slice(0, 7), ...rows])
    const offered = grant.notice.match(/^- r\d+/gm) ?? []
    expect(offered).toEqual(['- r0001', '- r0014'])
    expect([...grant.keys.values()].some((key) => key.includes('~'))).toBe(false)
  })

  test('a message the host replayed keeps both copies of its result', () => {
    const [call, result] = round('x')
    if (!call || !result) throw new Error('a round is two rows')
    const rows: Row[] = [said('user', 'go'), call, call, result, result, ...round('y'), said('user', 'next')]
    const groups = groupsOf(rows)
    expect(groups.map((group) => `${group.first}-${group.last}`).join(' ')).toBe('0-0 1-4 5-6 7-7')
    expect(groups[1]?.complete).toBe(true)
    // One copy still unanswered leaves the whole group alone.
    expect(groupsOf(rows.toSpliced(4, 1))[1]?.complete).toBe(false)
  })

  test('what cannot be summarized away is marked', () => {
    const rows = [
      said('user', 'This session is being continued from a previous conversation that ran out of context.'),
      ...round('img'),
      ...round('list', 10, 'TodoWrite', { todos: [{ content: 'x', status: 'pending' }] }),
      ...round('open').slice(0, 1),
    ]
    const complete = groupsOf(rows, { images: new Set(['img']) }).map((group) => group.complete)
    expect(complete).toEqual([false, false, false, false])
  })

  test('a finished list may go, unless that brings an unfinished one back', () => {
    const rows = [
      said('user', 'go'),
      ...round('t1', 10, 'TodoWrite', { todos: [{ content: 'x', status: 'pending' }] }),
      ...round('w1'),
      ...round('t2', 10, 'TodoWrite', { todos: [{ content: 'x', status: 'completed' }] }),
      ...round('w2'),
      said('user', 'next'),
    ]
    const groups = groupsOf(rows)
    const keys = new Map(groups.filter((group) => group.kind === 'work').map((group) => [group.id, group.key]))
    const grant: Grant = { workIds: [...keys.keys()], summaryIds: [], keys, notice: '' }
    const plan = (start_id: string, end_id: string) =>
      planFolds({ rows, groups, grant, folder: FOLDER, changes: [{ start_id, end_id, text: 'done' }] })
    expect(refusal(() => plan('r0003', 'r0007'))).toContain('to-do list')
    expect(plan('r0001', 'r0007').length).toBe(1)
  })
})

describe('the notice', () => {
  test('lists each finished stretch as an entry of its own, and never the prompts', () => {
    const { grant } = urgent(history())
    expect(grant.notice).toContain('- r0001..r0005 (')
    expect(grant.notice).toContain('- r0007..r0009 (')
    expect(grant.keys.has('u0006')).toBe(false)
    expect(estimateTokens(grant.notice)).toBeLessThan(NOTICE_TOKENS)
  })

  test('leaves out what was accepted before', () => {
    const rows = history()
    const folded = new Set(groupsOf(rows).slice(1, 4).map((group) => group.key))
    const { grant } = urgent(rows, { folded })
    expect(grant.notice).not.toContain('r0001')
    expect(grant.notice).toContain('r0007')
  })

  test('leaves out a stretch too small to pay for its own checkpoint', () => {
    const rows = [said('user', 'one'), ...round('a', 6_000), said('user', 'two'), ...round('b', 500), said('user', 'three'), ...round('c')]
    const { grant } = urgent(rows)
    expect(grant.workIds).toEqual(['r0001'])
    expect(grant.notice).not.toContain('r0004')
  })

  test('says how close the end is when it is close', () => {
    expect(urgent(history()).grant.notice).toContain('Only ~6K tokens are left')
  })
})

describe('a submission', () => {
  const rows = history()
  const groups = groupsOf(rows)
  const { grant } = urgent(rows)
  const plan = (changes: unknown, extra = {}) => planFolds({ rows, groups, grant, folder: FOLDER, changes, ...extra })

  test('becomes a checkpoint that names its archive', () => {
    const [fold] = plan([{ start_id: 'r0001', end_id: 'r0005', text: 'Did the first task.' }])
    expect(fold?.pending.keys).toEqual(groups.slice(1, 4).map((group) => group.key))
    expect(fold?.pending.text).toContain('Did the first task.')
    expect(fold?.pending.text).toContain(fold?.path ?? 'no path')
    expect(fold?.record.text).toBe(directoryOf(rows.slice(1, 6), fold?.record.target ?? '').transcript)
    expect(fold?.record.rows.length).toBe(5)
    expect(fold?.observation.pool).toBe('done')
    expect(fold?.pending.saved).toBeGreaterThan(5_000)
  })

  test('is read when the changes arrive as text', () => {
    expect(plan(JSON.stringify([{ start_id: 'r0001', end_id: 'r0005', text: 'ok' }])).length).toBe(1)
  })

  test('is refused where it reaches past what was offered', () => {
    expect(refusal(() => plan([]))).toContain('1–8')
    expect(refusal(() => plan([{ start_id: 'r0001', text: ' ' }]))).toContain('non-empty')
    expect(refusal(() => plan([{ start_id: 'r9999', text: 'x' }]))).toContain('not a range')
    expect(refusal(() => plan([{ start_id: 'r0001', end_id: 'r0009', text: 'x' }]))).toContain('u0006')
    expect(refusal(() => plan([{ start_id: 'r0001', text: 'x'.repeat(40_000) }]))).toContain('at most')
    expect(refusal(() => plan([{ start_id: 'r0005', text: 'x' }]))).toContain('too little')
    expect(refusal(() => plan([{ start_id: 'r0001', text: 'x' }], { grant: undefined }))).toContain('no open fold notice')
    expect(refusal(() => plan([{ start_id: 'r0001', text: 'x' }, { start_id: 'r0001', text: 'y' }]))).toContain('already folded')
    expect(refusal(() => plan([{ start_id: 'r0001', text: 'x' }, { start_id: 'r0007', end_id: 'r0009', text: 'y' }]))).toContain(
      'lies between',
    )
  })

  test('is refused once the rows under its ids are others', () => {
    const moved = [said('user', 'something new at the front'), said('assistant', 'yes'), ...rows]
    const now = groupsOf(moved)
    expect(refusal(() => planFolds({ rows: moved, groups: now, grant, folder: FOLDER, changes: [{ start_id: 'r0003', text: 'x' }] }))).toContain(
      'does not list',
    )
  })
})

describe('putting a fold in place', () => {
  const rows = history()
  const { grant } = urgent(rows)
  const folds = planFolds({
    rows,
    groups: groupsOf(rows),
    grant,
    folder: FOLDER,
    changes: [
      { start_id: 'r0001', end_id: 'r0005', text: 'Did the first task.' },
      { start_id: 'r0007', end_id: 'r0009', text: 'Did the second.' },
    ],
  }).map((fold) => fold.pending)

  test('the prompts stay, the stretches become one row each, and calls stay paired', () => {
    const { rows: next, applied } = applyFolds(rows, folds)
    expect(applied.length).toBe(2)
    expect(next.length).toBe(7)
    expect(next[0]?.handle).toBe(rows[0]?.handle)
    expect(next[1]?.handle).toBeUndefined()
    expect(next[1]?.text).toContain('Did the first task.')
    expect(next[2]?.text).toBe('second task')
    expect(pairingProblem(next)).toBeNull()
  })

  test('its groups are found by what they are, not where they were', () => {
    const later = [...rows, ...round('c2'), said('assistant', 'third task done')]
    expect(applyFolds(later, folds).applied.length).toBe(2)
    expect(applyFolds([said('user', 'before it all'), ...rows], folds).applied.length).toBe(2)
  })

  test('a history that lost one of its groups keeps the rest', () => {
    const without = rows.filter((row) => row.handle !== 'a-a2' && row.handle !== 'r-a2')
    const { rows: next, applied } = applyFolds(without, folds)
    expect(applied).toEqual([folds[1]?.id])
    expect(next[1]?.handle).toBe('a-a1')
  })

  test('summaries can be found, and folded again', () => {
    const { rows: next } = applyFolds(rows, folds)
    const summaries = groupsOf(next).filter((group) => group.kind === 'summary')
    expect(summaries.length).toBe(2)
    expect(summaries[0]?.title).toBe('Did the first task.')
    expect(findGroups(next, groupsOf(next), ['the second'], undefined).map((match) => match.id)).toEqual([summaries[1]?.id])
  })
})

test('the files a call names are noticed, and the archive is not one of them', () => {
  expect([...filesOf({ file_path: 'src\\a.ts' })]).toEqual(['src/a.ts'])
  expect([...filesOf({ command: 'node test/run.mjs --config jest.config.js' })]).toEqual(['test/run.mjs', 'jest.config.js'])
  expect(filesOf({ file_path: '/home/u/.claude/live-compact/shadow/s/x.json' }).size).toBe(0)
  expect(filesOf({ content: 'see a.ts' }).size).toBe(0)
})
