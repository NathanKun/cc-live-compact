// A small stand-in for Claude Code: it keeps the conversation, sends requests,
// runs the scenario's tools and offers every event to the plugin's own hooks.
// The plugin is the real one; only what surrounds it is simulated.
import { estimateTokens, rowTokens, shadowPath, MARKER, PREVIEW_MARK } from '../hooks/plan'
import { PolicyController } from '../hooks/policy'
import { CONTEXT_TOOL_NAME } from '../hooks/archive'
import { register, resetState } from '../hooks/register'
import { explainArrival, explainEnd, explainResults, explainTakeover, gatesOf, ledgerOf } from './explain.js'
import { scenarioFor, textOf } from './scenario.js'

/**
 * What the page bills: USD per million tokens (uncached input, cache read,
 * output), what a cache write costs in input tokens, whether the cache serves
 * everything up to an edit, and the prompt size past which a request costs more.
 * The plugin knows none of this and goes the same way for all three.
 */
const BILLS = {
  'claude-opus-5-6': { rates: [4, 0.2, 20], write: 2 },
  'claude-haiku-5-5': { rates: [0.1, 0.01, 0.5], write: 2, cliff: 100_000, cliffMultiplier: 5 },
  'deepseek-v4.1-flash': { rates: [0.15, 0.003, 0.6], write: 1, prefix: true },
}

/** System prompt and tool descriptions, in tokens: about what was measured here. */
const BASE = 36_000

export const HOSTS = {
  '1m': { label: '100 万窗口（367K 摘要）', window: 1_000_000, threshold: 367_000, sweeps: [21, 22, 7] },
  '200k': { label: '20 万窗口', window: 200_000, threshold: 167_000, sweeps: [7, 8, 4] },
}

const HOME = '/home/you'

/** What the plugin decides on every request, noted as it passes by. */
let onDecision
let controller
const { decide, configure } = PolicyController.prototype
PolicyController.prototype.decide = function (nodes, latest) {
  const before = this.snapshot()
  const decision = decide.call(this, nodes, latest)
  onDecision?.({ decision, ledger: ledgerOf(this, before, decision, latest) })
  return decision
}
PolicyController.prototype.configure = function (config) {
  controller = this
  return configure.call(this, config)
}

function fits(matcher, e) {
  return Object.entries(matcher ?? {}).every(([key, value]) => e?.[key] === value)
}

const weigh = (rows) => rows.reduce((sum, row) => sum + rowTokens(row) + (row.image ? 1_500 : 0), 0)

/**
 * Plays the scenario once.
 * @param options the plugin's settings, on top of its manifest's defaults
 * @param setup `{ host, model, answersNotices }`
 */
export async function simulate(options, setup) {
  resetState()
  controller = undefined
  const host = HOSTS[setup.host]
  const bill = BILLS[setup.model]
  const disk = new Map()
  const hooks = []
  const requests = []
  const turns = []
  let rows = []
  let sent = null
  let serial = 0
  let asked = null

  const handle = (row) => ({ toolUses: [], ...row, handle: row.handle ?? `h${(serial += 1)}` })
  const size = () => BASE + weigh(rows)

  async function fire(event, e, below) {
    const chain = hooks.filter((hook) => hook.event === event && fits(hook.matcher, e))
    const run = (index, passed) => (chain[index] ? chain[index].handler($, passed, (next) => run(index + 1, next)) : below(passed))
    return run(0, e)
  }

  const $ = {
    env: { get: async (name) => (name === 'HOME' ? HOME : undefined) },
    fs: {
      exists: async (path) => disk.has(path),
      read: async (path) => {
        if (!disk.has(path)) throw new Error('ENOENT')
        return disk.get(path)
      },
      write: async (path, text) => void disk.set(path, text),
    },
    session: {
      id: async () => 'demo',
      messages: async (request) => (request?.as === 'api' ? rows.map(wire) : rows),
      usage: async () => ({
        context: { tokens: requests.at(-1)?.prompt, window: host.window, breakdown: { autoCompactThreshold: host.threshold } },
      }),
    },
    tool: { register: async (spec) => ({ tool: `mcp__cc-live-compact__${spec.name}` }) },
    command: {
      register: async () => ({}),
      run: async ({ command, args }) => {
        rows = [...rows, handle({ role: 'user', text: `<command-name>/${command}</command-name><command-args>${args}</command-args>` })]
        asked = { before: rows }
        const answer = await fire('session.compact', { trigger: 'manual', instructions: args, messages: rows }, () => ({ skip: 'core' }))
        asked.skip = answer.skip
        if (answer.messages) rows = answer.messages.map(handle)
        asked.after = rows
      },
    },
    clock: { after: () => undefined },
  }
  /** A row as the engine sends it. */
  const wire = (row) => ({
    role: row.role,
    content: [
      ...(row.toolResults ?? []).map((result) => ({
        type: 'tool_result',
        tool_use_id: result.tool_use_id,
        content: [{ type: 'text', text: result.text }, ...(row.image ? [{ type: 'image' }] : [])],
      })),
      ...(row.text ? [{ type: 'text', text: row.text }] : []),
      ...(row.toolUses ?? []).map((use) => ({ type: 'tool_use', id: use.tool_use_id, name: use.tool, input: use.input })),
    ],
  })

  /** One request: how much of it the provider's cache serves, and its price. */
  function send(output) {
    const prompt = size()
    let cached = 0
    if (sent) {
      let same = 0
      while (same < sent.rows.length && sent.rows[same] === rows[same]) same += 1
      if (same === sent.rows.length) cached = sent.prompt
      // Measured on this host: after an edit Claude's cache serves the system
      // prompt alone. Prefix caches serve everything up to the edit.
      else cached = BASE + (bill.prefix ? weigh(rows.slice(0, same)) : 0)
    }
    const [input, read, out] = bill.rates
    const cliff = prompt > (bill.cliff ?? Number.POSITIVE_INFINITY) ? bill.cliffMultiplier : 1
    const uncached = prompt - cached
    const rewritten = sent && cached < sent.prompt ? uncached : 0
    const request = {
      turn: turns.length,
      prompt,
      cached,
      uncached,
      rewritten,
      cost: (cliff * (uncached * input * bill.write + cached * read + output * out)) / 1e6,
    }
    sent = { rows: [...rows], prompt }
    requests.push(request)
    return request
  }

  /** Requests answered when the plugin last stood in for the summary. */
  let tookOverAt = Number.NEGATIVE_INFINITY

  /** The engine's own compaction, once the prompt reaches its threshold. */
  async function summarize(record) {
    const before = size()
    const summary = handle({ role: 'user', text: `This session is being continued from a previous conversation. ${textOf('web', 9_000)}` })
    let core = false
    const facts = { options: settings, host, rows, folds: stateNow().folds ?? [], tokens: requests.at(-1).prompt, since: requests.length - tookOverAt, threshold: host.threshold, shadowOf: (id) => shadowPath(HOME, 'demo', id), recall: CONTEXT_TOOL_NAME }
    const { messages } = await fire('session.compact', { trigger: 'auto', messages: rows }, () => {
      core = true
      return { messages: [summary] }
    })
    const verdict = explainTakeover({ ...facts, after: core ? null : messages })
    rows = messages.map(handle)
    record.compactions.push({ before, after: size(), step: record.steps.length, ...verdict })
    tookOverAt = core ? Number.NEGATIVE_INFINITY : requests.length
    if (!core) return
    const [, read, out] = bill.rates
    requests.at(-1).cost += (before * read + 9_000 * out) / 1e6
  }

  async function respond(record, { say = '', calls = [], stop }) {
    if (size() >= host.threshold) await summarize(record)
    const uses = calls.map((call) => ({ tool_use_id: call.id, tool: call.tool, input: call.input }))
    const request = send(estimateTokens(say) + estimateTokens(JSON.stringify(uses)))
    rows = [...rows, handle({ role: 'assistant', text: say, toolUses: uses })]
    const step = { request: requests.length - 1, prompt: request.prompt, calls: [] }
    record.steps.push(step)
    onDecision = (seen) => Object.assign(step, seen)
    const usage = { input_tokens: 0, cache_creation_input_tokens: request.uncached, cache_read_input_tokens: request.cached, model: setup.model }
    const event = { turnId: `t${turns.length}`, index: record.steps.length - 1, model: setup.model }
    const result = { answer: say, toolUses: uses.map((use) => ({ name: use.tool, input: use.input })), stopReason: stop ?? 'tool_use', usage }
    const [watch] = hooks.filter((hook) => hook.event === 'turn.step')
    // eslint-disable-next-line require-yield
    const stream = watch.handler($, event, async function* () { return result })
    while (!(await stream.next()).done);
    onDecision = undefined
    return step
  }

  /** Runs one call and files its result, as the host does. */
  async function run(step, call) {
    const event = { tool: call.tool, tool_use_id: call.id, ...call.input }
    const answer = await fire('tool.call', event, () => ({ result: call.text, isError: call.isError }))
    const text = answer.deny ?? answer.result
    const isError = call.isError === true || answer.deny !== undefined
    const facts = { ...call, text, isError }
    const why = explainArrival(facts, { options: settings, controller, latest: requests.at(-1).prompt })
    const block = { type: 'tool_result', tool_use_id: call.id, content: [{ type: 'text', text }, ...(call.image ? [{ type: 'image' }] : [])], is_error: isError }
    const filed = await fire('session.append', { door: 'tool-result', origin: { kind: 'tool', tool: call.tool }, message: { role: 'user', content: [block] } }, (e) => e)
    const shown = filed.message.content[0].content[0].text
    const previewed = shown.includes(`${PREVIEW_MARK}${call.id}]`)
    if (previewed !== why.previewed) throw new Error(`explanation disagrees on arrival of ${call.title}: ${why.reason}`)
    rows = [...rows, handle({ role: 'user', text: '', toolResults: [{ tool_use_id: call.id, text: shown, isError }], image: call.image })]
    step.calls.push({ id: call.id, tool: call.tool, title: call.title, isError, image: call.image === true, tokens: estimateTokens(text), kept: estimateTokens(shown), ...why, shown: shown.slice(0, 2_600) })
    return (answer.context ?? []).join('\n')
  }

  const settings = { ...setup.defaults, ...options }
  register((event, matcher, handler) => {
    hooks.push(typeof matcher === 'function' ? { event, handler: matcher } : { event, matcher, handler })
  }, settings)
  await fire('session.start', { cwd: '/work' }, (e) => e)

  const names = new Map()
  let calls = 0
  const prepare = (call) => {
    calls += 1
    const id = `call-${String(calls).padStart(3, '0')}`
    if (call.name) names.set(call.name, id)
    const { file_path, command, pattern, url, query } = call.input
    return { ...call, id, title: file_path ?? command ?? pattern ?? url ?? query ?? '', text: textOf(call.kind, call.tokens, calls) }
  }
  const stateNow = () => JSON.parse(disk.get(`${HOME}/.claude/live-compact/state/demo.json`) ?? '{"turns":0,"cadence":1}')

  for (const [index, scripted] of scenarioFor(host).entries()) {
    const record = { index, ask: scripted.ask, end: scripted.end ?? 'answer', steps: [], notices: [], compactions: [], from: requests.length }
    rows = [...rows, handle({ role: 'user', text: scripted.ask })]
    for (const planned of scripted.steps) {
      let step
      let notice = ''
      if (planned.recall) {
        const id = names.get(planned.recall)
        // Nothing to look up when the output had arrived whole.
        if (!rows.some((row) => row.toolResults?.some((result) => result.text.includes(`${PREVIEW_MARK}${id}]`)))) continue
        const input = { action: 'read', target: id, query: planned.query, limit: 20 }
        calls += 1
        const call = { id: `call-${String(calls).padStart(3, '0')}`, tool: CONTEXT_TOOL_NAME, input, title: `读回 ${id}，只看含 ${planned.query} 的行` }
        step = await respond(record, { calls: [call] })
        notice = await run(step, call)
      } else {
        const ready = planned.calls.map(prepare)
        step = await respond(record, { calls: ready })
        for (const call of ready) notice += await run(step, call)
      }
      if (!notice) continue
      rows = [...rows, handle({ role: 'user', text: `<system-reminder>${notice}</system-reminder>` })]
      const ranges = [...notice.matchAll(/^- ([rx]\d+)(?:\.\.([rx]\d+))? \((\d+) tokens/gm)].map(([, first, last]) => ({ first, last: last ?? first }))
      const answered = setup.answersNotices && !scripted.ignoresNotices
      // A notice is written when a response comes in and travels with the next
      // result, so what it says is as old as the step that asked for it.
      const from = record.steps.findLastIndex((one) => one.decision?.notify)
      if (from < 0) throw new Error('a notice arrived that no decision asked for')
      const { decision, ledger } = record.steps[from]
      const stale = record.steps.slice(from).some((one) => one.calls.some((call) => call.shown.startsWith('Accepted ')))
      record.notices.push({ step: record.steps.length - 1, text: notice, ranges: ranges.length, answered, mode: decision.mode, ledger })
      if (stale) throw new Error('a notice listed ranges that had just been folded')
      if (!answered) continue
      const changes = ranges.map(({ first, last }) => ({ start_id: first, end_id: last, text: `这一段已完成：读过的文件都已按新接口改好，类型检查通过；没有遗留失败。需要细节时按目录回查原文。（${first}–${last}）` }))
      calls += 1
      const fold = { id: `call-${String(calls).padStart(3, '0')}`, tool: CONTEXT_TOOL_NAME, input: { action: 'fold', changes }, title: `折叠 ${changes.length} 段` }
      const folding = await respond(record, { calls: [fold] })
      await run(folding, fold)
    }
    if (record.end !== 'aborted') {
      await respond(record, { say: textOf('web', record.end === 'max_tokens' ? 2_000 : 350, index), stop: record.end === 'max_tokens' ? 'max_tokens' : 'end_turn' })
    }

    // ── The turn is out: this is where the plugin decides ──
    const before = stateNow()
    const atEnd = rows
    asked = null
    await fire('turn.complete', { reason: record.end === 'aborted' ? 'aborted' : 'answer', turnId: `t${index}` }, () => ({}))
    const after = stateNow()
    const context = { options: settings, host, rows: atEnd, before, after, tokens: requests.at(-1).prompt, end: record.end, asked, shadowOf: (id) => shadowPath(HOME, 'demo', id), recall: CONTEXT_TOOL_NAME }
    record.ending = explainEnd(context)
    record.results = explainResults(context, record.ending)
    record.tokens = { end: requests.at(-1).prompt, next: size() }
    record.to = requests.length - 1
    turns.push(record)
  }
  const last = stateNow()
  return { turns, requests, totals: last.totals, cost: requests.reduce((sum, request) => sum + request.cost, 0), host, gates: gatesOf(host, settings) }
}
