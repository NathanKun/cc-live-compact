import { describe, expect, test } from 'claude-code/testing'
import { estimateTokens, pairingProblem, type Row } from './plan'
import { directoryOf } from './archive'
import { applyFolds, filesOf, findGroups, groupsOf, offerFold, planFolds, FoldRefusal, NOTICE_TOKENS, type Grant } from './fold'
import { PolicyController, type Decision } from './policy'
import { LIST_MAX } from './wire'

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
    const complete = groupsOf(rows, { locked: new Set(['img']) }).map((group) => group.complete)
    expect(complete).toEqual([false, false, false, false])
  })

  test("the person's answers and refusals are not for a summary to retell", () => {
    const refused = "The user doesn't want to proceed with this tool use. The tool use was rejected. To tell you how to proceed, the user said:\nuse the other branch"
    const rows = [
      said('user', 'go'),
      ...round('ask', 10, 'AskUserQuestion', {}),
      ...round('plan', 10, 'ExitPlanMode', {}),
      { role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: 'no', tool: 'Bash', input: {} }] },
      { role: 'user' as const, text: '', toolResults: [{ tool_use_id: 'no', text: refused, isError: true }] },
      ...round('work'),
    ]
    expect(groupsOf(rows).map((group) => group.complete)).toEqual([true, false, false, false, true])
  })

  test('nor is what the person wrote while allowing a call', () => {
    const rows = [said('user', 'go'), ...round('a'), ...round('b')]
    const answer = rows[2]
    if (answer) answer.text = 'yes, but only on staging'
    expect(groupsOf(rows).map((group) => group.complete)).toEqual([true, false, true])
  })

  test('words the person sent in the middle of a turn part a stretch, news of a task does not', () => {
    const rider = (body: string): Row => said('user', `<system-reminder>\n${body}\n</system-reminder>`)
    const rows = [
      said('user', 'go'),
      ...round('a'),
      rider('The user sent a new message while you were working:\nuse tabs'),
      ...round('b'),
      rider('[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>done</task-notification>'),
      ...round('c'),
      rider('Something else the host says.'),
    ]
    expect(groupsOf(rows).map((group) => group.kind).join(' ')).toBe('user work notice work work work notice')
  })

  test('a command the host answered by itself parts no stage', () => {
    const command = said('user', '<command-name>/plugin-thing</command-name>\n<command-args>x</command-args>')
    const kinds = (rows: Row[]) => groupsOf(rows).map(({ kind }) => kind).join(' ')
    expect(kinds([said('user', 'go'), ...round('a'), command, said('user', '<local-command-stdout>set</local-command-stdout>'), ...round('b')])).toBe('user work notice notice work')
    expect(kinds([said('user', 'go'), ...round('a'), command, ...round('b')])).toBe('user work user work')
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
    expect(urgent(history()).grant.notice).toContain('At most ~6K tokens are left')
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

  test('finds what was listed by what it is, wherever it stands by now', () => {
    // Past the engine's 4,096 newest rows every new one moves the others up.
    const moved = [said('user', 'something new at the front'), said('assistant', 'yes'), ...rows]
    const change = [{ start_id: 'r0001', end_id: 'r0005', text: 'Did the first task.' }]
    const [fold] = planFolds({ rows: moved, groups: groupsOf(moved), grant, folder: FOLDER, changes: change })
    expect(fold?.pending.keys).toEqual(plan(change)[0]?.pending.keys)
    expect(findGroups(moved, groupsOf(moved), ['run a1'], grant).map(({ id }) => id)).toEqual(['r0001'])
  })

  describe('in a list so long that its oldest rows are missing', () => {
    // The notice was written when all rows were there; since then the first two calls dropped off.
    const long = (count: number): Row[] => [...rows, ...Array.from({ length: count }, (_, i) => said(i % 2 ? 'user' : 'assistant', `line ${i}`))]
    const partial = long(LIST_MAX).slice(3)
    const change = [{ start_id: 'r0001', end_id: 'r0005', text: 'Did the first task.' }]
    const submit = (from: Row[], changes: unknown) => planFolds({ rows: from, groups: groupsOf(from), grant, folder: FOLDER, changes })

    test('a range is folded from the first row that is left of it', () => {
      expect(submit(long(LIST_MAX), change)[0]?.pending.keys.length).toBe(3)
      expect(submit(partial, change)[0]?.pending.keys).toEqual(submit(long(LIST_MAX), change)[0]?.pending.keys.slice(1))
    })

    test('a range that is gone does not hold up the others', () => {
      const later = long(LIST_MAX).slice(6)
      const both = [...change, { start_id: 'r0007', end_id: 'r0009', text: 'Did the second task.' }]
      expect(submit(later, both).length).toBe(1)
      expect(refusal(() => submit(later, change))).toContain('not a range')
    })

    test('in a short list a missing start is still refused', () => {
      expect(refusal(() => submit(rows.slice(3), change))).toContain('not a range')
    })

    test('the same words are told apart by the call before them', () => {
      const turn = (id: string): Row[] => [said('user', `do ${id}`), ...round(id), said('assistant', 'Done.')]
      const all = [...turn('a'), ...turn('b'), ...turn('c')]
      const keys = (from: Row[]) => groupsOf(from).filter(({ title }) => title === 'Done.').map(({ key }) => key)
      expect(new Set(keys(all)).size).toBe(3)
      expect(keys(all.slice(4))).toEqual(keys(all).slice(1))
    })
  })

  test('is refused when it says next to nothing about a long stage', () => {
    const long = history()
    const first = long[2]?.toolResults?.[0]
    if (first) first.text = 'x'.repeat(160_000)
    const offer = urgent(long).grant
    const fold = (text: string) => planFolds({ rows: long, groups: groupsOf(long), grant: offer, folder: FOLDER, changes: [{ start_id: 'r0001', end_id: 'r0005', text }] })
    expect(refusal(() => fold('done'))).toContain('would lose what was found out')
    expect(fold('The first task is done: both runs were green after the parser fix. '.repeat(3)).length).toBe(1)
  })

  test('the list a summary left behind is no part of any stage', () => {
    const rows = [...history(), said('user', `live-compact-archive\nIn /a:\n- x → c1`), ...round('after'), said('user', 'next')]
    const group = groupsOf(rows).find(({ first }) => rows[first]?.text.startsWith('live-compact-archive'))
    expect(group?.complete).toBe(false)
    expect(group?.kind).toBe('summary')
  })

  test('a match is quoted without halving a character', () => {
    const emoji = history()
    const first = emoji[2]?.toolResults?.[0]
    if (first) first.text = `${'😀'.repeat(60)}needle${'😀'.repeat(60)}`
    for (const pad of ['', 'x']) {
      if (first) first.text = pad + first.text
      const [match] = findGroups(emoji, groupsOf(emoji), ['needle'], urgent(emoji).grant)
      expect(match?.cue).toContain('needle')
      expect(/\p{Cs}/u.test(match?.cue ?? '')).toBe(false)
    }
  })

  test('takes in news that a cut has meanwhile given a row of its own, but nothing else that was not listed', () => {
    const rider = (body: string): Row => said('user', `<system-reminder>\n${body}\n</system-reminder>`)
    const listed = history()
    const offer = urgent(listed).grant
    const changes = [{ start_id: 'r0001', end_id: 'r0005', text: 'The first task is done: both runs were green.' }]
    const fold = (row: Row) => {
      const rows = [...listed.slice(0, 3), row, ...listed.slice(3)]
      return planFolds({ rows, groups: groupsOf(rows), grant: offer, folder: FOLDER, changes })
    }
    const [plan] = fold(rider('[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>done</task-notification>'))
    expect(plan?.record.text).toContain('task-notification')
    expect(refusal(() => fold(rider('The user sent a new message while you were working:\nuse tabs')))).toContain('does not list')
    expect(refusal(() => fold(rider('A rule of the folder.')))).toContain('does not list')
  })

  test('is refused once what was listed is gone', () => {
    const others = [said('user', 'another conversation'), ...round('x1'), ...round('x2'), said('user', 'next')]
    expect(refusal(() => planFolds({ rows: others, groups: groupsOf(others), grant, folder: FOLDER, changes: [{ start_id: 'r0001', text: 'x' }] }))).toContain('not a range')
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

describe('a history the host lists twice', () => {
  const rows = history()
  const folds = () => {
    const { grant } = urgent(rows)
    const changes = [{ start_id: 'r0001', end_id: 'r0005', text: 'first task: both runs green' }]
    return planFolds({ rows, groups: groupsOf(rows), grant, changes, folder: FOLDER }).map(({ pending }) => pending)
  }

  test('loses the second copy of a folded stretch as well', () => {
    const { rows: after, applied } = applyFolds([...rows, ...rows.slice(1, 5)], folds())
    expect(applied.length).toBe(1)
    expect(JSON.stringify(after)).not.toContain('"a1"')
    expect(JSON.stringify(after)).not.toContain('"a2"')
    expect(pairingProblem(after)).toBeNull()
  })

  test('keeps the stretch when a row outside holds half of one of its calls', () => {
    const both: Row = { role: 'user', text: '', toolResults: [{ tool_use_id: 'a1', text: 'x' }, { tool_use_id: 'c1', text: 'y' }] }
    const { rows: after, applied } = applyFolds([...rows, both], folds())
    expect(applied).toEqual([])
    expect(after.length).toBe(rows.length + 1)
  })
})

describe('the archive of a fold', () => {
  test('holds what was said and sent, not what the host keeps beside it', () => {
    const rows = history()
    const file = 'the whole file '.repeat(1_000)
    Object.assign(rows[2]?.toolResults?.[0] ?? {}, { result: { originalFile: file } })
    Object.assign(rows[1]?.toolUses?.[0] ?? {}, { text: file, result: { originalFile: file } })
    const { grant } = urgent(rows)
    const changes = [{ start_id: 'r0001', end_id: 'r0005', text: 'first task: both runs green' }]
    const riders = new Map([['a1', [{ kind: 'notice' as const, text: 'news of a task' }]]])
    const [plan] = planFolds({ rows, groups: groupsOf(rows), grant, changes, folder: FOLDER, riders })
    const kept = JSON.stringify(plan?.record)
    expect(kept).not.toContain('the whole file')
    expect(kept).not.toContain('"handle"')
    expect(plan?.record.text).toContain('news of a task')
    expect(plan?.record.text).toContain('run a1')
  })

  test('is measured in bytes, as the disk is', () => {
    const rows = history()
    // Three bytes a character: 2.4 million of them, 1.6 million tokens.
    const first = rows[2]?.toolResults?.[0]
    if (first) first.text = '漢'.repeat(800_000)
    const { grant } = urgent(rows)
    const changes = [{ start_id: 'r0001', end_id: 'r0005', text: 'first task: both runs green. '.repeat(10) }]
    expect(refusal(() => planFolds({ rows, groups: groupsOf(rows), grant, changes, folder: FOLDER }))).toContain('too large')
  })
})

test('the files a call names are noticed, and the archive is not one of them', () => {
  expect([...filesOf({ file_path: 'src\\a.ts' })]).toEqual(['src/a.ts'])
  expect([...filesOf({ command: 'node test/run.mjs --config jest.config.js' })]).toEqual(['test/run.mjs', 'jest.config.js'])
  expect(filesOf({ file_path: '/home/u/.claude/live-compact/shadow/s/x.json' }).size).toBe(0)
  expect(filesOf({ content: 'see a.ts' }).size).toBe(0)
})
