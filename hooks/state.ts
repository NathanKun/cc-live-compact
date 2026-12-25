import type { EngineInterface } from 'claude-code'
import { CADENCE_FIRST, type PlanStats } from './plan'
import { homeOf, sessionIdOf, type Fired } from './host'
import type { PendingFold } from './fold'
import type { CutBalance, PolicySnapshot } from './policy'

/**
 * What the last turn read, kept beside the counters so a later look can say
 * why a turn was passed over without the mod having to log anything.
 */
export type Seen = {
  tokens?: number
  window: number
  gate: number
  rows?: number
  rowTokens?: number
  /** What the planner saw on this turn, so a quiet session and a stuck one can
   * be told apart from the state file alone. */
  plan?: PlanStats
  /** With `cutTiming: economic`, what the ready cut was weighed against. */
  balance?: CutBalance
}

/** What the mod has done in this session, and what it cost, in tokens. */
export type Totals = {
  cuts: number
  cutTokens: number
  /** Times the engine was about to summarize and the mod's cut stood instead. */
  takeovers: number
  folds: number
  foldTokens: number
  previews: number
  previewTokens: number
  recalls: number
  /** Rewrites whose next request was seen, and what the conversation came down
   * by from the request before to that one, as the engine counted them. */
  compared: number
  shrunk: number
  /** Rewrites that broke a cache still alive, and what the next request then
   * sent uncached. */
  measured: number
  rewritten: number
}

export const NO_TOTALS: Totals = {
  cuts: 0,
  cutTokens: 0,
  takeovers: 0,
  folds: 0,
  foldTokens: 0,
  previews: 0,
  previewTokens: 0,
  recalls: 0,
  compared: 0,
  shrunk: 0,
  measured: 0,
  rewritten: 0,
}

/**
 * The counters live on disk, not in a module variable: a host may run each
 * turn in a fresh process (`--resume … --fork-session`), and a variable that
 * resets every turn would make the waits meaningless — the mod would ask
 * every turn and the person would read a `Not compacted · …` line every turn.
 */
export type State = {
  /** Turns since the last ask. */
  turns: number
  /** How many turns to wait between asks. */
  cadence: number
  seen?: Seen
  /** The row counts around the last cut, kept as the observable record of it. */
  cut?: { before: number; after: number }
  /** Why the last look found the history uncuttable, when it did. */
  blocked?: string
  /** The engine has just summarized: the next turn is left alone. */
  resting?: boolean
  /** Why the last turn did not come to a clean end, when it did not. */
  unsettled?: Unsettled
  /** What carrying the cuttable results has cost since the last cut. */
  rent?: number
  /** The calls the last cut left a card for, until a later turn shows them. */
  landing?: string[]
  /** How often the host did not keep a card, by call. */
  misses?: Record<string, number>
  /** Folds accepted and not yet in the conversation. */
  folds?: PendingFold[]
  /** What the fold policy has learned. */
  policy?: PolicySnapshot
  /** The size before a rewrite whose next request has not been seen yet. */
  watch?: number
  /** The sizes around the last rewrite, from the requests before and after it. */
  sizes?: { before: number; after: number }
  /** What answered the last request: another model counts and caches anew. */
  model?: string
  /** When the last request of the main conversation was answered. */
  lastRequestAt?: number
  /** Where the engine was seen to summarize, when that was short of its report. */
  fired?: Fired
  totals?: Totals
}

/** How a turn can end that leaves its history alone until the next one is out. */
export type Unsettled = 'aborted' | 'error' | 'max_tokens'

const UNSETTLED: readonly unknown[] = ['aborted', 'error', 'max_tokens'] satisfies Unsettled[]

const FRESH: State = { turns: 0, cadence: CADENCE_FIRST }

/** `~/.claude/live-compact/state/<session>.json`, or null without a home. */
async function statePathOf($: EngineInterface): Promise<string | null> {
  const home = await homeOf($)
  if (!home) return null
  const safe = (await sessionIdOf($)).replace(/[^A-Za-z0-9._-]/g, '_') || 'session'
  return `${home.replace(/[\\/]+$/, '')}/.claude/live-compact/state/${safe}.json`
}

function countOf(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function isFold(value: unknown): value is PendingFold {
  const fold = value as Partial<PendingFold> | null
  return (
    typeof fold?.id === 'string' &&
    typeof fold.text === 'string' &&
    typeof fold.saved === 'number' &&
    Array.isArray(fold.keys) &&
    fold.keys.length > 0 &&
    fold.keys.every((key) => typeof key === 'string')
  )
}

export async function loadState($: EngineInterface): Promise<State> {
  const path = await statePathOf($)
  if (!path) return { ...FRESH }
  try {
    const parsed = JSON.parse(await $.fs.read(path)) as Partial<State>
    const cut =
      parsed.cut && typeof parsed.cut.before === 'number' && typeof parsed.cut.after === 'number'
        ? { before: parsed.cut.before, after: parsed.cut.after }
        : undefined
    const folds = Array.isArray(parsed.folds) ? parsed.folds.filter(isFold) : []
    const totals = { ...NO_TOTALS }
    for (const key of Object.keys(totals) as (keyof Totals)[]) totals[key] = countOf(parsed.totals?.[key], 0)
    // A long message after a cut can make the next request larger than the last.
    totals.shrunk = Number.isFinite(parsed.totals?.shrunk) ? Number(parsed.totals?.shrunk) : 0
    const sizes =
      typeof parsed.sizes?.before === 'number' && typeof parsed.sizes.after === 'number'
        ? { before: parsed.sizes.before, after: parsed.sizes.after }
        : undefined
    return {
      turns: countOf(parsed.turns, 0),
      cadence: countOf(parsed.cadence, 0) || CADENCE_FIRST,
      seen: parsed.seen,
      cut,
      blocked: typeof parsed.blocked === 'string' ? parsed.blocked : undefined,
      resting: parsed.resting === true ? true : undefined,
      unsettled: UNSETTLED.includes(parsed.unsettled) ? parsed.unsettled : undefined,
      rent: countOf(parsed.rent, 0) || undefined,
      landing: Array.isArray(parsed.landing) ? parsed.landing.filter((id) => typeof id === 'string') : undefined,
      misses: parsed.misses && typeof parsed.misses === 'object' ? parsed.misses : undefined,
      folds: folds.length > 0 ? folds : undefined,
      policy: parsed.policy,
      model: typeof parsed.model === 'string' ? parsed.model : undefined,
      watch: countOf(parsed.watch, 0) || undefined,
      sizes,
      lastRequestAt: countOf(parsed.lastRequestAt, 0) || undefined,
      fired: countOf(parsed.fired?.at, 0) && countOf(parsed.fired?.reported, 0) ? parsed.fired : undefined,
      totals: parsed.totals ? totals : undefined,
    }
  } catch {
    // No file yet, or an unreadable one: start the way a first turn does.
    return { ...FRESH }
  }
}

export async function saveState($: EngineInterface, state: State): Promise<void> {
  const path = await statePathOf($)
  if (!path) return
  try {
    await $.fs.write(path, JSON.stringify(state))
  } catch {
    // Not kept: the next turn starts fresh rather than failing the turn.
  }
}

/** Reads the state, changes it and writes it back, one change after the other. */
export function updateState($: EngineInterface, change: (state: State) => void): Promise<void> {
  const done = updating.then(async () => {
    const state = await loadState($)
    change(state)
    await saveState($, state)
  })
  updating = done.catch(() => undefined)
  return done
}

let updating: Promise<unknown> = Promise.resolve()

/** How many times a card may fail to land before its result is left alone. */
const MISSES_MAX = 3

/** The calls whose cards this host would not keep. */
export function refusedOf(state: State): Set<string> {
  return new Set(Object.entries(state.misses ?? {}).flatMap(([id, count]) => (count >= MISSES_MAX ? [id] : [])))
}

/**
 * Checks the cards the last cut handed over against the history as it reads
 * now. One the host dropped is tried again, but not for ever: every attempt
 * costs a rewrite of the prompt cache.
 */
export function checkLanding(state: State, carded: ReadonlyMap<string, boolean>): void {
  if (!state.landing) return
  const misses = { ...state.misses }
  for (const id of state.landing) {
    const stands = carded.get(id)
    // Not in the history any more: summarized or folded, not refused.
    if (stands === undefined) continue
    if (stands) delete misses[id]
    else misses[id] = (misses[id] ?? 0) + 1
  }
  state.landing = undefined
  state.misses = Object.keys(misses).length > 0 ? misses : undefined
}
