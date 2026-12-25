import type { EngineInterface } from 'claude-code'
import { isCard, shadowName, type Row } from './plan'
import { openArchive, parseTarget, renderPage, CONTEXT_TOOL, CONTEXT_TOOL_NAME } from './archive'
import { filesOf, findGroups, groupsOf, offerFold, planFolds, FoldRefusal, FOLD_CHANGES_MAX, type FoldPlan, type Grant, type PendingFold } from './fold'
import { archiveOf, keepFold, keepOriginal, readFile, readingOf, rowsOf, sessionIdOf, sizesOf, wireOf, type Fired, type Reading, type Sizes } from './host'
import { lockedCalls } from './wire'
import { previewOf, touchesArchive } from './ingress'
import { conservatismOf, PolicyController, type Conservatism, type PolicyConfig } from './policy'
import { loadState, updateState, NO_TOTALS, type State, type Totals } from './state'

export type SessionSettings = {
  /** Unset, it follows the count the engine summarizes at: see `sizesOf`. */
  minTokens?: number
  bigGate: number
  /** Whether a cut may stand in for the engine's summary. */
  takeover: boolean
  ingressOffload: boolean
  ingressMinTokens: number
  stageFold: boolean
  foldConservatism: string | number
}

/** The tool as the model sees it. */
export const CONTEXT_TOOL_SPEC = {
  name: CONTEXT_TOOL,
  description:
    'Reads what Live Compact moved out of this conversation, and folds finished stages of it. ' +
    'action "read" returns numbered lines of an archived original: target is the call id on a card or preview, "fold:<id>", "fold:<id>:catalog" or "fold:index", with offset, limit and query to pick lines. ' +
    'action "find" looks for literal texts in finished groups. ' +
    `action "fold" replaces 1–${FOLD_CHANGES_MAX} finished ranges with summaries you write; use it ONLY in answer to a <live_compact_notice>.`,
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['read', 'find', 'fold'] },
      target: { type: 'string', description: 'read: what to open, optionally with a line span such as #L40-L90' },
      offset: { type: 'integer', minimum: 1, description: 'read: first line' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'read: most lines, 160 by default' },
      column: { type: 'integer', minimum: 0, description: 'read: where to go on inside a very long line' },
      query: { type: 'string', maxLength: 512, description: 'read: only lines containing this literal text' },
      queries: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'find: literal texts' },
      changes: {
        type: 'array',
        minItems: 1,
        maxItems: FOLD_CHANGES_MAX,
        description: 'fold: ranges listed in the notice and the summary that replaces each',
        items: {
          type: 'object',
          properties: { start_id: { type: 'string' }, end_id: { type: 'string' }, text: { type: 'string' } },
          required: ['start_id', 'text'],
        },
      },
    },
    required: ['action'],
  },
  // Behind ToolSearch the model would need a trip to learn how to read a card.
  isDeferred: false,
}

/** The notices one turn may carry: each stays in the history it is meant to shorten. */
const NOTICES_PER_TURN = 2

/** Anthropic's one-hour cache, which is what this host writes, in milliseconds. */
const CACHE_LIFETIME_MS = 3_600_000

/** How many files a session remembers having touched. */
const FILES_MAX = 1_024

/** One response of the main conversation, as far as this mod reads it. */
export type Step = {
  model: string
  stopReason: string | null
  toolUses: readonly { name: string; input: unknown }[]
  usage: {
    input_tokens?: number | null
    output_tokens?: number | null
    cache_read_input_tokens?: number | null
    cache_creation_input_tokens?: number | null
    model?: string
  } | null
}

export type ToolAnswer = { result: string } | { deny: string }

/**
 * What the mod follows between one hook and the next: how large the prompt is,
 * what the policy has learned, which fold is on offer. What must outlive the
 * process is copied into the state file at the end of every turn.
 */
export class Session {
  readonly id: string
  readonly policy: PolicyController
  totals: Totals
  /** The prompt of the last request, in tokens. */
  latest = 0
  /** The same with the response to it: what the next request would carry on. */
  sent = 0
  /** Requests answered in this turn, and in this process. */
  turnSteps = 0
  steps = 0
  /** Why the last response ended. */
  stop: string | null = null
  /** The response after which the mod last stood in for the engine's summary. */
  takeoverAt?: number
  /** Where it stands against what the engine does by itself. */
  at: Sizes
  private fired?: Fired
  private watch?: number
  private sizes?: State['sizes']
  private model?: string
  private lastRequestAt?: number
  readonly settings: SessionSettings
  readonly conservatism: Conservatism

  grant?: Grant
  private notice?: string
  private notices = 0
  /** Groups with an accepted fold, and what those folds will take off. */
  readonly folded = new Set<string>()
  foldedTokens = 0

  /** Outputs archived on arrival, by call, with the step they arrived at. */
  readonly offloads = new Map<string, number>()
  private files = new Map<string, number>()

  /** Submissions turned down: in this turn, and in a row. */
  private refusals = { turn: 0, row: 0, pausedForTurn: false, until: 0 }

  constructor(id: string, state: State, settings: SessionSettings) {
    this.id = id
    this.settings = settings
    this.fired = state.fired
    this.at = this.measure({ tokens: 0, window: 0, threshold: null })
    this.conservatism = conservatismOf(settings.foldConservatism)
    this.model = state.model
    this.lastRequestAt = state.lastRequestAt
    this.watch = state.watch
    this.sizes = state.sizes
    this.totals = { ...(state.totals ?? NO_TOTALS) }
    this.policy = new PolicyController(this.room)
    this.policy.restore(state.policy)
    this.keepFolds(state.folds ?? [])
  }

  /**
   * How far the conversation may grow. Folding is a matter of now or never at the
   * engine's own line, where a cut in place of the summary applies the waiting
   * folds as well; without that cut they only land below the gate.
   */
  private get room(): PolicyConfig {
    return {
      usableWindow: this.at.takeover ? this.at.limit : this.at.gate,
      earlyFrom: this.at.gate,
      lambda: this.conservatism.lambda,
    }
  }

  /** Takes in what the engine says of its sizes, and returns what follows from it. */
  measure(reading: Reading): Sizes {
    this.at = sizesOf(reading, this.settings, this.fired)
    return this.at
  }

  /**
   * The engine is about to summarize at this size. Where that is well short of the
   * count it reports, the size is what the rest of the session goes by.
   */
  noteFired(reading: Reading, size: number): void {
    const reported = reading.threshold
    if (!reported || size <= 0) return
    if (size >= reported * FIRED_SHORT) {
      this.fired = undefined
      return
    }
    // A single large result can carry a conversation far past the line, so of
    // several sizes the smallest is nearest to it.
    const before = this.fired?.reported === reported ? this.fired.at : Number.POSITIVE_INFINITY
    this.fired = { at: Math.min(size, before), reported }
  }

  /** Copies what a later process needs into the state about to be saved. */
  store(state: State): void {
    state.policy = this.policy.snapshot()
    state.totals = { ...this.totals }
    state.model = this.model
    state.lastRequestAt = this.lastRequestAt
    state.watch = this.watch
    state.sizes = this.sizes
    state.fired = this.fired
  }

  // ── Following the conversation ────────────────────────────────────────────

  /** Starts counting anew: a grant and a pause belong to one turn. */
  startTurn(): void {
    this.turnSteps = 0
    this.notices = 0
    this.grant = undefined
    this.notice = undefined
    this.files.clear()
    this.refusals.turn = 0
    this.refusals.pausedForTurn = false
    this.settleOffloads(true)
    this.policy.onUserTurn()
  }

  /** Takes in one response: the prompt it answered, how it was sent and how long it ran. */
  follow(model: string, prompt: number, uncached: number, output: number): void {
    const now = Date.now()
    this.policy.configure(this.room)

    // Another model counts tokens its own way and has a cache of its own, so
    // the two requests around the rewrite could not be compared.
    if (this.watch !== undefined && this.model === model) {
      this.sizes = { before: this.watch, after: prompt }
      this.totals.compared += 1
      this.totals.shrunk += this.watch - prompt
      // A cache that had expired anyway was not broken by the cut.
      if (this.lastRequestAt === undefined || now - this.lastRequestAt <= CACHE_LIFETIME_MS) {
        this.totals.measured += 1
        this.totals.rewritten += uncached
      }
    }
    this.watch = undefined
    this.model = model
    this.lastRequestAt = now
    this.latest = prompt
    this.sent = prompt + output
    this.steps += 1
    this.turnSteps += 1
  }

  /** Learns how long things stay in use from what the model comes back to. */
  noteUse(use: { name: string; input: unknown }): void {
    if (use.name === CONTEXT_TOOL_NAME) return
    const input = use.input as Record<string, unknown> | undefined
    if (touchesArchive(input)) {
      const text = JSON.stringify(input)
      for (const id of [...this.offloads.keys()]) if (text.includes(shadowName(id))) this.noteReread(id)
      return
    }
    for (const file of filesOf(input)) {
      const before = this.files.get(file)
      if (before !== undefined) this.policy.estimators.observeReuse(this.steps - before)
      this.files.delete(file)
      const oldest = this.files.size >= FILES_MAX ? this.files.keys().next().value : undefined
      if (oldest !== undefined) this.files.delete(oldest)
      this.files.set(file, this.steps)
    }
  }

  noteReread(id: string): void {
    if (this.offloads.delete(id)) this.policy.estimators.observeOffload(true)
  }

  /** Counts an archived output nobody came back to as one that was not needed. */
  settleOffloads(all: boolean): void {
    for (const [id, step] of [...this.offloads]) {
      if (!all && this.steps - step < this.policy.estimators.tau) continue
      this.offloads.delete(id)
      this.policy.estimators.observeOffload(false)
    }
  }

  /** The conversation was cut or folded; the next request shows what that came to. */
  onRewritten(change: {
    before: number
    cuts: number
    cutTokens: number
    folds: number
    foldTokens: number
    takeover: boolean
  }): void {
    if (change.takeover) {
      this.takeoverAt = this.steps
      this.totals.takeovers += 1
    }
    this.totals.cuts += change.cuts
    this.totals.cutTokens += change.cutTokens
    this.totals.folds += change.folds
    this.totals.foldTokens += change.foldTokens
    this.latest = Math.max(0, this.latest - change.cutTokens - change.foldTokens)
    this.watch = change.before || undefined
    // In the middle of a turn the model may be answering a notice it has read:
    // what that listed is known by its calls, so it can still be folded.
    const read = change.takeover && this.notice === undefined ? this.grant : undefined
    this.dropFolds()
    this.grant = read
  }

  /** The engine summarized the conversation: nothing offered or kept out of it still stands. */
  onSummarized(): void {
    this.policy.onNative()
    this.latest = 0
    this.sent = 0
    this.watch = undefined
    this.takeoverAt = undefined
    this.offloads.clear()
    this.refusals = { turn: 0, row: 0, pausedForTurn: false, until: 0 }
    this.dropFolds()
  }

  /** Goes on with these folds alone: the others found their stretch gone. */
  keepFolds(folds: readonly PendingFold[]): void {
    this.dropFolds()
    for (const fold of folds) {
      for (const key of fold.keys) this.folded.add(key)
      this.foldedTokens += fold.saved
    }
  }

  /** Forgets every fold on offer or waiting, so their groups can be offered again. */
  dropFolds(): void {
    this.folded.clear()
    this.foldedTokens = 0
    this.grant = undefined
    this.notice = undefined
  }

  // ── Folding a stage ───────────────────────────────────────────────────────

  get paused(): boolean {
    return this.refusals.pausedForTurn || this.steps < this.refusals.until
  }

  /** Whether another offer may be made in this turn. */
  get mayOffer(): boolean {
    return !this.paused && this.notices < NOTICES_PER_TURN
  }

  offer(grant: Grant): void {
    this.grant = grant
    this.notice = grant.notice
    this.notices += 1
  }

  /** Counts folds that were accepted; they take effect when the turn ends. */
  accept(plans: readonly FoldPlan[]): number {
    let saved = 0
    for (const { pending, observation } of plans) {
      for (const key of pending.keys) this.folded.add(key)
      saved += pending.saved
      this.policy.onFolded(observation)
    }
    this.foldedTokens += saved
    this.refusals.turn = 0
    this.refusals.row = 0
    this.withdrawNotice()
    return saved
  }

  /**
   * Takes back an offer that has not gone out. It was written before the folds
   * just accepted and still lists their ranges, so answering it could only be
   * refused. The grant stays: what is left of it may still be folded.
   */
  private withdrawNotice(): void {
    if (this.notice === undefined) return
    this.notice = undefined
    this.notices -= 1
  }

  /** The archive would not take a fold: leave it for a while. */
  pause(): void {
    this.refusals.pausedForTurn = true
    this.refusals.until = this.steps + 12
  }

  /** The notice waiting for a tool result to travel with, once. */
  takeNotice(): string | undefined {
    const { notice } = this
    this.notice = undefined
    return notice
  }

  /**
   * Counts a submission that was turned down. A model that keeps failing at it
   * spends more on trying than a fold would save, so after two in one turn, or
   * three in a row, it is not asked again for a while.
   */
  refuse(): void {
    const wasPaused = this.paused
    this.refusals.turn += 1
    this.refusals.row += 1
    if (wasPaused || (this.refusals.turn < 2 && this.refusals.row < 3)) return
    this.refusals.pausedForTurn = true
    if (this.refusals.row >= 3) this.refusals.until = this.steps + Math.min(32, 8 * (this.refusals.row - 1))
    this.grant = undefined
    this.notice = undefined
  }
}

// The host follows `$` from hook to function and accepts it nowhere else, so
// whatever talks to the engine is a function here and not a method above.

/** Fired from this share of the reported count on, the engine did what it said. */
const FIRED_SHORT = 0.97

/** Where the hooks keep the session they are in. */
export type SessionHolder = { session?: Session }

/** The session a hook runs in, loaded from disk the first time it is met. */
export async function openSession(
  $: EngineInterface,
  holder: SessionHolder,
  settings: SessionSettings,
): Promise<Session> {
  const id = await sessionIdOf($)
  if (holder.session?.id !== id) holder.session = new Session(id, await loadState($), settings)
  return holder.session
}

export async function beginTurn($: EngineInterface, session: Session): Promise<void> {
  session.startTurn()
  // The sizes only move when the model or a setting does: once a turn is enough.
  session.measure(await readingOf($))
}

/** Reads one response, and offers a fold when the policy finds it worth one. */
export async function afterStep($: EngineInterface, session: Session, step: Step): Promise<void> {
  session.stop = step.stopReason
  const { usage } = step
  const count = (value: number | null | undefined): number => (typeof value === 'number' && value > 0 ? value : 0)
  const uncached = count(usage?.input_tokens) + count(usage?.cache_creation_input_tokens)
  const prompt = uncached + count(usage?.cache_read_input_tokens)
  if (prompt === 0) return
  session.follow(usage?.model || step.model, prompt, uncached, count(usage?.output_tokens))
  for (const use of step.toolUses) session.noteUse(use)
  session.settleOffloads(false)

  if (!session.settings.stageFold || step.stopReason !== 'tool_use' || prompt < session.at.foldsFrom) return
  // A response that answers the last offer is not made another: the calls beside
  // it may finish first, and would carry the ranges it is just folding.
  const answering = step.toolUses.some(
    ({ name, input }) => name === CONTEXT_TOOL_NAME && (input as { action?: unknown } | null)?.action === 'fold',
  )
  await considerFold($, session, answering)
}

async function considerFold($: EngineInterface, session: Session, answering: boolean): Promise<void> {
  const rows = await rowsOf($)
  if (!rows) return
  const latest = Math.max(0, session.latest - session.foldedTokens)
  const groups = groupsOf(rows, { folded: session.folded })
  // Asked on every step, offered or not: this is also where rent accrues.
  const decision = session.policy.decide(groups, latest)
  if (!decision.notify || answering || !session.mayOffer) return
  // What a result holds besides its text is only in the wire list, a much
  // larger read, so it is made when there is something to offer.
  const wire = await wireOf($, rows)
  if (!wire) return
  const locked = lockedCalls(rows, wire)
  const grant = offerFold(locked.size > 0 ? groupsOf(rows, { folded: session.folded, locked }) : groups, decision, {
    headroom: session.at.limit - latest,
    summarizes: session.at.summarizes,
    fidelity: session.conservatism.fidelity,
  })
  if (grant) session.offer(grant)
}

/** The preview that takes a result's place, once its original is safe; null to leave it. */
export async function offload(
  $: EngineInterface,
  session: Session,
  result: { tool: string; toolUseId: string; text: string; isError: boolean; input?: Record<string, unknown> },
): Promise<string | null> {
  const archive = await archiveOf($)
  if (!archive) return null
  const { estimators } = session.policy
  const path = archive.pathOf(result.toolUseId)
  const preview = previewOf(
    { ...result, path },
    {
      latest: session.latest,
      carrySteps: Math.round(estimators.tau),
      rereadChance: estimators.rereadChance(),
      minTokens: session.settings.ingressMinTokens,
    },
  )
  if (!preview || !(await keepOriginal($, path, result))) return null
  session.offloads.set(result.toolUseId, session.steps)
  session.totals.previews += 1
  session.totals.previewTokens += preview.saved
  return preview.text
}

/** Answers a call of `live_compact_context`. */
export async function serve($: EngineInterface, session: Session, input: Record<string, unknown>): Promise<ToolAnswer> {
  if (input.action === 'read') return readArchived($, session, input)
  if (input.action === 'find') return findIn($, session, input)
  if (input.action === 'fold') return foldRanges($, session, input)
  return { deny: 'Unknown action; use "read", "find" or "fold".' }
}

async function readArchived($: EngineInterface, session: Session, input: Record<string, unknown>): Promise<ToolAnswer> {
  const target = parseTarget(input.target)
  if (!target) return { deny: 'target must be a call id, "fold:<id>", "fold:<id>:catalog" or "fold:index", optionally with #L1-L20.' }
  const archive = await archiveOf($)
  const text = archive
    ? await openArchive(target.key, {
        rows: (await rowsOf($)) ?? [],
        root: archive.root,
        folder: archive.folder,
        read: (path) => readFile($, path),
      })
    : null
  if (text === null) return { deny: `No readable archive "${target.key}" belongs to this conversation.` }

  if (target.key !== 'fold:index') {
    session.totals.recalls += 1
    if (session.offloads.has(target.key)) session.noteReread(target.key)
    else session.policy.estimators.observeReuse(session.policy.estimators.tau, true)
  }
  const whole = (value: unknown): number | undefined => {
    const parsed = typeof value === 'string' ? Number(value) : value
    return typeof parsed === 'number' && Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined
  }
  return {
    result: renderPage(text, {
      target,
      offset: whole(input.offset),
      limit: whole(input.limit),
      column: whole(input.column),
      query: typeof input.query === 'string' && input.query ? input.query : undefined,
    }),
  }
}

async function findIn($: EngineInterface, session: Session, input: Record<string, unknown>): Promise<ToolAnswer> {
  const { queries } = input
  const valid =
    Array.isArray(queries) &&
    queries.length > 0 &&
    queries.length <= 8 &&
    queries.every((query): query is string => typeof query === 'string' && query.trim() !== '' && query.length <= 512)
  if (!valid) return { deny: 'queries must hold 1–8 literal texts.' }
  const rows = (await rowsOf($)) ?? []
  const matches = findGroups(rows, groupsOf(rows, { folded: session.folded }), queries, session.grant)
  return {
    result:
      matches.map((match) => `${match.id} (${match.tokens} tokens): ${match.cue}`).join('\n') ||
      'No finished group contains any of these.',
  }
}

/** One at a time: calls made side by side would each answer the same notice. */
function foldRanges($: EngineInterface, session: Session, input: Record<string, unknown>): Promise<ToolAnswer> {
  const answer = folding.then(() => foldNow($, session, input))
  folding = answer.catch(() => undefined)
  return answer
}

let folding: Promise<unknown> = Promise.resolve()

async function foldNow($: EngineInterface, session: Session, input: Record<string, unknown>): Promise<ToolAnswer> {
  if (!session.settings.stageFold) return { deny: 'Folding is turned off.' }
  if (session.paused) {
    session.refuse()
    return { deny: 'Folding is paused after repeated refusals. Do not retry it; carry on with the task.' }
  }
  try {
    const archive = await archiveOf($)
    const rows = await rowsOf($)
    const wire = rows && (await wireOf($, rows))
    if (!archive || !rows || !wire) throw new FoldRefusal('The conversation cannot be read or archived here.')
    const groups = groupsOf(rows, { folded: session.folded, locked: lockedCalls(rows, wire) })
    const plans = planFolds({
      rows,
      groups,
      grant: session.grant,
      changes: input.changes,
      folder: archive.folder,
      folded: session.folded,
      riders: wire.riders,
    })
    for (const plan of plans) {
      if (!(await keepFold($, plan.path, plan.record))) {
        session.pause()
        throw new FoldRefusal('The originals could not be archived, so nothing was folded.')
      }
    }
    await updateState($, (state) => {
      state.folds = [...(state.folds ?? []), ...plans.map((plan) => plan.pending)]
    })
    const saved = session.accept(plans)
    const names = plans.map((plan) => `fold:${plan.pending.id}`).join(', ')
    return {
      result: `Accepted ${plans.length} fold${plans.length > 1 ? 's' : ''}, ~${saved} tokens less once this turn ends (${names}). The originals stay readable. Carry on with the task; do not repeat the summary.`,
    }
  } catch (error) {
    if (!(error instanceof FoldRefusal)) throw error
    session.refuse()
    return { deny: `Not folded: ${error.message}` }
  }
}

/** Which calls in the history now read as a card, and which hold their result. */
export function cardedCalls(rows: readonly Row[]): Map<string, boolean> {
  const calls = new Map<string, boolean>()
  for (const row of rows) for (const result of row.toolResults ?? []) calls.set(result.tool_use_id, isCard(result.text, result.tool_use_id))
  return calls
}
