import { describe, expect, test } from 'claude-code/testing'
import { pairingProblem, shadowRecord, FOLD_MARK, MARKER, PREVIEW_MARK, type Row as PlanRow } from './plan'
import { CONTEXT_TOOL_NAME } from './archive'
import { resetState } from './register'
import { arrive, big, conversation, engineUnderTest, start, step, turn, type Row, type StepReport } from './test-engine'

const STATE = '/home/u/.claude/live-compact/state/s1.json'
const SHADOW = '/home/u/.claude/live-compact/shadow'

type Asked = { command: string; args?: string }

const lines = (count: number): string =>
  Array.from({ length: count }, (_, index) => `step ${index + 1} did something ordinary`).join('\n')

function compact($: any, rows: Row[], change: Record<string, unknown> = {}): Promise<any> {
  return $.session.compact({ trigger: 'manual', instructions: MARKER, messages: rows, ...change })
}

async function run($: any, command: string, id: string): Promise<void> {
  await $.tool.call({ tool: 'Bash', tool_use_id: id, command })
}

function contextTool($: any, input: Record<string, unknown>): Promise<{ result?: string; deny?: string; text?: string }> {
  return $.tool.call({ tool: CONTEXT_TOOL_NAME, tool_use_id: 'ctx', ...input })
}

/** What the model reads of an answer, whether it was served or refused. */
const read = (answer: { result?: unknown; deny?: string; text?: string }): string =>
  answer.deny ?? (typeof answer.result === 'string' ? answer.result : (answer.text ?? ''))

describe('a long result on arrival', () => {
  test('is archived, previewed, and read back by page', { options: { ingressOffload: true } }, async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, step: () => ({ prompt: 60_000 }) })
    await start($)
    await step($, 0)
    await run($, 'npm test', 'call-9')

    const shown = await arrive($, { id: 'call-9', tool: 'Bash', text: lines(1_000) })
    expect(shown).toContain(`${PREVIEW_MARK}call-9]`)
    expect(JSON.parse(disk.get(`${SHADOW}/s1/call-9.json`) ?? '{}').text).toBe(lines(1_000))

    const page = read(await contextTool($, { action: 'read', target: 'call-9', offset: 500, limit: 2 }))
    expect(page).toContain('500\tstep 500 did something ordinary')
    expect(page).toContain('continue with offset 502')
  })

  test('arrives whole in a subagent, and on a host with no tool to read it back', { options: { ingressOffload: true } }, async ($, on) => {
    resetState()
    engineUnderTest(on, { step: () => ({ prompt: 60_000 }), noTools: true })
    await start($)
    await step($, 0)
    await run($, 'npm test', 'call-9')
    expect(await arrive($, { id: 'call-9', tool: 'Bash', text: lines(1_000) })).toBe(lines(1_000))
  })

  test('arrives whole when its original could not be kept', { options: { ingressOffload: true } }, async ($, on) => {
    resetState()
    engineUnderTest(on, { step: () => ({ prompt: 60_000 }), dropWrites: true })
    await start($)
    await step($, 0)
    await run($, 'npm test', 'call-9')
    expect(await arrive($, { id: 'call-9', tool: 'Bash', text: lines(1_000) })).toBe(lines(1_000))
  })

  test('arrives whole when its call id already names another original', { options: { ingressOffload: true } }, async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, step: () => ({ prompt: 60_000 }) })
    await start($)
    await step($, 0)
    await run($, 'npm test', 'call-9')
    await arrive($, { id: 'call-9', tool: 'Bash', text: lines(1_000) })
    await run($, 'npm run lint', 'call-9')
    expect(await arrive($, { id: 'call-9', tool: 'Bash', text: lines(1_200) })).toBe(lines(1_200))
    expect(JSON.parse(disk.get(`${SHADOW}/s1/call-9.json`) ?? '{}').text).toBe(lines(1_000))
  })

  test('arrives whole unless previews are asked for', async ($, on) => {
    resetState()
    engineUnderTest(on, { step: () => ({ prompt: 60_000 }) })
    await start($)
    await step($, 0)
    await run($, 'npm test', 'call-9')
    expect(await arrive($, { id: 'call-9', tool: 'Bash', text: lines(1_000) })).toBe(lines(1_000))
  })
})

/** Three finished tasks of six rounds, and a fourth under way. */
function stages(): Row[] {
  const rows: Row[] = []
  for (let task = 0; task < 4; task += 1) {
    rows.push({ role: 'user', text: `task ${task}`, handle: `p${task}`, toolUses: [] })
    for (let round = 0; round < (task < 3 ? 6 : 1); round += 1) {
      const id = `c${task}${round}`
      rows.push({
        role: 'assistant',
        text: `working on ${id}`,
        toolUses: [{ tool_use_id: id, tool: 'Bash', input: { command: `run ${id}` } }],
        handle: `a${id}`,
      })
      rows.push({
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [{ tool_use_id: id, text: `${id} ${big(4_000)}`, isError: false }],
        handle: `r${id}`,
      })
    }
  }
  return rows
}

describe('a stage fold', () => {
  test('is offered near the gate, archived when written, and in place once the turn is out', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    const asked: Asked[] = []
    let session = 's1'
    let rows = stages()
    engineUnderTest(on, {
      disk,
      sessionId: () => session,
      getRows: () => rows,
      apiRows: () => rows,
      // A 200k window with no reported threshold: the gate sits at 140k.
      tokens: 132_000,
      step: () => ({ prompt: 132_000 }),
      onCommandRun: (input) => asked.push(input),
    })
    await start($)
    await step($, 0)

    // The offer travels with the next tool result, and only with that one.
    const result = await $.tool.call({ tool: 'Bash', tool_use_id: 'n1', command: 'ls' } as never)
    const notice = ((result as { context?: string[] }).context ?? []).join('')
    expect(notice).toContain('<live_compact_notice>')
    expect(notice).toContain('Fold now')
    const again = await $.tool.call({ tool: 'Bash', tool_use_id: 'n2', command: 'ls' } as never)
    expect((again as { context?: string[] }).context ?? []).toEqual([])

    const [range = '', first = '', last = ''] = /- (r\d+)\.\.(r\d+)/.exec(notice) ?? []
    expect(range).toBe('- r0001..r0011')
    const changes = [{ start_id: first, end_id: last, text: 'Task 0 is done: six runs, all green.' }]
    const accepted = read(await contextTool($, { action: 'fold', changes }))
    expect(accepted).toContain('Accepted 1 fold')
    const id = /fold:([a-f0-9]{16})/.exec(accepted)?.[1] ?? ''
    expect(disk.has(`${SHADOW}/s1/fold-${id}.json`)).toBe(true)
    expect(JSON.parse(disk.get(STATE) ?? '{}').folds.length).toBe(1)
    // Accepted once is enough.
    expect(read(await contextTool($, { action: 'fold', changes }))).toContain('already folded')

    // The turn ends: the mod asks at once, whatever the cadence says.
    rows = [...rows, { role: 'assistant', text: 'task 3 done', handle: 'end', toolUses: [] }]
    await turn($)
    expect(asked.map(({ command, args }) => ({ command, args }))).toEqual([{ command: 'compact', args: MARKER }])

    const compacted = await compact($, rows)
    const messages = compacted.messages as PlanRow[]
    expect(messages[1]?.text.startsWith(FOLD_MARK)).toBe(true)
    expect(messages[1]?.text).toContain('Task 0 is done')
    expect(messages[2]?.text).toBe('task 1')
    expect(pairingProblem(messages)).toBeNull()
    // The results of tasks 1 and 2 went along as cards. This close to the gate
    // it is the newest three rounds that stay, not the task at hand.
    expect(messages.filter((row) => row.toolResults?.[0]?.text.startsWith('live-compact-checkpoint')).length).toBe(10)
    const state = JSON.parse(disk.get(STATE) ?? '{}')
    expect(state.folds).toBeUndefined()
    expect(state.totals.folds).toBe(1)
    expect(state.totals.cuts).toBe(10)

    // Next turn runs as a fork under a new id: the archive is found by its card.
    rows = messages as Row[]
    session = 's2'
    expect(read(await contextTool($, { action: 'read', target: `fold:${id}`, query: 'c03' }))).toContain('run c03')
    expect(read(await contextTool($, { action: 'read', target: 'c10', limit: 1 }))).toContain('c10 x')
    expect(read(await contextTool($, { action: 'read', target: 'c99' }))).toContain('No readable archive')
  })

  test('is not offered a second time while it is being written, nor once it is accepted', async ($, on) => {
    resetState()
    let report: StepReport = { prompt: 132_000 }
    const rows = stages()
    engineUnderTest(on, { getRows: () => rows, apiRows: () => rows, tokens: 132_000, step: () => report })
    const noticeWith = async (id: string): Promise<string> => {
      const result = await $.tool.call({ tool: 'Bash', tool_use_id: id, command: 'ls' } as never)
      return ((result as { context?: string[] }).context ?? []).join('')
    }
    await start($)
    await step($, 0)
    expect(await noticeWith('n1')).toContain('- r0001..r0011')

    // The response that folds also runs a command, and little room is left: a
    // new notice would travel with that command's result.
    const changes = [{ start_id: 'r0001', end_id: 'r0011', text: 'Task 0 is done: six runs, all green.' }]
    report = { prompt: 137_000, toolUses: [{ name: CONTEXT_TOOL_NAME, input: { action: 'fold', changes } }] }
    await step($, 1)
    expect(await noticeWith('n2')).toBe('')

    // Offered again because the model did something else, it is still waiting
    // for a result to travel with when the fold comes in.
    report = { prompt: 139_500, toolUses: [{ name: 'Bash', input: { command: 'ls' } }] }
    await step($, 2)
    expect(read(await contextTool($, { action: 'fold', changes }))).toContain('Accepted 1 fold')
    expect(await noticeWith('n3')).toBe('')
  })

  test('a submission nobody asked for is refused, and repeated ones are paused', async ($, on) => {
    resetState()
    engineUnderTest(on, { getRows: stages, tokens: 50_000, step: () => ({ prompt: 50_000 }) })
    await start($)
    await step($, 0)
    const changes = [{ start_id: 'r0001', end_id: 'r0011', text: 'done' }]
    expect(read(await contextTool($, { action: 'fold', changes }))).toContain('no open fold notice')
    expect(read(await contextTool($, { action: 'fold', changes }))).toContain('no open fold notice')
    expect(read(await contextTool($, { action: 'fold', changes }))).toContain('paused')
  })

  test('that no longer matches the history is dropped, and its stage can be offered again', async ($, on) => {
    resetState()
    const disk = new Map<string, string>([
      [STATE, JSON.stringify({ turns: 0, cadence: 9, folds: [{ id: 'f', keys: ['c:c00', 'c:gone'], text: FOLD_MARK, saved: 9 }] })],
    ])
    const rows = stages()
    let prompt = 60_000
    engineUnderTest(on, { disk, getRows: () => rows, apiRows: () => rows, tokens: 132_000, step: () => ({ prompt }) })
    await start($)
    await step($, 0)
    expect((await compact($, [{ role: 'user', text: 'nothing here', toolUses: [] }])).skip).toContain('nothing finished')
    expect(JSON.parse(disk.get(STATE) ?? '{}').folds).toBeUndefined()
    prompt = 132_000
    await step($, 0)
    const result = await $.tool.call({ tool: 'Bash', tool_use_id: 'n1', command: 'ls' } as never)
    expect(((result as { context?: string[] }).context ?? []).join('')).toContain('- r0001..r0011')
  })

  test('finished groups can be searched', async ($, on) => {
    resetState()
    engineUnderTest(on, { getRows: stages, step: () => ({ prompt: 50_000 }) })
    await start($)
    expect(read(await contextTool($, { action: 'find', queries: ['run c12'] }))).toContain('r0018')
    expect(read(await contextTool($, { action: 'find', queries: ['nowhere'] }))).toContain('No finished group')
    expect(read(await contextTool($, { action: 'find', queries: [] }))).toContain('1–8')
  })

  test('is not offered when folding is off', { options: { stageFold: false } }, async ($, on) => {
    resetState()
    engineUnderTest(on, { getRows: stages, tokens: 132_000, step: () => ({ prompt: 132_000 }) })
    await start($)
    await step($, 0)
    const result = await $.tool.call({ tool: 'Bash', tool_use_id: 'n1', command: 'ls' } as never)
    expect((result as { context?: string[] }).context ?? []).toEqual([])
  })
})

describe("in place of the engine's summary", () => {
  /** One task, still running: `rounds` calls of 4,000 tokens each, the last result not yet sent. */
  const running = (rounds: number): Row[] => {
    const rows: Row[] = [{ role: 'user', text: 'read them all', handle: 'p', toolUses: [] }]
    for (let round = 0; round < rounds; round += 1) {
      rows.push({ role: 'assistant', text: '', toolUses: [{ tool_use_id: `r${round}`, tool: 'Bash', input: {} }], handle: `a${round}` })
      rows.push({ role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: `r${round}`, text: big(4_000), isError: false }], handle: `u${round}` })
    }
    return rows
  }
  const auto = { trigger: 'auto', instructions: undefined }
  const summary = (on: any): { count: number } => {
    const asked = { count: 0 }
    on('session.compact', () => {
      asked.count += 1
      return { messages: [{ role: 'user', text: 'the summary', toolUses: [] }] } as never
    })
    return asked
  }
  const cards = (messages: PlanRow[]): number =>
    messages.filter((row) => row.toolResults?.[0]?.text.startsWith('live-compact-checkpoint')).length

  test('old results become cards in the middle of a turn, the newest rounds stay', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, tokens: 160_000, threshold: 167_000 })
    const asked = summary(on)
    const { messages } = await compact($, running(30), auto)
    expect(asked.count).toBe(0)
    expect(cards(messages)).toBe(27)
    expect(messages.slice(-6).every((row: Row) => row.handle !== undefined)).toBe(true)
    expect(pairingProblem(messages)).toBeNull()
    const state = JSON.parse(disk.get(STATE) ?? '{}')
    expect(state.totals.takeovers).toBe(1)
    expect(state.resting).toBeUndefined()
  })

  test('works past bigGate, and never cuts a result the model has not read', { options: { keepRounds: 0 } }, async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 900_000, window: 1_000_000, threshold: 967_000 })
    const asked = summary(on)
    const { messages } = await compact($, running(30), auto)
    expect(asked.count).toBe(0)
    expect(cards(messages)).toBe(29)
    expect(messages.at(-1).toolResults[0].text).toBe(big(4_000))
  })

  test('leaves out a report asked for earlier, as every rewrite does', async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 160_000, threshold: 167_000 })
    const asked = summary(on)
    const rows = running(12)
    rows.unshift({ role: 'user', text: '<command-name>/live-compact</command-name>\n<command-args></command-args>', handle: 'hreport' })
    const { messages } = await compact($, rows, auto)
    expect(asked.count).toBe(0)
    expect(messages.some((row: Row) => row.handle === 'hreport')).toBe(false)
    expect(messages.length).toBe(rows.length - 1)
  })

  test('is left to the summary when cutting frees less than a tenth', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, tokens: 160_000, threshold: 167_000 })
    const asked = summary(on)
    const { messages } = await compact($, running(6), auto)
    expect(asked.count).toBe(1)
    expect(messages[0].text).toBe('the summary')
    const state = JSON.parse(disk.get(STATE) ?? '{}')
    expect(state.resting).toBe(true)
    // Nothing was cut, so nothing was archived either.
    expect([...disk.keys()].some((path) => path.startsWith(SHADOW))).toBe(false)
  })

  test('counts a stretch the host lists twice only once', async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 160_000, threshold: 167_000 })
    const asked = summary(on)
    const rows = running(6)
    await compact($, [...rows, ...rows.slice(1), ...rows.slice(1)], auto)
    expect(asked.count).toBe(1)
  })

  test('is left to the summary when the last cut did not hold', async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 160_000, threshold: 167_000, step: () => ({ prompt: 160_000 }) })
    const asked = summary(on)
    await compact($, running(12), auto)
    for (let index = 0; index < 3; index += 1) await step($, index)
    await compact($, running(12), auto)
    expect(asked.count).toBe(1)
    await compact($, running(12), auto)
    expect(asked.count).toBe(1)
  })

  test('puts folds the model has written in place instead of losing them', async ($, on) => {
    resetState()
    const rows = running(7)
    const fold = { id: 'f', keys: ['c:r0', 'c:r1'], text: `${FOLD_MARK}\ntwo files read`, saved: 7_900 }
    const disk = new Map<string, string>([[STATE, JSON.stringify({ turns: 0, cadence: 2, folds: [fold] })]])
    engineUnderTest(on, { disk, tokens: 120_000, threshold: 125_000 })
    const asked = summary(on)
    // Neither the cuts nor the fold would do alone here.
    const { messages } = await compact($, rows, auto)
    expect(asked.count).toBe(0)
    expect(messages[1].text).toContain('two files read')
    expect(JSON.parse(disk.get(STATE) ?? '{}').folds).toBeUndefined()
  })

  test('a summary is not prepared ahead of time when it would not be used', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, tokens: 150_000, threshold: 167_000 })
    const asked = summary(on)
    const precompute = { trigger: 'precompute', instructions: undefined }
    expect((await compact($, running(30), precompute)).skip).toContain('will be enough')
    expect(asked.count).toBe(0)
    expect(disk.size).toBe(0)
    await compact($, running(6), precompute)
    expect(asked.count).toBe(1)
    expect(disk.has(STATE)).toBe(false)
  })

  test('is the only way when it is turned off, in a subagent, or without a reading', { options: { takeover: false } }, async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 160_000, threshold: 167_000 })
    const asked = summary(on)
    await compact($, running(30), auto)
    expect(asked.count).toBe(1)
  })

  test('a subagent is left to the summary', async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 160_000, threshold: 167_000 })
    const asked = summary(on)
    await compact($, running(30), { ...auto, agentId: 'a1' })
    expect(asked.count).toBe(1)
  })
})

describe('when the mod holds back', () => {
  test('a turn broken off between the ask and the cut puts the cut off, folds and all', async ($, on) => {
    resetState()
    const fold = { id: 'f', keys: ['c:x'], text: FOLD_MARK, saved: 9 }
    const disk = new Map<string, string>([[STATE, JSON.stringify({ turns: 0, cadence: 2, folds: [fold] })]])
    let asked = 0
    engineUnderTest(on, { disk, onCommandRun: () => { asked += 1 } })
    await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 1, isAborted: true, turnId: 't2' } as never)
    expect((await compact($, conversation())).skip).toContain('aborted')
    expect(JSON.parse(disk.get(STATE) ?? '{}').folds.length).toBe(1)
    // The next turn that ends well asks again at once, and that one goes through.
    await turn($)
    expect(asked).toBe(1)
    expect('messages' in (await compact($, conversation()))).toBe(true)
  })

  test('one turn passes after the engine summarized, and waiting folds are dropped', async ($, on) => {
    resetState()
    const disk = new Map<string, string>([
      [STATE, JSON.stringify({ turns: 5, cadence: 1, folds: [{ id: 'f', keys: ['c:x'], text: 'live-compact-fold', saved: 9 }] })],
    ])
    let asked = 0
    engineUnderTest(on, { disk, onCommandRun: () => { asked += 1 } })
    on('session.compact', () => ({ messages: [{ role: 'user', text: 'the summary', toolUses: [] }] }) as never)

    await compact($, conversation(), { trigger: 'auto', instructions: undefined })
    const state = JSON.parse(disk.get(STATE) ?? '{}')
    expect(state.resting).toBe(true)
    expect(state.folds).toBeUndefined()

    await turn($)
    expect(asked).toBe(0)
    await turn($)
    expect(asked).toBe(1)
  })

  test('a response cut off at its limit is left to be continued', async ($, on) => {
    resetState()
    let asked = 0
    let stopReason = 'max_tokens'
    engineUnderTest(on, { step: () => ({ prompt: 50_000, stopReason }), onCommandRun: () => { asked += 1 } })
    await step($, 0)
    await turn($)
    expect(asked).toBe(0)
    stopReason = 'end_turn'
    await step($, 0)
    await turn($)
    expect(asked).toBe(1)
  })

  test('a card the host keeps dropping is given up on', { options: { keepRounds: 0 } }, async ($, on) => {
    resetState()
    const disk = new Map<string, string>([[STATE, JSON.stringify({ turns: 9, cadence: 1, landing: ['call-0'], misses: { 'call-0': 2 } })]])
    engineUnderTest(on, { disk })
    await turn($)
    expect(JSON.parse(disk.get(STATE) ?? '{}').misses).toEqual({ 'call-0': 3 })
    const { messages } = await compact($, conversation())
    expect(messages[2].toolResults[0].text).toBe(big(2_000))
    expect(messages[4].toolResults[0].text === big(2_000)).toBe(false)
  })
})

describe('cutting only when it pays', () => {
  const economic = { options: { cutTiming: 'economic' } }

  test('a small cut waits, and says why', economic, async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    let asked = 0
    engineUnderTest(on, { disk, tokens: 100_000, step: () => ({ prompt: 100_000 }), onCommandRun: () => { asked += 1 } })
    for (let round = 0; round < 6; round += 1) {
      await step($, 0)
      await turn($)
    }
    expect(asked).toBe(0)
    const { balance } = JSON.parse(disk.get(STATE) ?? '{}').seen
    expect(balance.due).toBe(false)
    expect(balance.rent).toBeGreaterThan(balance.saved * 5)
    expect(balance.rewritten).toBeGreaterThan(70_000)
  })

  test('near the gate it no longer waits', economic, async ($, on) => {
    resetState()
    let asked = 0
    engineUnderTest(on, { tokens: 125_000, step: () => ({ prompt: 125_000 }), onCommandRun: () => { asked += 1 } })
    await step($, 0)
    await turn($)
    expect(asked).toBe(1)
  })
})

describe('what a cut came to', () => {
  const AFTER = { prompt: 88_000, cached: 9_000, stopReason: 'end_turn' }

  test('is read off the requests before and after it, and reported', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    let report: StepReport = { prompt: 100_000, output: 2_000, stopReason: 'end_turn' }
    engineUnderTest(on, { disk, step: () => report })
    await start($)
    await step($, 0)
    await compact($, conversation())

    // The request after the cut found only the system prompt in the cache.
    report = AFTER
    await step($, 0)
    await step($, 1)
    await turn($)
    const { totals, sizes, watch } = JSON.parse(disk.get(STATE) ?? '{}')
    expect(sizes.after).toBe(88_000)
    // The answer, and the last result of these rows, would have been sent on as well.
    expect(Math.round(sizes.before / 1_000)).toBe(104)
    expect(totals.compared).toBe(1)
    expect(totals.shrunk).toBe(sizes.before - 88_000)
    expect(totals.measured).toBe(1)
    expect(totals.rewritten).toBe(79_000)
    expect(watch).toBeUndefined()

    const { text } = (await $.command.run({ command: 'live-compact' } as never)) as { text: string }
    expect(text).toContain('Cuts: on')
    expect(text).toContain(`${(sizes.before / 1_000).toFixed(1)}K before, 88.0K after`)
  })

  test('is left open when another model answers the next request', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    let report: StepReport = { prompt: 100_000, stopReason: 'end_turn' }
    engineUnderTest(on, { disk, step: () => report })
    await step($, 0)
    await compact($, conversation())
    report = AFTER
    await step($, 0, 'deepseek-v4.1-flash')
    await turn($)
    const { totals, sizes } = JSON.parse(disk.get(STATE) ?? '{}')
    expect(sizes).toBeUndefined()
    expect(totals.compared).toBe(0)
  })
})

describe('where the mod starts', () => {
  /** Whether a turn that ends at `tokens` is cut when the engine summarizes at `threshold`. */
  const cutAt = async ($: any, on: any, tokens: number, threshold: number): Promise<boolean> => {
    resetState()
    let asked = 0
    engineUnderTest(on, { tokens, threshold, window: 1_000_000, onCommandRun: () => { asked += 1 } })
    await turn($)
    return asked > 0
  }

  test('is a share of the size the engine summarizes at', async ($, on) => {
    expect(await cutAt($, on, 205_000, 367_000)).toBe(true)
  })

  test('leaves a conversation below that alone', async ($, on) => {
    expect(await cutAt($, on, 195_000, 367_000)).toBe(false)
  })

  test('moves along when that size is changed', async ($, on) => {
    expect(await cutAt($, on, 205_000, 500_000)).toBe(false)
  })

  test('is the size the person set, when they did', { options: { minTokens: 20_000 } }, async ($, on) => {
    expect(await cutAt($, on, 30_000, 367_000)).toBe(true)
  })
})

describe('a session goes the same way whichever model answers', () => {
  // One test for each other name: every session here is a long one, and a test has five seconds.
  for (const other of ['claude-haiku-5-5', 'deepseek-v4.1-flash', 'a-model-nobody-listed'])
    test(other, { options: { cutTiming: 'economic', ingressOffload: true } }, async ($, on) => {
      const disk = new Map<string, string>()
      let id = ''
      let prompt = 0
      const asked: Record<string, number> = {}
      engineUnderTest(on, {
        disk,
        rows: stages(),
        sessionId: () => id,
        step: () => ({ prompt: (prompt += 5_000) }),
        onCommandRun: () => { asked[id] = (asked[id] ?? 0) + 1 },
      })
      const seen = []
      for (const [index, model] of ['claude-opus-5-6', other].entries()) {
        resetState()
        // The id is part of every archive path, so each is as long as the last.
        id = `m${index}`
        prompt = 100_000
        await start($)
        const shown = []
        for (let at = 0; at < 6; at += 1) {
          await step($, at, model)
          shown.push(await $.tool.call({ tool: 'Bash', tool_use_id: `call-${at}`, command: 'npm test' } as never))
          shown.push(await arrive($, { id: `call-${at}`, tool: 'Bash', text: lines(300 + 100 * at) }))
        }
        await turn($)
        const { model: _model, lastRequestAt: _at, ...state } = JSON.parse(disk.get(STATE.replace('s1', id)) ?? '{}')
        seen.push(JSON.stringify({ state, shown, asked: asked[id] ?? 0 }).replaceAll(id, 'ID'))
      }
      // Previews, an offer to fold and the balance of a cut: all three weigh prices.
      for (const part of ['live-compact-preview', 'live_compact_notice', '"balance"']) expect(seen[0]).toContain(part)
      expect(seen[1]).toBe(seen[0])
    })
})

test('an original written by an earlier version still opens', async ($, on) => {
  resetState()
  const disk = new Map([[`${SHADOW}/s1/old.json`, JSON.stringify(shadowRecord({ tool: 'Bash', toolUseId: 'old', text: 'kept' }))]])
  engineUnderTest(on, { disk })
  await start($)
  expect(read(await contextTool($, { action: 'read', target: 'old' }))).toContain('1\tkept')
})

test('the tool may be used without asking the person', async ($, on) => {
  engineUnderTest(on)
  on('tool.check', () => ({ decision: 'ask' }) as never)
  await start($)
  const verdict = (await $.tool.check({ tool: CONTEXT_TOOL_NAME, input: { action: 'read' } } as never)) as { decision: string }
  expect(verdict.decision).toBe('allow')
})
