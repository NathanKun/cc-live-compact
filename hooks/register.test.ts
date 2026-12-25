import { describe, expect, test } from 'claude-code/testing'
import { isCard, MARKER, pairingProblem, shadowPath, shadowRecord } from './plan'
import { resetState } from './register'
import { arrive, big, conversation, engineUnderTest, hold, midTurn, start, step, turn, type Row } from './test-engine'

type CompactedMessages = {
  text: string
  handle?: string
  toolResults?: { tool_use_id: string; text: string }[]
}[]

/** Whether a row's first result was replaced by its card. */
function carded(row: CompactedMessages[number] | undefined): boolean {
  const result = row?.toolResults?.[0]
  return result !== undefined && isCard(result.text, result.tool_use_id)
}

/** The mod's own cut, asked for over these rows. */
async function rewrite($: any, messages: readonly { role: string; text: string }[]): Promise<any> {
  hold(messages as readonly Row[])
  try {
    return await $.session.compact({ trigger: 'manual', instructions: MARKER, messages })
  } finally {
    hold(undefined)
  }
}

describe('the cut', () => {
  test('an old long result becomes a card and its row is rebuilt', { options: { keepRounds: 0 } }, async ($, on) => {
    resetState()
    engineUnderTest(on)

    const result = await rewrite($, conversation())
    if ('skip' in result) throw new Error('expected a compaction')
    const messages = result.messages as unknown as CompactedMessages

    expect(messages.length).toBe(10)
    // Round 0's result row (index 2) was cut: the engine reads it as built.
    expect(messages[2]?.handle).toBeUndefined()
    expect(carded(messages[2])).toBe(true)
    // The card names the copy that was just written, so a reader that has
    // never seen this mod can open the original instead of re-running a call.
    expect(messages[2]?.toolResults?.[0]?.text).toContain(
      'Full original kept as JSON at /home/u/.claude/live-compact/shadow/s1/call-0.json',
    )
    // Everything before the cut keeps the engine's handle, so the prefix the
    // last request already sent is the one this request opens with.
    expect(messages[0]?.handle).toBe('h0')
    expect(messages[1]?.handle).toBe('h1')
    // The task those rounds belong to is over, so they go in the same batch:
    // one kept back would only break the cache a second time later. The last
    // result stays: the prompt came before any answer to it, so the model has
    // not read it yet.
    for (const row of [4, 6]) expect(carded(messages[row])).toBe(true)
    expect(carded(messages[8])).toBe(false)
    expect(messages[9]?.handle).toBe('htail')
  })

  test('the newest three rounds are kept unless told otherwise', async ($, on) => {
    resetState()
    engineUnderTest(on)

    const result = await rewrite($, conversation())
    if ('skip' in result) throw new Error('expected a compaction')
    const messages = result.messages as unknown as CompactedMessages

    expect(carded(messages[2])).toBe(true)
    for (const row of [4, 6, 8]) expect(messages[row]?.handle).toBe(`h${row}`)
  })

  test('the counts are left to the engine, which measures the list it is given', async ($, on) => {
    resetState()
    engineUnderTest(on)
    const result = await rewrite($, conversation())
    if ('skip' in result) throw new Error('expected a compaction')
    expect(result.tokensBefore).toBeUndefined()
    expect(result.tokensAfter).toBeUndefined()
  })

  test('a compaction that asked for a summary is left to the summarizer', async ($, on) => {
    resetState()
    engineUnderTest(on, { rows: [] })
    // Stands for core beneath the plugin: it answers the compaction the plugin
    // stepped aside from.
    on('session.compact', () => ({ skip: 'core summarized instead' }) as never)

    const result = await $.session.compact({
      trigger: 'manual',
      instructions: 'keep the plan',
      messages: conversation() as never,
    })
    if (!('skip' in result)) throw new Error('expected a skip')
    expect(result.skip).toBe('core summarized instead')
  })

  test('a compaction this mod did not ask for is handed on untouched', async ($, on) => {
    resetState()
    engineUnderTest(on, { rows: [] })
    on('session.compact', () => ({ skip: 'core took it' }) as never)

    // A person's own `/compact` carries no marker: it must reach core.
    const result = await $.session.compact({ trigger: 'manual', messages: conversation() as never })
    if (!('skip' in result)) throw new Error('expected a skip')
    expect(result.skip).toBe('core took it')
  })

  test('nothing finished to cut is a skip, not a summary', async ($, on) => {
    resetState()
    engineUnderTest(on)
    const short = [{ role: 'user', text: 'hi', handle: 'h0' }]

    const result = await rewrite($, short)
    expect('skip' in result).toBe(true)
  })

  test('an original that cannot be kept stops its cut', async ($, on) => {
    resetState()
    engineUnderTest(on, { home: null })

    const result = await rewrite($, conversation())
    expect('skip' in result).toBe(true)
  })

  test('a write the disk did not keep leaves its result whole', async ($, on) => {
    resetState()
    // `$.fs` has no rename here, so the guarantee pi gets from tmp+rename is
    // bought by reading the record back. A disk that takes the write and keeps
    // nothing is exactly what that read-back is for.
    engineUnderTest(on, { dropWrites: true })

    const result = await rewrite($, conversation())
    if (!('skip' in result)) throw new Error('expected a skip')
    expect(result.skip).toContain('originals could not be kept')
  })

  test('a shadow already holding the same text is left as its first card made it', async ($, on) => {
    resetState()
    const text = big(5_000)
    const path = shadowPath('/home/u', 's1', 'call-0')
    // The same result cut twice — a session resumed and cut again — must not
    // rewrite the record its first card points at. The note stands in for
    // anything a first writer put there.
    const disk = new Map<string, string>([
      [path, JSON.stringify({ ...shadowRecord({ tool: 'Bash', toolUseId: 'call-0', text }), note: 'first writer' })],
    ])
    engineUnderTest(on, { disk, exists: true })

    const result = await rewrite($, conversation())
    if ('skip' in result) throw new Error('expected a compaction')
    const messages = result.messages as unknown as CompactedMessages
    expect(carded(messages[2])).toBe(true)
    expect(JSON.parse(disk.get(path) ?? '{}').note).toBe('first writer')
  })

  test('the /compact row this mod asked for is not carried forward', async ($, on) => {
    resetState()
    engineUnderTest(on)
    const rows = conversation()
    rows.splice(5, 0, {
      role: 'user',
      text: `<command-name>/compact</command-name>\n            <command-args>${MARKER}</command-args>`,
      handle: 'hmark',
    })

    const result = await rewrite($, rows)
    if ('skip' in result) throw new Error('expected a compaction')
    const messages = result.messages as unknown as { text: string }[]

    expect(messages.length).toBe(rows.length - 1)
    expect(messages.some((row) => row.text.includes(MARKER))).toBe(false)
  })

  test('a report asked for earlier is not carried forward, a message that mentions it is', async ($, on) => {
    resetState()
    engineUnderTest(on)
    const rows = conversation()
    rows.splice(
      5,
      0,
      {
        role: 'user',
        text: '<command-name>/live-compact</command-name>\n            <command-message>live-compact</command-message>\n            <command-args></command-args>',
        handle: 'hreport',
      },
      { role: 'user', text: 'why does <command-name>/live-compact</command-name> show twice?', handle: 'hasked' },
    )

    const result = await rewrite($, rows)
    if ('skip' in result) throw new Error('expected a compaction')
    const handles = (result.messages as unknown as { handle?: string }[]).map((row) => row.handle)

    expect(handles).not.toContain('hreport')
    expect(handles).toContain('hasked')
    expect(handles.length).toBe(rows.length - 1)
  })

  test('a history that already breaks tool pairing is left alone', async ($, on) => {
    // The state a session arrives in after its transcript was rewritten a few
    // times: a result whose call is gone. A cut cannot repair it, and rewriting
    // the history would bury the reason the session stopped answering.
    resetState()
    engineUnderTest(on)
    const rows = conversation()
    rows.splice(2, 0, { role: 'user', text: '', toolResults: [{ tool_use_id: 'ghost', text: 'x' }] })

    const result = await rewrite($, rows)
    if (!('skip' in result)) throw new Error('expected a skip')
    expect(result.skip).toContain('already breaks tool pairing')
  })

  test('only the bare /compact row is dropped, not a message that quotes it or a row with a result', async ($, on) => {
    // Dropping a row that carries a result would leave its call unanswered: a
    // history the API rejects whole, on that turn and every turn after it.
    resetState()
    engineUnderTest(on)
    const row = `<command-name>/compact</command-name>\n            <command-args>${MARKER}</command-args>`
    const rows = conversation()
    rows.splice(4, 1, { role: 'user', text: row, toolResults: [{ tool_use_id: 'call-1', text: 'ok' }] })
    rows.splice(1, 0, { role: 'user', text: `Why do I keep seeing this?\n${row}`, handle: 'hquote' }, { role: 'assistant', text: row, handle: 'hsaid' })

    const { messages } = (await rewrite($, rows)) as { messages: Row[] }
    expect(messages.length).toBe(rows.length)
    expect(messages.map(({ handle }) => handle)).toContain('hquote')
    expect(messages.map(({ handle }) => handle)).toContain('hsaid')
    expect(pairingProblem(messages as never)).toBeNull()
  })

  test('a break the replayed view reports does not stop the cut the wire allows', async ($, on) => {
    // The session's own view can hold a call the request does not: this host
    // replays a preserved message past a compaction. Refusing on that reading
    // would strand the session with no cut it is allowed to make.
    resetState()
    const wire = conversation()
    const session = [
      ...wire,
      { role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: 'ghost', tool: 'Bash', input: {} }], handle: 'hz' },
    ]
    engineUnderTest(on, { apiRows: () => wire })

    const result = await rewrite($, session)
    if ('skip' in result) throw new Error('expected a compaction, got: ' + result.skip)
    const messages = result.messages as unknown as CompactedMessages
    expect(messages.some((row) => carded(row))).toBe(true)
  })

  test('a break the wire also shows still stops the cut', async ($, on) => {
    resetState()
    const session = [
      ...conversation(),
      { role: 'assistant' as const, text: '', toolUses: [{ tool_use_id: 'ghost', tool: 'Bash', input: {} }], handle: 'hz' },
    ]
    engineUnderTest(on)

    const result = await rewrite($, session)
    if (!('skip' in result)) throw new Error('expected a skip')
    expect(result.skip).toContain('already breaks tool pairing')
  })

  test('an original the disk garbled leaves its result whole', async ($, on) => {
    resetState()
    engineUnderTest(on, { garble: (text) => text.replace('xxxx', 'xxxy') })
    expect((await rewrite($, conversation())).skip).toContain('originals could not be kept')
  })

  test('a copy a crash left half written is written again', async ($, on) => {
    resetState()
    const at = '/home/u/.claude/live-compact/shadow/s1/call-0.json'
    const text = big(5_000)
    const broken = JSON.stringify({ ...shadowRecord({ tool: 'Bash', toolUseId: 'call-0', text }), text: text.slice(9) })
    const disk = new Map<string, string>([[at, broken]])
    engineUnderTest(on, { disk })
    const { messages } = (await rewrite($, conversation())) as { messages: CompactedMessages }
    expect(carded(messages[2])).toBe(true)
    expect(JSON.parse(disk.get(at) ?? '{}').text).toBe(text)
    // Whether the host kept the card is looked at when the next turn ends.
    expect(JSON.parse(disk.get('/home/u/.claude/live-compact/state/s1.json') ?? '{}').landing).toEqual(['call-0'])
  })

  test('originals are kept where Windows names the home directory', async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, homeIn: 'USERPROFILE' })
    expect('messages' in (await rewrite($, conversation()))).toBe(true)
    expect(disk.has('/home/u/.claude/live-compact/shadow/s1/call-0.json')).toBe(true)
  })

  test('two texts under one call id are both left alone', async ($, on) => {
    resetState()
    const rows = [...conversation(), ...conversation().slice(1).map((row) => JSON.parse(JSON.stringify(row).replaceAll('call-1', 'late-1').replaceAll('call-2', 'late-2').replaceAll('call-3', 'late-3').replaceAll('xxxx', 'yyyy')) as Row)]
    engineUnderTest(on, { rows })
    const { messages } = (await rewrite($, rows)) as { messages: Row[] }
    expect(messages.filter((row) => carded(row as never)).map((row: any) => row.toolResults[0].tool_use_id)).not.toContain('call-0')
    expect(messages.some((row) => carded(row as never))).toBe(true)
  })

  test('a failure of its own never hands the marker to the summarizer', async ($, on) => {
    resetState()
    let summarized = 0
    engineUnderTest(on)
    on('session.compact', () => { summarized += 1; return { skip: 'core' } as never })
    const rows = conversation()
    Object.defineProperty(rows[2], 'toolResults', { enumerable: false, get() { throw new Error('a row that cannot be read') } })
    hold(conversation())
    const result = await $.session.compact({ trigger: 'manual', instructions: MARKER, messages: rows as never })
    hold(undefined)
    expect((result as { skip?: string }).skip).toContain('live-compact')
    expect(summarized).toBe(0)
  })

  test('what the engine sent along with a result outlives its cut', { options: { keepRounds: 0 } }, async ($, on) => {
    resetState()
    const note = '[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification>\nthe build is green\n</task-notification>'
    engineUnderTest(on, {
      riders: {
        'call-0': [midTurn('use tabs, not spaces'), "The user hasn't heard from you in a while."],
        'call-1': [note],
        'call-3': [midTurn('and hurry')],
      },
    })
    const { messages } = (await rewrite($, conversation())) as { messages: Row[] }
    const said = messages.map(({ text }) => text)
    expect(carded(messages[2] as never)).toBe(true)
    expect(said[3]).toContain('use tabs, not spaces')
    expect(said.findIndex((text) => text.includes('the build is green'))).toBe(6)
    // The nudge was for that moment, and a result left whole keeps its own.
    expect(said.some((text) => text.includes('heard from you'))).toBe(false)
    expect(said.some((text) => text.includes('and hurry'))).toBe(false)
    expect(messages.length).toBe(conversation().length + 2)
    expect(pairingProblem(messages as never)).toBeNull()

    // A second cut does not say it twice.
    const again = messages.concat(conversation().slice(1).map((row) => JSON.parse(JSON.stringify(row).replaceAll('call-', 'late-')) as Row))
    const next = (await rewrite($, again)) as { messages: Row[] }
    expect(next.messages.filter(({ text }) => text.includes('use tabs')).length).toBe(1)

    // Nor does one over a stretch the host lists twice.
    const twice = conversation()
    const doubled = (await rewrite($, [...twice.slice(0, 5), ...twice.slice(1)])) as { messages: Row[] }
    expect(doubled.messages.filter(({ text }) => text.includes('use tabs')).length).toBe(1)
  })

  test('the results of parallel calls stay together, with nothing in between', async ($, on) => {
    resetState()
    const calls = ['p0', 'p1', 'p2']
    const rows: Row[] = [
      { role: 'user', text: 'go', handle: 'h0' },
      { role: 'assistant', text: '', toolUses: calls.map((id) => ({ tool_use_id: id, tool: 'Bash', input: {} })), handle: 'ha' },
      ...calls.map((id): Row => ({ role: 'user', text: '', toolResults: [{ tool_use_id: id, text: big(2_000), isError: false }], handle: `h${id}` })),
      { role: 'assistant', text: 'done', handle: 'hdone' },
      ...conversation(),
    ]
    engineUnderTest(on, { rows, riders: { p0: [midTurn('look at p1 first')] } })
    const { messages } = (await rewrite($, rows)) as { messages: Row[] }
    expect(messages.slice(2, 5).every((row) => carded(row as never))).toBe(true)
    expect(messages[5]?.text).toContain('look at p1 first')
    expect(messages[6]?.handle).toBe('hdone')
  })

  test('without the list the engine sends nothing is cut, for what would be lost is not known', async ($, on) => {
    resetState()
    engineUnderTest(on, { apiRows: () => null })
    const result = await rewrite($, conversation())
    expect(result.skip).toContain('cannot be read')
  })

  test('a call the list does not hold, or whose output cannot be told apart, stays whole', { options: { keepRounds: 0 } }, async ($, on) => {
    resetState()
    const rows = conversation()
    const known = rows.map((row) => (row.toolResults?.length ? { ...row, toolResults: row.toolResults.map((result: any) => result.tool_use_id === 'call-1' ? { ...result, text: `rewritten\n\n<system-reminder>\n${midTurn('stop')}\n</system-reminder>` } : result) } : row))
    let list: Row[] = known
    engineUnderTest(on, { apiRows: () => list })
    const { messages } = (await rewrite($, rows)) as { messages: Row[] }
    expect(carded(messages[2] as never)).toBe(true)
    expect(messages[4]?.handle).toBe('h4')
    expect(carded(messages[6] as never)).toBe(true)

    list = rows.toSpliced(3, 2)
    const shorter = (await rewrite($, rows)) as { messages: Row[] }
    expect(carded(shorter.messages[2] as never)).toBe(true)
    expect(shorter.messages[4]?.handle).toBe('h4')
  })

  test('a picture, an answer of the person and a refusal are never cut', async ($, on) => {
    resetState()
    const answer = `The user answered: ${big(2_000)}`
    const refused = `The user doesn't want to proceed with this tool use. The tool use was rejected. To tell you how to proceed, the user said:\n${big(2_000)}`
    const pair = (id: string, tool: string, text: string, isError = false): Row[] => [
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: id, tool, input: {} }], handle: `a-${id}` },
      { role: 'user', text: '', toolResults: [{ tool_use_id: id, text, isError }], handle: `r-${id}` },
    ]
    const rows = [
      { role: 'user', text: 'go', handle: 'h' } as Row,
      ...pair('ask', 'AskUserQuestion', answer),
      ...pair('plan', 'ExitPlanMode', answer),
      ...pair('no', 'Bash', refused, true),
      ...pair('agent', 'Agent', big(2_000)),
      ...pair('tools', 'ToolSearch', big(2_000)),
      ...pair('shot', 'Read', big(2_000)),
      ...conversation(),
    ]
    engineUnderTest(on, { rows, images: ['shot'] })
    const { messages } = (await rewrite($, rows)) as { messages: Row[] }
    const kept = messages.flatMap((row) => (row.handle ? [row.handle] : []))
    for (const id of ['ask', 'plan', 'no', 'agent', 'tools', 'shot']) expect(kept).toContain(`r-${id}`)
    expect(messages.some((row) => carded(row as never))).toBe(true)
  })

  test('past the size the person set the conversation is left to the summarizer', { options: { bigGate: 120_000 } }, async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 125_000, threshold: 167_000 })
    expect((await rewrite($, conversation()) as { skip?: string }).skip).toContain('past bigGate')
  })

  test('close to the summary, and even past where it was due, it still cuts', async ($, on) => {
    resetState()
    engineUnderTest(on, { tokens: 170_000, threshold: 167_000 })
    expect('messages' in (await rewrite($, conversation()))).toBe(true)
  })
})

describe('the trigger', () => {
  test('below the threshold nothing is asked', async ($, on) => {
    resetState()
    let asked = 0
    engineUnderTest(on, { tokens: 4_000, onCommandRun: () => { asked += 1 } })

    await turn($)
    expect(asked).toBe(0)
  })

  test('above the threshold a compaction carrying the marker is asked for', async ($, on) => {
    resetState()
    const asked: { command: string; args?: string }[] = []
    engineUnderTest(on, { onCommandRun: (input) => { asked.push(input) } })

    await turn($)

    expect(asked.length).toBe(1)
    expect(asked[0]?.command).toBe('compact')
    expect(asked[0]?.args).toBe(MARKER)
  })

  test('a subagent turn is left alone', async ($, on) => {
    resetState()
    let asked = 0
    engineUnderTest(on, { onCommandRun: () => { asked += 1 } })

    await $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', agentId: 'a1' } as never)
    expect(asked).toBe(0)
  })

  test('a turn that ended on an API error asks for nothing', async ($, on) => {
    // The request that failed is still the history when the turn ends. A cut
    // asked for at that moment rewrites a conversation the engine is already
    // rejecting, so the ask waits for a turn that came back clean.
    resetState()
    let asked = 0
    engineUnderTest(on, { onCommandRun: () => { asked += 1 } })

    await $.turn.complete({ reason: 'error', answer: '', durationMs: 1, isAborted: false, turnId: 't1' } as never)
    await $.turn.complete({ reason: 'aborted', answer: '', durationMs: 1, isAborted: true, turnId: 't2' } as never)
    expect(asked).toBe(0)

    await turn($)
    expect(asked).toBe(1)
  })

  test('a host that reports no fill is asked anyway', async ($, on) => {
    // An embedding host may answer `usage` with no token count and a short
    // `messages`; an ask that finds nothing costs little, and the hook sees the
    // whole conversation, so the mod must not stand down on a missing reading.
    resetState()
    let asked = 0
    engineUnderTest(on, { noReading: true, onCommandRun: () => { asked += 1 } })

    await turn($)
    expect(asked).toBe(1)
  })

  test('after an ask that found nothing the next one waits', async ($, on) => {
    resetState()
    let asked = 0
    engineUnderTest(on, { noReading: true, onCommandRun: () => { asked += 1 } })
    const short = [{ role: 'user', text: 'hi', handle: 'h0' }]

    await turn($)
    expect(asked).toBe(1)

    // The hook's answer is "nothing to cut": the mod backs off.
    const skipped = await rewrite($, short)
    expect('skip' in skipped).toBe(true)

    // One turn is left alone; the one after it may ask again.
    await turn($)
    expect(asked).toBe(1)

    await turn($)
    expect(asked).toBe(2)
  })

  for (const { name, tokens, window = 1_000_000, threshold, asks } of [
    { name: 'a window with no reported count: from 61% of it on', tokens: 320_000, window: 512_000, asks: 1 },
    { name: 'a window with no reported count: not below that', tokens: 310_000, window: 512_000, asks: 0 },
    // This host's numbers: it reports 479,000 and fires at 358,400.
    { name: 'a reported count: from 70% of it on', tokens: 340_000, threshold: 479_000, asks: 1 },
    { name: 'a reported count: not below that', tokens: 330_000, threshold: 479_000, asks: 0 },
    { name: 'a reported count: up to the end', tokens: 470_000, threshold: 479_000, asks: 1 },
  ] as { name: string; tokens: number; window?: number; threshold?: number; asks: number }[]) {
    test(name, { options: { turnEndMinGain: 0 } }, async ($, on) => {
      resetState()
      let asked = 0
      engineUnderTest(on, { tokens, window, threshold, onCommandRun: () => { asked += 1 } })
      await turn($)
      expect(asked).toBe(asks)
    })
  }

  test('a turn with nothing old enough to cut is passed over', async ($, on) => {
    // The rows answer with the whole conversation and every round is inside
    // `keepRounds`: asking would only print `Not compacted · …`.
    resetState()
    let asked = 0
    const rows: Row[] = [
      { role: 'user', text: 'go', handle: 'h0' },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: {} }], handle: 'h1' },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'a', text: big(12_000) }], handle: 'h2' },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'b', tool: 'Read' }], handle: 'h3' },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'b', text: big(12_000) }], handle: 'h4' },
    ]
    engineUnderTest(on, { rows, onCommandRun: () => { asked += 1 } })

    await turn($)
    expect(asked).toBe(0)
  })

  test('a history that already breaks tool pairing is passed over without an ask', async ($, on) => {
    // Asking would run /compact only for the hook to refuse it, and the person
    // reading the transcript would get a `Not compacted` line nothing can fix.
    resetState()
    let asked = 0
    const disk = new Map<string, string>()
    const rows: Row[] = [
      { role: 'user', text: 'go', handle: 'h0' },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: {} }], handle: 'h1' },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'ghost', text: big(12_000) }], handle: 'h2' },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'a', text: big(12_000) }], handle: 'h3' },
    ]
    engineUnderTest(on, { rows, disk, onCommandRun: () => { asked += 1 } })

    await turn($)

    expect(asked).toBe(0)
    const state = disk.get('/home/u/.claude/live-compact/state/s1.json')
    expect(state).toContain('blocked')
    expect(state).toContain('answers no call')
  })

  test('a break the replayed view reports is confirmed against the wire first', async ($, on) => {
    // The session's own view replays a message the host preserved past a
    // compaction, so a result can arrive before the call it answers while the
    // request holds the pair the right way round. Standing down on the replay
    // alone would cost the session every later cut.
    resetState()
    const disk = new Map<string, string>()
    const wire = conversation()
    const replayed = [...wire]
    replayed[1] = wire[2] as Row
    replayed[2] = wire[1] as Row
    engineUnderTest(on, { rows: replayed, apiRows: () => wire, disk })

    await turn($)

    const state = disk.get('/home/u/.claude/live-compact/state/s1.json') ?? ''
    expect(state).not.toContain('blocked')
  })

  test('a break the wire confirms still stands the mod down', async ($, on) => {
    // No wire list is on offer: the session's own rows are all there is, and
    // the break they report stands, as it did before the confirmation existed.
    resetState()
    const disk = new Map<string, string>()
    const wire = conversation()
    const replayed = [...wire]
    replayed[1] = wire[2] as Row
    replayed[2] = wire[1] as Row
    engineUnderTest(on, { rows: replayed, disk })

    await turn($)

    const state = disk.get('/home/u/.claude/live-compact/state/s1.json') ?? ''
    expect(state).toContain('blocked')
  })

  test('a session the summarizer just emptied is passed over without an ask', async ($, on) => {
    // Core's auto-summarizer replaced the conversation with a short tail. The
    // rows are too small to be planned on, but the drop from the last look
    // (200 rows) is the proof there is nothing left of ours to cut: asking
    // would only print a `Not compacted` line.
    resetState()
    let asked = 0
    const disk = new Map<string, string>()
    disk.set(
      '/home/u/.claude/live-compact/state/s1.json',
      JSON.stringify({ turns: 0, cadence: 1, seen: { rows: 200, tokens: 300_000, window: 1_000_000, gate: 650_000 } }),
    )
    const rows: Row[] = [
      { role: 'user', text: 'a compacted summary stands in for the old conversation', handle: 'h0' },
      { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'a', tool: 'Bash', input: {} }], handle: 'h1' },
      { role: 'user', text: '', toolResults: [{ tool_use_id: 'a', text: big(1_500) }], handle: 'h2' },
    ]
    engineUnderTest(on, { rows, disk, onCommandRun: () => { asked += 1 } })

    await turn($)
    expect(asked).toBe(0)
  })

  test('the wait after a cut survives a new process', async ($, on) => {
    // This host runs each turn in a fresh process, so a counter held in a
    // module variable would ask again on the next turn. The wait is on disk.
    resetState()
    let asked = 0
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, onCommandRun: () => { asked += 1 } })

    const result = await rewrite($, conversation())
    if ('skip' in result) throw new Error('expected a compaction')

    // One turn is left alone; the one after it may ask again.
    resetState()
    await turn($)
    expect(asked).toBe(0)

    resetState()
    await turn($)
    expect(asked).toBe(1)
  })

  test('a host that reports no fill keeps waiting on the persisted cadence', async ($, on) => {
    resetState()
    let asked = 0
    const disk = new Map<string, string>()
    engineUnderTest(on, { noReading: true, disk, onCommandRun: () => { asked += 1 } })

    await turn($)
    expect(asked).toBe(1)

    const short = [{ role: 'user', text: 'hi', handle: 'h0' }]
    const skipped = await rewrite($, short)
    expect('skip' in skipped).toBe(true)

    // A new process still reads the wait the last one recorded: one turn is
    // left alone, the one after it may ask again.
    resetState()
    await turn($)
    expect(asked).toBe(1)

    resetState()
    await turn($)
    expect(asked).toBe(2)
  })
})

describe('the ask that cannot find anything', () => {
  test('a reading with nothing old enough is passed over without an ask', async ($, on) => {
    // The rows are the whole conversation — one round, of the task still at
    // hand, which is left alone — while the engine reports a 100k context. The
    // plan is empty, so the ask could only print `Not compacted`, and an ask
    // cannot be taken back once it is made: the hook's only answer is a skip.
    resetState()
    let asked = 0
    engineUnderTest(on, {
      rows: [
        { role: 'user', text: 'go' },
        { role: 'assistant', text: '', toolUses: [{ tool_use_id: 'c1', tool: 'Bash', input: {} }] },
        { role: 'user', text: '', toolResults: [{ tool_use_id: 'c1', text: big(2_000) }] },
      ] as never,
      tokens: 125_000,
      onCommandRun: () => {
        asked += 1
      },
    })

    await turn($)
    expect(asked).toBe(0)
  })

  test('the state file records what the planner saw', async ($, on) => {
    // A quiet session and a stuck one write the same counters and cut nothing.
    // These numbers are what tells them apart from the state file alone.
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { tokens: 125_000, disk })

    await turn($)

    const raw = disk.get('/home/u/.claude/live-compact/state/s1.json')
    if (!raw) throw new Error('expected a state file')
    const state = JSON.parse(raw)

    // Four rounds of a task that is over, the newest three kept, and no card in
    // the history yet.
    expect(state.seen.plan.total).toBe(125_000)
    expect(state.seen.plan.rounds).toBe(4)
    expect(state.seen.plan.closed).toBe(4)
    expect(state.seen.plan.candidates).toBe(1)
    expect(state.seen.plan.floor).toBe(-1)
  })

  test('nothing is asked for when all there is to cut holds a picture, or the list cannot be read', async ($, on) => {
    resetState()
    const asked: string[] = []
    const disk = new Map<string, string>()
    let list: (() => null) | undefined
    engineUnderTest(on, {
      disk,
      images: ['call-0', 'call-1', 'call-2'],
      get apiRows() { return list },
      onCommandRun: ({ command }) => asked.push(command),
    })
    await turn($)
    await turn($)
    expect(asked).toEqual([])
    list = () => null
    await turn($)
    expect(asked).toEqual([])
    expect([...disk.values()].join('')).toContain('cannot be read')
  })

  test('nothing is asked for while the originals cannot be kept, and it goes on once they can', async ($, on) => {
    resetState()
    let asked = 0
    let full = true
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, dropWrites: (path) => full && path.includes('/shadow/'), onCommandRun: () => { asked += 1 } })
    for (let i = 0; i < 10; i += 1) await turn($)
    expect(asked).toBe(0)
    expect([...disk.values()].join('')).toContain('originals could not be kept')
    full = false
    await turn($)
    expect(asked).toBe(1)
  })

  /** Whether a turn ending on these rows, at this size, asks for a cut. */
  const asksAt = async ($: any, on: any, tokens: number): Promise<boolean> => {
    resetState()
    let asked = false
    // One old result of 4,000 tokens is all there is to cut.
    engineUnderTest(on, { tokens, threshold: 1_000_000, onCommandRun: () => { asked = true } })
    await turn($)
    return asked
  }

  test('a cut that would free next to nothing of a large conversation is not worth its rewrite', { options: { minTokens: 50_000 } }, async ($, on) => {
    expect(await asksAt($, on, 200_000)).toBe(false)
  })

  test('the same cut in a small conversation is', { options: { minTokens: 50_000 } }, async ($, on) => {
    expect(await asksAt($, on, 55_000)).toBe(true)
  })

  test('and so it is wherever somebody says so', { options: { minTokens: 50_000, turnEndMinGain: 0 } }, async ($, on) => {
    expect(await asksAt($, on, 200_000)).toBe(true)
  })

  test('a fold that is waiting takes a cut along that would not be worth a rewrite alone', { options: { minTokens: 50_000, keepRounds: 1 } }, async ($, on) => {
    resetState()
    const at = '/home/u/.claude/live-compact/state/s1.json'
    const fold = { id: 'f', keys: ['c:call-1'], text: 'live-compact-fold\nthe stage in short', saved: 3_000 }
    const disk = new Map<string, string>([[at, JSON.stringify({ turns: 0, cadence: 1, folds: [fold] })]])
    let asked = 0
    engineUnderTest(on, { disk, tokens: 400_000, threshold: 1_000_000, onCommandRun: () => { asked += 1 } })
    await turn($)
    expect(asked).toBe(1)
    const { messages } = (await rewrite($, conversation())) as { messages: CompactedMessages }
    expect(messages.some((row) => row.text.includes('the stage in short'))).toBe(true)
    expect(messages.some(carded)).toBe(true)
  })

  test('folds wait on when the engine lists its newest rows alone', async ($, on) => {
    resetState()
    const at = '/home/u/.claude/live-compact/state/s1.json'
    const disk = new Map<string, string>([[at, JSON.stringify({ turns: 0, cadence: 9, folds: [{ id: 'f', keys: ['c:early'], text: 'live-compact-fold', saved: 9_000 }] })]])
    let asked = 0
    const rows: Row[] = Array.from({ length: 4_096 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `line ${i}` }))
    engineUnderTest(on, { disk, rows, onCommandRun: () => { asked += 1 } })
    await turn($)
    expect(asked).toBe(1)
    expect(JSON.parse(disk.get(at) ?? '{}').folds.length).toBe(1)
  })

  test('folds whose stretch is gone are let go, and nothing is asked on their account', async ($, on) => {
    resetState()
    const at = '/home/u/.claude/live-compact/state/s1.json'
    const fold = { id: 'f', keys: ['c:gone'], text: 'live-compact-fold', saved: 90_000 }
    const disk = new Map<string, string>([[at, JSON.stringify({ turns: 0, cadence: 9, folds: [fold] })]])
    const asked: string[] = []
    engineUnderTest(on, { disk, tokens: 30_000, onCommandRun: ({ command }) => asked.push(command) })
    await turn($)
    expect(asked).toEqual([])
    expect(JSON.parse(disk.get(at) ?? '{}').folds).toBeUndefined()
  })
})

describe('what the settings and the engine decide', () => {
  /** Whether a turn that ends at this size asks for a cut. */
  const asks = async ($: any, on: any, size: { tokens: number; window: number; threshold?: number }): Promise<boolean> => {
    resetState()
    let asked = 0
    engineUnderTest(on, { ...size, onCommandRun: () => { asked += 1 } })
    await turn($)
    return asked > 0
  }

  test('switched off, the mod does nothing at all', { options: { enabled: false, ingressOffload: true } }, async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    const asked: string[] = []
    engineUnderTest(on, { disk, step: () => ({ prompt: 100_000 }), onCommandRun: ({ command }) => asked.push(command) })
    await start($)
    await step($, 0)
    const long = 'a line\n'.repeat(5_000)
    expect(await arrive($, { id: 'n1', tool: 'Bash', text: long })).toBe(long)
    await turn($)
    expect(asked).toEqual([])
    expect(disk.size).toBe(0)
  })

  test('with folds switched off the cut originals can still be read', { options: { stageFold: false } }, async ($, on) => {
    resetState()
    const tools: string[] = []
    engineUnderTest(on, { onToolRegister: (name) => tools.push(name) })
    await start($)
    expect(tools).toEqual(['live_compact_context'])
    const { messages } = (await rewrite($, conversation())) as { messages: any[] }
    expect(messages[2].toolResults[0].text).toContain('"action":"read"')
    const call = { tool: 'mcp__cc-live-compact__live_compact_context', tool_use_id: 'c', action: 'fold', changes: [{ start_id: 'r0001', text: 'x' }] }
    expect((await $.tool.call(call as never) as { deny?: string }).deny).toContain('turned off')
  })

  test('a start set for a larger window gives way on a smaller one', { options: { minTokens: 200_000 } }, async ($, on) => {
    expect(await asks($, on, { tokens: 120_000, window: 200_000, threshold: 167_000 })).toBe(true)
  })

  test('a start that fits is kept', { options: { minTokens: 130_000 } }, async ($, on) => {
    expect(await asks($, on, { tokens: 120_000, window: 200_000, threshold: 167_000 })).toBe(false)
  })

  test('a subagent gets no previews and no way into the archive', { options: { ingressOffload: true } }, async ($, on) => {
    resetState()
    const disk = new Map<string, string>()
    engineUnderTest(on, { disk, step: () => ({ prompt: 60_000 }) })
    await start($)
    await step($, 0)
    const long = 'a line\n'.repeat(5_000)
    await $.tool.call({ tool: 'Bash', tool_use_id: 'n1', command: 'npm test' } as never)
    expect(await arrive($, { id: 'n1', tool: 'Bash', text: long, agentId: 'a1' })).toBe(long)
    await $.tool.call({ tool: 'Bash', tool_use_id: 'n2', command: 'npm test' } as never)
    expect((await arrive($, { id: 'n2', tool: 'Bash', text: long })).length).toBeLessThan(long.length)
    const call = { tool: 'mcp__cc-live-compact__live_compact_context', tool_use_id: 'c', action: 'find', queries: ['x'] }
    expect((await $.tool.call({ ...call, agentId: 'a1' } as never) as { deny?: string }).deny).toContain('main conversation')
    // One that started from this conversation has its cards, and may open them.
    const opened = (await $.tool.call({ ...call, action: 'read', target: 'n2', agentId: 'a1' } as never)) as { deny?: string }
    expect(JSON.stringify(opened)).toContain('a line')
    expect((await $.tool.call(call as never) as { deny?: string }).deny ?? '').not.toContain('main conversation')
  })

  test('its tool runs unasked, unless a rule or another hook has spoken', async ($, on) => {
    resetState()
    let verdict: Record<string, unknown> = { decision: 'ask' }
    engineUnderTest(on)
    on('tool.check', () => verdict as never)
    const check = () => $.tool.check({ tool: 'mcp__cc-live-compact__live_compact_context', tool_use_id: 'c', action: 'read' } as never)
    expect((await check() as { decision: string }).decision).toBe('allow')
    verdict = { decision: 'deny', reason: 'not here' }
    expect(await check()).toEqual(verdict as never)
    verdict = { decision: 'ask', rule: 'mcp__*' }
    expect(await check()).toEqual(verdict as never)
  })

  test('a large window is worked in past 650,000 tokens when nobody set a ceiling', { options: { turnEndMinGain: 0 } }, async ($, on) => {
    expect(await asks($, on, { tokens: 700_000, window: 1_000_000, threshold: 967_000 })).toBe(true)
  })

  test('a ceiling somebody set holds', { options: { bigGate: 90_000 } }, async ($, on) => {
    expect(await asks($, on, { tokens: 100_000, window: 200_000 })).toBe(false)
  })

  test('without any figure from the engine the mod still works', { options: { turnEndMinGain: 0 } }, async ($, on) => {
    expect(await asks($, on, { tokens: 700_000, window: 0 })).toBe(true)
  })

  test('without any figure from the engine a short conversation is left alone', { options: { turnEndMinGain: 0 } }, async ($, on) => {
    expect(await asks($, on, { tokens: 15_000, window: 0 })).toBe(false)
  })
})
