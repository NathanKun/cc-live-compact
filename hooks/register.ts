import type { EngineInterface, Register } from 'claude-code'
import {
  applyCuts,
  cutTarget,
  distinctTokens,
  isReportRow,
  isTriggerRow,
  lastUserIndex,
  pairingProblem,
  pressureOf,
  rowTokens,
  savedBy,
  selectCuts,
  CADENCE_AFTER_CUT,
  CADENCE_IDLE,
  CHUNK_MIN,
  KEEP_ROUNDS,
  MARKER,
  REPORT_COMMAND,
  POINTER_TOKENS,
  TAKEOVER_MIN_STEPS,
  TAKEOVER_ROOM,
  TAKEOVER_SHARE,
  TURN_END_SHARE,
  type Cut,
  type Limits,
  type Row,
} from './plan'
import { indexRow, repeatedIds, CONTEXT_TOOL_NAME } from './archive'
import { carryRiders, mayBePart, type Wire } from './wire'
import { applyFolds, groupsOf } from './fold'
import {
  archiveOf,
  backUp,
  pairSignature,
  wireOf,
  queueCompact,
  readingOf,
  rowsOf,
  sizesOf,
  type Reading,
  type Sizes,
} from './host'
import { cutBalance, inventoryOf } from './policy'
import {
  afterStep,
  beginTurn,
  cardedCalls,
  offload,
  openSession,
  serve,
  CONTEXT_TOOL_SPEC,
  type Session,
  type SessionHolder,
  type SessionSettings,
} from './session'
import { checkLanding, loadState, refusedOf, saveState, updateState } from './state'
import { reportOf } from './report'

type Options = Readonly<Record<string, string | number | boolean | readonly string[]>>

type Settings = SessionSettings & {
  enabled: boolean
  /** What a plan is held to; the size it starts from is read each time. */
  limits: Omit<Limits, 'urgentTokens'>
  localCut: boolean
  /** Ask for a cut only once it pays for the prompt cache it breaks. */
  economic: boolean
  /** Cut in place of the engine's summary, where that frees enough. */
  takeover: boolean
}

/**
 * When the ask in flight started, or 0 when none is.
 *
 * A plain boolean was the first shape, and it had a failure mode with no way
 * back: `finally` only runs when the await settles, so a host that queues the
 * command instead of running it left the flag up for the life of the process —
 * every later turn returned at the gate, nothing was written, and the mod
 * simply stopped without a trace. A timestamp can go stale on its own.
 */
let busySince = 0

/** How long one ask may hold the process before it is treated as lost. Longer
 * than any compaction measured here, short enough that the next turn can try
 * again rather than wait for a restart. */
export const BUSY_STALE_MS = 120_000

function busyNow(): boolean {
  return busySince !== 0 && Date.now() - busySince < BUSY_STALE_MS
}

/** Back to the start, for a harness that runs many sessions in one process. */
export function resetState(): void {
  busySince = 0
}

/** A setting as a number of at least `least`, or undefined when it holds none. */
function numberIn(options: Options, key: string, least: number): number | undefined {
  const value = options[key]
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN
  return Number.isFinite(parsed) && parsed >= least ? parsed : undefined
}

function numberOption(options: Options, key: string, fallback: number): number {
  return numberIn(options, key, Number.MIN_VALUE) ?? fallback
}

function booleanOption(options: Options, key: string, fallback: boolean): boolean {
  const value = options[key]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

function settingsOf(options: Options): Settings {
  const limits: Settings['limits'] = {
    keepRounds: numberIn(options, 'keepRounds', 0) ?? KEEP_ROUNDS,
    chunkMin: numberOption(options, 'chunkMin', CHUNK_MIN),
    pointerTokens: numberOption(options, 'pointerTokens', POINTER_TOKENS),
    bigGate: numberOption(options, 'bigGate', Number.POSITIVE_INFINITY),
    keepTokens: numberIn(options, 'keepTokens', 0) ?? 0,
    cutFailed: booleanOption(options, 'cutFailed', false),
    minGain: numberIn(options, 'turnEndMinGain', 0),
  }
  const conservatism = options.foldConservatism
  return {
    enabled: booleanOption(options, 'enabled', true),
    limits,
    // Left out or 0, it follows the engine's own count: see `startOf`.
    minTokens: numberIn(options, 'minTokens', Number.MIN_VALUE),
    bigGate: limits.bigGate,
    localCut: booleanOption(options, 'localCut', true),
    economic: options.cutTiming === 'economic',
    takeover: booleanOption(options, 'takeover', true),
    ingressOffload: booleanOption(options, 'ingressOffload', false),
    ingressMinTokens: numberIn(options, 'ingressMinTokens', 0) ?? 0,
    stageFold: booleanOption(options, 'stageFold', true),
    foldConservatism: typeof conservatism === 'string' || typeof conservatism === 'number' ? conservatism : 'standard',
  }
}

/**
 * Consider a cut once a turn is out.
 *
 * Three gates, cheapest first: the host's own reading of the window (stand
 * down below the start and near the count the engine summarizes at), the
 * session's rows when the host answers with them (a turn with nothing old
 * enough to cut is passed over silently), and the cadence on disk.
 *
 * The rows are what keeps the person from reading a `Not compacted · …` line
 * on every turn, so they are consulted whenever they are big enough to be the
 * conversation rather than the tail some hosts answer with.
 *
 * Folds the model wrote during the turn are taken along, and do not wait for
 * the cadence: they were asked for, and until they land the notice was for
 * nothing.
 */
async function attemptCut($: EngineInterface, settings: Settings, session: Session): Promise<void> {
  const { limits } = settings

  const state = await loadState($)
  // Read again when the compaction runs: between the ask and that, another
  // turn may start and be broken off.
  state.unsettled = session.stop === 'max_tokens' ? 'max_tokens' : undefined
  if (busyNow()) {
    await saveState($, state)
    return
  }
  session.store(state)
  state.turns += 1
  // Whatever the last look could not cut is re-read on this one.
  state.blocked = undefined

  const reading = await readingOf($)
  const sizes = session.measure(reading)
  const { gate, start } = sizes
  const previous = state.seen
  // The row counts carry over instead of being rebuilt empty: a turn whose rows
  // could not be read would otherwise erase what the last one measured, and the
  // state file would read as a session that never had any history.
  state.seen = {
    tokens: reading.tokens > 0 ? reading.tokens : undefined,
    window: reading.window,
    gate,
    rows: previous?.rows,
    rowTokens: previous?.rowTokens,
  }

  // The engine has just summarized: what is left is new, and a cut now would
  // break the cache the summary's first request has only just written.
  if (state.resting) {
    state.resting = undefined
    await saveState($, state)
    return
  }
  // A response cut off at its output limit is about to be continued: leave the
  // history it goes on from alone.
  if (state.unsettled) {
    await saveState($, state)
    return
  }

  const folds = state.folds ?? []
  const folding = folds.reduce((total, fold) => total + fold.saved, 0)
  // From `bigGate` on, when the person set one, the summarizer has it — unless
  // folds already written bring the conversation back under it, which is what
  // they were asked for.
  if (reading.tokens > 0 && ((reading.tokens < start && folds.length === 0) || reading.tokens - folding >= limits.bigGate)) {
    await saveState($, state)
    return
  }

  const rows = await rowsOf($)
  let taken = folds.length
  let cuts: readonly Cut[] = []
  if (rows) {
    const total = rows.reduce((sum, row) => sum + rowTokens(row), 0)
    state.seen.rows = rows.length
    state.seen.rowTokens = total
    // A cut cannot repair a history that already breaks tool pairing, and the
    // hook refuses one asked on it. Asking anyway only prints a `Not compacted`
    // line nothing in the mod can fix, so the ask is not made — whatever the
    // rows add up to, and whether or not anything in them would be cut.
    //
    // A break read here is a claim, not a fact. The session's own view replays
    // a message the host preserved past a compaction, so a call can arrive
    // after its own result. Only the list the engine sends says what the API
    // would accept, and only it has what a rewrite must not lose; a host that
    // cannot produce it is never asked for one.
    const wire = await wireOf($, rows)
    const broken = wire ? pairingProblem(wire.rows) : 'the list the engine sends cannot be read'
    if (broken || !wire) {
      state.blocked = broken ?? undefined
      await saveState($, state)
      return
    }
    checkLanding(state, cardedCalls(rows))
    const folded = applyFolds(rows, folds)
    taken = folded.applied.length
    // Written for a stretch that is no longer there, after a rewind for one: it
    // would wait for ever and count as room to come. A list as long as the
    // engine makes them may only have left the stretch out.
    if (mayBePart(rows)) taken = folds.length
    else if (taken < folds.length) {
      state.folds = taken > 0 ? folds.filter((fold) => folded.applied.includes(fold.id)) : undefined
      session.keepFolds(state.folds ?? [])
    }
    // The same rule the compaction hook applies, read from the same numbers.
    // This used to be gated on the rows' own token total while `selectCuts`
    // gates on the engine's count, and the two disagree by the system prompt —
    // 100k of context against 18k of rows on the host this was measured on. A
    // turn could then pass the pre-flight with nothing to cut, make the ask,
    // and read `Not compacted`; once made, the ask cannot be taken back.
    //
    // The plan is computed either way, and recorded either way. It only keeps
    // the ask from being made when the engine gave a reading: without one there
    // is no way to tell a whole history from the tail of one, and standing down
    // on rows that might be a tail would mean never cutting at all. With a
    // reading, an empty plan can only mean the ask prints `Not compacted`.
    const plan = planCuts(settings, folded.rows, {
      tokens: reading.tokens,
      sizes,
      refused: refusedOf(state),
      // Measured at the ask alone: a history rewritten for its folds takes small
      // cuts along free.
      least: limits.minGain ?? Math.round(reading.tokens * TURN_END_SHARE),
      downTo: cutTarget({
        size: reading.tokens || total,
        takeover: false,
        start,
        lost: reasoningIn(reading, rows, wire),
        folded: folds.reduce((sum, fold) => sum + (folded.applied.includes(fold.id) ? fold.saved : 0), 0),
      }),
      wire,
    })
    state.seen.plan = plan.stats
    cuts = plan.cuts
    if (reading.tokens > 0 && plan.cuts.length === 0 && taken === 0) {
      await saveState($, state)
      return
    }

    // Close to the summary there is no more waiting for a cut to pay.
    if (settings.economic && taken === 0 && reading.tokens < (sizes.takeover ? gate : pressureOf(gate, start))) {
      const saved = savedBy(plan.cuts)
      // Every request of this turn carried these results; that is the rent.
      state.rent = (state.rent ?? 0) + saved * Math.max(1, session.turnSteps)
      const first = plan.cuts[0]?.row ?? 0
      state.seen.balance = cutBalance(session.policy, {
        saved,
        suffix: folded.rows.slice(first).reduce((sum, row) => sum + rowTokens(row), 0) - saved,
        tokensAfter: (reading.tokens || total) - saved,
        rent: state.rent,
      })
      if (!state.seen.balance.due) {
        await saveState($, state)
        return
      }
    }
  }

  if (state.turns < state.cadence && taken === 0) {
    await saveState($, state)
    return
  }

  // Originals first. With a full disk or a folder nobody may write to, the ask
  // would come to nothing, this turn and every other, and say so each time.
  if (cuts.length > 0 && taken === 0 && (await backUp($, cuts, await archiveOf($))).length === 0) {
    state.blocked = 'originals could not be kept'
    await saveState($, state)
    return
  }

  state.turns = 0
  await saveState($, state)
  busySince = Date.now()
  try {
    await queueCompact($)
  } finally {
    busySince = 0
  }
}

/** The local cut, as the settings allow it, for a conversation of this size. */
function planCuts(
  settings: Settings,
  rows: readonly Row[],
  now: {
    tokens: number
    sizes: Sizes
    refused: ReadonlySet<string>
    /** What the cuts must free in all to be worth asking for. */
    least?: number
    /** The cut stands in for the engine's summary. */
    takeover?: boolean
    /** The size at which enough has been cut. */
    downTo: number
    wire: Wire
    shadowOf?: (toolUseId: string) => string | undefined
    recall?: string
  },
): ReturnType<typeof selectCuts> {
  const { limits } = settings
  const { sizes, downTo, takeover } = now
  const plan = selectCuts(rows, {
    ...limits,
    urgentTokens: sizes.start,
    // Both callers have measured a known size against it, folds included.
    bigGate: now.tokens > 0 ? Number.POSITIVE_INFINITY : limits.bigGate,
    minGain: now.least ?? 0,
    totalTokens: now.tokens,
    // A cut in place of the summary comes when room is needed. Until then the task
    // at hand keeps what it read; without that cut this is the only one there is.
    guard: !takeover && (sizes.takeover || now.tokens < pressureOf(sizes.gate, sizes.start)),
    // The engine is at its limit, whatever ours say. And in the middle of a turn
    // the newest round is one the model has yet to read.
    downTo,
    ...(takeover
      ? { urgentTokens: 0, bigGate: Number.POSITIVE_INFINITY, keepRounds: Math.max(1, limits.keepRounds), wholeHistory: true }
      : {}),
    unrebuildable: now.wire.locked,
    known: now.wire.known,
    unread: now.wire.unread,
    response: now.wire.response,
    refused: new Set([...now.refused, ...repeatedIds(rows)]),
    shadowOf: now.shadowOf,
    recall: now.recall,
  })
  return settings.localCut ? plan : { ...plan, cuts: [], tokensAfter: plan.tokensBefore }
}

type Outcome =
  | { messages: Row[] }
  /** Asked ahead of time: a rewrite would do, and none was made. */
  | { ready: true }
  /** Why nothing was rewritten; `later` when only the moment was wrong. */
  | { refused: string; later?: boolean }

/** What the conversation holds that the engine's last count did not: the results since. */
function unsentTokens(rows: readonly Row[], unread: ReadonlySet<string>): number {
  const sent = rows.findLastIndex((row) => row.role === 'assistant')
  return rows.reduce((sum, row, index) => {
    if (index > sent) return sum + rowTokens(row)
    // One of several parallel calls may have been answered before the last was filed.
    return row.toolResults?.some((result) => unread.has(result.tool_use_id)) ? sum + rowTokens(row) : sum
  }, 0)
}

/** The reasoning the engine keeps and a rewrite takes away: what its count holds and no row does. */
function reasoningIn(reading: Reading, rows: readonly Row[], wire: Wire): number {
  if (!reading.messages) return 0
  return Math.max(0, reading.messages - (distinctTokens(rows) - unsentTokens(rows, wire.unread)))
}

/**
 * The conversation with its finished results cut and its waiting folds in
 * place, or why it is left as it is.
 *
 * A takeover answers the engine's own compaction, which may come in the middle
 * of a turn. There the choice is not between a cut and the conversation as it
 * was but between a cut and a summary, so the task at hand is open to it, the
 * gate does not apply, and it has to free enough to be worth taking.
 */
async function rewriteHistory(
  $: EngineInterface,
  holder: SessionHolder,
  settings: Settings,
  ask: { messages: unknown; agentId?: string; takeover: boolean; ahead?: boolean; pager: boolean },
): Promise<Outcome> {
  const { limits } = settings
  const { agentId, takeover, pager } = ask
  const rows = ask.messages as readonly Row[]
  const follow = await openSession($, holder, settings)
  const reading = await readingOf($)
  const sizes = follow.measure(reading)
  const state = await loadState($)
  const waiting = agentId === undefined ? (state.folds ?? []) : []

  if (takeover) {
    if (follow.takeoverAt !== undefined && follow.steps - follow.takeoverAt < TAKEOVER_MIN_STEPS) {
      return { refused: 'the last cut did not make room for long' }
    }
  } else {
    // Asked for after a turn that ended well; another may have run since.
    if (state.unsettled) return { refused: `the last turn did not come to an end (${state.unsettled})`, later: true }
    // The stand-down promise, read here as well as at the ask: the hook sees
    // the engine's current reading even when the trigger did not.
    if (reading.tokens > 0) {
      if (reading.tokens < sizes.start && waiting.length === 0) return { refused: 'conversation below minTokens' }
      const folding = waiting.reduce((total, fold) => total + fold.saved, 0)
      if (reading.tokens - folding >= limits.bigGate) return { refused: 'past bigGate, the summarizer has it', later: true }
    }
  }

  // A history that already breaks tool pairing cannot be repaired by a cut,
  // and rewriting it would only bury the reason the session stopped answering.
  // The session's own view replays a preserved message, so a call can arrive
  // after its own result there; when that is all that is wrong, the wire list
  // is still whole and the cut goes ahead.
  const wire = await wireOf($, rows, agentId)
  if (!wire) return { refused: 'the list the engine sends cannot be read' }
  const incoming = pairingProblem(wire.rows)
  if (incoming) return { refused: `the session's history already breaks tool pairing (${incoming})` }
  const replayed = pairingProblem(rows) !== null

  const folded = applyFolds(rows, waiting)
  const foldTokens = waiting.reduce((sum, fold) => sum + (folded.applied.includes(fold.id) ? fold.saved : 0), 0)
  // Ahead of time, the size that counts is the one the engine will act at.
  // And before the first response of a session taken up again there is no count,
  // only the fact that the engine finds the conversation too large.
  const atLeast = ask.ahead || reading.tokens === 0 ? (reading.threshold ?? 0) : 0
  const size = takeover
    ? Math.max((reading.tokens || distinctTokens(rows)) + unsentTokens(rows, wire.unread), atLeast)
    : reading.tokens
  const enough = (cuts: readonly Cut[]): boolean => {
    if (!takeover) return true
    const freed = distinctTokens(rows) - distinctTokens(applyCuts(folded.rows, cuts))
    if (freed < size * TAKEOVER_SHARE) return false
    // Still at the count the engine acts at, the summary would follow at once,
    // and the cut would have been made for nothing.
    return !reading.threshold || size - freed < reading.threshold * TAKEOVER_ROOM
  }

  const archive = await archiveOf($)
  const plan = planCuts(settings, folded.rows, {
    tokens: size,
    sizes,
    refused: refusedOf(state),
    takeover,
    downTo: cutTarget({
      size: size || distinctTokens(rows),
      takeover,
      start: sizes.start,
      threshold: reading.threshold,
      lost: reasoningIn(reading, rows, wire),
      folded: foldTokens,
    }),
    wire,
    // The card names the copy, so a reader that never saw this mod can still
    // open the original instead of re-running a call.
    shadowOf: archive?.pathOf,
    recall: pager ? CONTEXT_TOOL_NAME : undefined,
  })
  if (plan.cuts.length === 0 && folded.applied.length === 0) return { refused: 'nothing finished to cut' }
  if (!enough(plan.cuts)) return { refused: 'cutting would not free enough' }
  if (ask.ahead) return { ready: true }

  const kept = await backUp($, plan.cuts, archive)
  if (kept.length === 0 && folded.applied.length === 0) return { refused: 'originals could not be kept' }
  if (!enough(kept)) return { refused: 'too few originals could be kept' }

  // The `/compact` rows this mod asked for are dropped: they are bookkeeping,
  // not conversation, and one lands on every cut. So are the person's requests
  // for its report, which would be printed again with each rewrite.
  const cut = applyCuts(folded.rows, kept)
  const touched = new Set(kept.flatMap((each) => (cut[each.row]?.toolResults ?? []).map((result) => result.tool_use_id)))
  const checkpoints = folded.replaced.map(({ row, ids }) => ({ row: cut[folded.rows.indexOf(row)] ?? row, ids }))
  const messages = carryRiders(cut, wire, { changed: touched, folded: checkpoints }).filter(
    (row) => !isTriggerRow(row, MARKER) && !isReportRow(row),
  )

  // The list about to be handed back, checked against the same rule the API
  // enforces: a run of cuts that ended in an unanswered call would cost the
  // person the session, not a few tokens, so a cut that cannot be handed back
  // whole is no cut at all.
  //
  // A cut replaces text in place and drops this mod's own rows alone, so the
  // pairs it hands back are the ones it was given. When the break it came in
  // with was the replay's ordering, the same break on the way out is not a
  // new one — the signature proves nothing was added or removed.
  const outgoing = pairingProblem(messages)
  const taken = new Set(folded.replaced.flatMap(({ ids }) => [...ids]))
  if (outgoing && !(replayed && pairSignature(rows, taken) === pairSignature(messages))) {
    return { refused: `rebuilt history would break tool pairing (${outgoing})` }
  }

  if (agentId === undefined) {
    const cutTokens = savedBy(kept)
    const promptAt = lastUserIndex(folded.rows)
    const finished = savedBy(kept.filter((cut) => cut.row < promptAt))
    const inventory = inventoryOf(groupsOf(messages))
    follow.policy.onPruned('done', inventory.completedTokens, finished)
    follow.policy.onPruned('active', inventory.activeTokens, cutTokens - finished)
    // What the engine would have sent next, had nothing been taken out.
    const before = (follow.sent || reading.tokens) + unsentTokens(rows, wire.unread)
    follow.onRewritten({ before, cuts: kept.length, cutTokens, folds: folded.applied.length, foldTokens, takeover })
  }
  // The size before and after goes on disk with the wait for the next ask.
  await updateState($, (latest) => {
    if (agentId === undefined) follow.store(latest)
    latest.cadence = CADENCE_AFTER_CUT
    latest.turns = 0
    latest.cut = { before: rows.length, after: messages.length }
    latest.landing = kept.map((cut) => cut.toolUseId)
    latest.rent = undefined
    latest.folds = undefined
  })

  // No `tokensBefore`/`tokensAfter`: the engine measures the list it is given,
  // and a hook's own figures have been seen to land beside that measure rather
  // than in place of it, which reads as a conversation twice the size.
  return { messages }
}

/**
 * Records that an ask came to nothing, and what the next one has to wait. When
 * only the moment was wrong, the next clean turn asks again and folds wait on.
 */
async function standDown($: EngineInterface, holder: SessionHolder, reason: string, later = false): Promise<{ skip: string }> {
  if (later) {
    await updateState($, (state) => {
      state.turns = state.cadence
    })
    return { skip: `live-compact: ${reason}` }
  }
  await updateState($, (state) => {
    state.cadence = CADENCE_IDLE
    state.turns = 0
    // Folds that found no place are gone from here on; their originals stay.
    state.folds = undefined
  })
  holder.session?.dropFolds()
  return { skip: `live-compact: ${reason}` }
}

type Block = { type: string; [field: string]: unknown }

/** A tool result with its text replaced, or null when it should stay whole. */
async function previewBlock(
  $: EngineInterface,
  session: Session,
  call: { tool: string; input?: Record<string, unknown> },
  block: Block,
): Promise<Block | null> {
  if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') return null
  const parts = Array.isArray(block.content) ? (block.content as { type: string; text?: unknown }[]) : null
  const text = parts
    ? parts.flatMap((part) => (part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])).join('\n')
    : typeof block.content === 'string'
      ? block.content
      : ''
  try {
    const arrival = { ...call, toolUseId: block.tool_use_id, text, isError: block.is_error === true }
    const preview = await offload($, session, arrival)
    if (preview === null) return null
    const rest = parts?.filter((part) => part.type !== 'text') ?? []
    return { ...block, content: [{ type: 'text', text: preview }, ...rest] }
  } catch {
    return null
  }
}

export const register: Register = (on, options) => {
  const settings = settingsOf(options)
  const { limits } = settings
  const holder: SessionHolder = {}
  /** Whether the model can page through an archive in this session. */
  let pager = false
  /** The arguments of calls still running, for the result that comes back. */
  const inputs = new Map<string, Record<string, unknown>>()

  // ── The tool and the command ──────────────────────────────────────────────
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    if (!settings.enabled) return result
    try {
      const { tool } = await $.tool.register(CONTEXT_TOOL_SPEC)
      // Under another name the calls would not reach the hook below, and a
      // preview nobody can open is worse than the output it stands for.
      pager = tool === CONTEXT_TOOL_NAME
    } catch {
      // A host without plugin tools: cuts go on, previews and folds do not.
    }
    try {
      await $.command.register({
        name: REPORT_COMMAND,
        description: 'What Live Compact took out of this conversation, and what that really came to',
        immediate: true,
      })
    } catch {
      // The state file holds the same figures.
    }
    return result
  })

  on('command.run', { command: REPORT_COMMAND }, async ($) => {
    const [state, reading] = await Promise.all([loadState($), readingOf($)])
    const running = await openSession($, holder, settings)
    running.store(state)
    return { text: reportOf(state, { reading, sizes: sizesOf(reading, settings, state.fired), stop: limits.bigGate, settings, pager }) }
  })

  // It reads this mod's own archive and writes nothing else: asking the person
  // each time would only teach the model not to look.
  // A rule or another hook that refuses it still has the last word.
  on('tool.check', { tool: CONTEXT_TOOL_NAME }, async ($, e, next) => {
    const verdict = await next(e)
    return !settings.enabled || verdict.decision === 'deny' || verdict.rule ? verdict : { decision: 'allow' }
  })

  on('tool.call', { tool: CONTEXT_TOOL_NAME }, async ($, e, next) => {
    if (!pager) return next(e)
    const { tool: _tool, tool_use_id: _id, ...input } = e as Record<string, unknown>
    // A subagent that started from this conversation has its cards before it.
    if (e.agentId !== undefined && input.action !== 'read') return { deny: 'Only the main conversation can be searched and folded; reading works here.' }
    return serve($, await openSession($, holder, settings), input)
  })

  // ── Following the conversation ────────────────────────────────────────────
  on('turn.step', async function* ($, e, next) {
    const following = settings.enabled && e.agentId === undefined
    if (following && e.index === 0) {
      try {
        await beginTurn($, await openSession($, holder, settings))
      } catch {
        // Bookkeeping only: the request goes out whatever happens to it.
      }
    }
    const result = yield* next(e)
    if (following) {
      try {
        await afterStep($, await openSession($, holder, settings), { ...result, model: e.model })
      } catch {
        // The same, for the response.
      }
    }
    return result
  })

  on('tool.call', async ($, e, next) => {
    if (!pager || e.agentId !== undefined || e.tool === CONTEXT_TOOL_NAME) return next(e)
    if (settings.ingressOffload && e.tool_use_id) {
      const { tool: _tool, tool_use_id: id, ...input } = e as Record<string, unknown>
      inputs.set(id as string, input)
    }
    const result = await next(e)
    if (result.deny !== undefined || result.isError) return result
    const notice = holder.session?.takeNotice()
    return notice ? { ...result, context: [...(result.context ?? []), notice] } : result
  })

  // ── Long results, before they are first sent ──────────────────────────────
  on('session.append', { door: 'tool-result' }, async ($, e, next) => {
    if (!pager || !settings.ingressOffload || !settings.enabled) return next(e)
    if (e.agentId !== undefined || e.origin.kind !== 'tool') return next(e)
    const { tool } = e.origin
    const follow = await openSession($, holder, settings)
    let changed = false
    const content: typeof e.message.content = []
    for (const block of e.message.content) {
      const id = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
      const input = inputs.get(id)
      inputs.delete(id)
      const preview = await previewBlock($, follow, { tool, input }, block)
      if (preview) changed = true
      content.push(preview ?? block)
    }
    return next(changed ? { ...e, message: { ...e.message, content } } : e)
  })

  // ── The cut ───────────────────────────────────────────────────────────────
  // Two compactions are this mod's to answer: the one it asked for, and the
  // engine's own at its threshold, when cutting frees enough to stand in for
  // the summary. A person's own `/compact` always goes to core, untouched.
  on('session.compact', async ($, e, next) => {
    if (e.trigger === 'manual' && e.instructions === MARKER) {
      // A skip, never `next` and never an error, which the engine would answer
      // by going on itself: the summarizer must not be handed our marker as an
      // instruction to rewrite the conversation with.
      try {
        const outcome = await rewriteHistory($, holder, settings, { ...e, takeover: false, pager })
        if ('messages' in outcome) return { messages: outcome.messages as unknown as typeof e.messages }
        const { refused, later } = 'refused' in outcome ? outcome : { refused: 'nothing was cut', later: false }
        return await standDown($, holder, refused, later)
      } catch (error) {
        return { skip: `live-compact: ${error instanceof Error ? error.message : 'the cut failed'}` }
      }
    }

    if (e.trigger === 'auto' && e.agentId === undefined && settings.enabled) {
      const rows = e.messages as readonly Row[]
      const unsent = rows.slice(rows.findLastIndex((row) => row.role === 'assistant') + 1)
      const reading = await readingOf($)
      const running = await openSession($, holder, settings)
      // The last response counts as well: the engine sees it go out again.
      const sent = reading.tokens && Math.max(reading.tokens, running.sent)
      running.noteFired(reading, sent && sent + unsent.reduce((sum, row) => sum + rowTokens(row), 0))
    }

    const ahead = e.trigger === 'precompute'
    if ((e.trigger === 'auto' || ahead) && e.agentId === undefined && settings.enabled && settings.takeover) {
      try {
        const outcome = await rewriteHistory($, holder, settings, { ...e, takeover: true, ahead, pager })
        // A summary written ahead of time for a takeover to come is paid for and never read.
        if ('ready' in outcome) return { skip: 'live-compact: cutting will be enough' }
        if ('messages' in outcome) return { messages: outcome.messages as unknown as typeof e.messages }
      } catch {
        // The engine has to make room now: whatever went wrong, it still can.
      }
    }

    // Anyone else's compaction is only noted, since it replaces the history the
    // counters and the pending folds speak of.
    const result = await next(e)
    if (settings.enabled && e.agentId === undefined && e.trigger !== 'precompute' && !('skip' in result)) {
      const follow = await openSession($, holder, settings)
      follow.onSummarized()
      // The summarizer read their originals; what the model made of them, and where
      // those can be opened, goes on the list.
      const waiting: Row[] = []
      await updateState($, (state) => {
        for (const { text } of state.folds ?? []) waiting.push({ role: 'user', text })
        follow.store(state)
        state.resting = true
        state.rent = undefined
        state.landing = undefined
        state.misses = undefined
        state.folds = undefined
      })
      const list = indexRow([...(e.messages as readonly Row[]), ...waiting], pager ? CONTEXT_TOOL_NAME : undefined)
      // Right behind the summary: what follows may be a call and its result.
      const at = (result.messages as readonly Row[]).findIndex((row) => row.role === 'user' && !row.toolResults?.length)
      if (list && at >= 0) {
        const messages = [...result.messages]
        messages.splice(at + 1, 0, list as unknown as (typeof messages)[number])
        return { ...result, messages }
      }
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    // A turn that ended on an API error or an interrupt leaves the request that
    // failed still in the history; asking for a compaction right then rewrites
    // a conversation the engine is already unhappy with. Wait for a clean turn.
    const { reason } = e
    if (reason === 'error' || reason === 'aborted') {
      // An ask made before this turn may still be waiting to run.
      if (settings.enabled) await updateState($, (state) => { state.unsettled = reason })
      return next(e)
    }
    inputs.clear()
    if (settings.enabled) await attemptCut($, settings, await openSession($, holder, settings))
    return next(e)
  })
}
