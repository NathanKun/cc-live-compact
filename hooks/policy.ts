// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Claude Code by way of
// DSH Live Compact 1.2.x: typed, reduced to the `latest` preset both of them
// run, given a snapshot that survives a process, taught what a rewrite costs on
// a host whose prompt cache falls back to the system prompt, and rid of the price
// list: it weighs the same choice the same way for every model.

/** The numbers the policy starts from, and the bounds its learning stays in. */
export const POLICY_PRIORS = {
  INIT_REUSE_TAU: 10,
  TAU_MIN: 4,
  TAU_MAX: 40,
  TAU_MAX_STEP_DELTA: 8,
  EWMA_TAU_ALPHA: 0.25,
  ARCHIVE_MISS_BOOST: 1.35,

  INIT_STEP_DELTAS: [480, 915, 1584, 2024],
  DELTA_WINDOW_LEN: 20,

  INIT_OFFLOAD_ALPHA: 1,
  INIT_OFFLOAD_BETA: 9,
  OFFLOAD_MAX_EFFECTIVE_N: 20,
  OFFLOAD_Q_MAX: 0.85,
  DEFAULT_PREVIEW_TOKENS: 650,
  PREVIEW_METADATA_FLOOR_TOKENS: 90,
  DEFAULT_RELOAD_SLICE_TOKENS: 1000,
  ERROR_INGRESS_FLOOR_TOKENS: 8000,

  MIN_PAYBACK_CALLS: 20,
  PAYBACK_TAU_MULT: 3,
  ACTIVE_WORK_HYSTERESIS: 2,

  INIT_COMPACT_OUT: 1000,
  COMPACT_OUT_MIN: 300,
  COMPACT_OUT_MAX: 4500,
  INIT_SUMMARY_RATIO: 0.08,
  SUMMARY_RATIO_MIN: 0.03,
  SUMMARY_RATIO_MAX: 0.35,
  INIT_FOLD_RATIO: 0.4,
  FOLD_RATIO_MIN: 0.15,
  FOLD_RATIO_MAX: 2,
  FOLD_OUTPUT_CAP: 4500,
  EWMA_RATIO_ALPHA: 0.3,

  ROUNDTRIP_IN_TOKENS: 400,
  ROUNDTRIP_OUT_TOKENS: 350,
  SUFFIX_TEXT_TOKENS: 600,
  USER_TURN_PADDING: 400,

  DEFAULT_READ_HARD_CAP: 12000,
  MAX_BRAKING_READS: 2,
  MAX_BRAKING_FRACTION: 0.35,
  BRAKING_P90_MULT: 2,
} as const

/**
 * What a token costs next to one read from the prompt cache: written to the
 * cache, and answered. For weighing one choice against another, never a bill.
 *
 * One set for every model, on purpose: what this mod does must not change with
 * the model that happens to be running. The figures are those of Opus 5.6 on a
 * host that writes its cache with the one-hour lifetime (2026-12).
 */
export const PRICES = { written: 40, output: 100 } as const

/**
 * The share of the conversation an edit is expected to send uncached. The cache
 * is found again only by looking back a few blocks from where it was marked, so
 * an edit further back than that loses every message, not just those after it:
 * 49 cuts measured here kept a median 19% cached, the system prompt and tools.
 */
const REWRITE_SHARE = 0.8

export type Conservatism = {
  /** How many times over a fold has to pay for itself. */
  lambda: number
  /** Whether the notice spells out what a summary must preserve. */
  fidelity: boolean
}

/** How much more than its cost a fold must save: `standard`, `light` or a number. */
export function conservatismOf(setting: string | number): Conservatism {
  const explicit = typeof setting === 'number' ? setting : Number.parseFloat(setting)
  if (Number.isFinite(explicit) && explicit > 0) return { lambda: explicit, fidelity: explicit >= 2 }
  const light = setting === 'light'
  return { lambda: light ? 2 : 1, fidelity: light }
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value))
}

function sum(nodes: readonly PolicyNode[]): number {
  return nodes.reduce((total, node) => total + node.tokens, 0)
}

// ── Prices, in cached input tokens ──────────────────────────────────────────

/** What an edit is expected to send uncached, out of a prompt this long. */
export function rewritten(structural: number, inputAfter: number): number {
  return Math.max(structural, Math.round(Math.max(0, inputAfter) * REWRITE_SHARE))
}

/** One fold: the request that writes it, its output, and the cache it breaks. */
export function foldCost(inputAfter: number, output: number, uncached: number): number {
  return Math.max(1, Math.round(Math.max(0, inputAfter) + PRICES.output * output + (PRICES.written - 1) * uncached))
}

/** One trip back to an archive: a request, its output, and what it reloads. */
export function reworkCost(latest: number, reloaded = 0): number {
  return Math.max(
    1,
    Math.round(
      Math.max(0, latest) +
        PRICES.output * POLICY_PRIORS.ROUNDTRIP_OUT_TOKENS +
        (PRICES.written - 1) * POLICY_PRIORS.ROUNDTRIP_IN_TOKENS +
        PRICES.written * Math.max(0, reloaded),
    ),
  )
}

/** What one token kept in the history costs from its arrival on. */
function carryFactor(carrySteps: number): number {
  return PRICES.written + Math.max(0, carrySteps)
}

/** The size at which a fresh tool result is worth archiving behind a preview. */
export function ingressThreshold(latest: number, carrySteps: number, rereadChance: number): number {
  const preview = POLICY_PRIORS.DEFAULT_PREVIEW_TOKENS
  const trip = reworkCost(latest, POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS)
  const raw = preview + (clamp(rereadChance, 0, 1) * trip) / carryFactor(carrySteps)
  return Math.min(POLICY_PRIORS.DEFAULT_READ_HARD_CAP, Math.max(2 * preview, Math.round(raw)))
}

/** The same question once the preview exists and both sizes are known. */
export function previewPays(
  sizes: { latest: number; total: number; preview: number; body: number },
  carrySteps: number,
  rereadChance: number,
): boolean {
  const saved = sizes.total - sizes.preview
  if (saved <= 0) return false
  const floor = Math.max(sizes.preview, sizes.body + POLICY_PRIORS.PREVIEW_METADATA_FLOOR_TOKENS)
  if (sizes.total < 2 * floor) return false
  const trip = reworkCost(sizes.latest, Math.min(sizes.total, POLICY_PRIORS.DEFAULT_READ_HARD_CAP))
  return saved * carryFactor(carrySteps) > clamp(rereadChance, 0, 1) * trip
}

// ── What the conversation holds ─────────────────────────────────────────────

/** One group of rows, as far as the policy looks at it. */
export type PolicyNode = {
  id: string
  /** `notice` is a row the host filed on its own: kept, but no task boundary. */
  kind: 'user' | 'work' | 'summary' | 'notice'
  tokens: number
  /** Whether it may be folded at all. */
  complete: boolean
}

export type Inventory = {
  completed: PolicyNode[]
  active: PolicyNode[]
  summaries: PolicyNode[]
  completedTokens: number
  activeTokens: number
  summaryTokens: number
  /** What stays behind the first finished group: prompts, notices, summaries. */
  keptAfterCompleted: number
  /** What stays behind the first summary. */
  keptAfterSummary: number
}

/** Sorts the history into finished work, the task at hand, and summaries. */
export function inventoryOf(nodes: readonly PolicyNode[]): Inventory {
  const userAt = nodes.findLastIndex((node) => node.kind === 'user')
  const completed: PolicyNode[] = []
  const active: PolicyNode[] = []
  const summaries: PolicyNode[] = []
  let firstCompleted = -1
  let firstSummary = -1
  nodes.forEach((node, index) => {
    if (!node.complete) return
    if (node.kind === 'summary') {
      summaries.push(node)
      if (firstSummary < 0) firstSummary = index
    } else if (node.kind === 'work') {
      if (userAt >= 0 && index < userAt) {
        completed.push(node)
        if (firstCompleted < 0) firstCompleted = index
      } else active.push(node)
    }
  })
  const after = (start: number, skip: PolicyNode['kind']): number =>
    sum(nodes.slice(start).filter((node) => node.kind !== skip))
  return {
    completed,
    active,
    summaries,
    completedTokens: sum(completed),
    activeTokens: sum(active),
    summaryTokens: sum(summaries),
    keptAfterCompleted: after(firstCompleted >= 0 ? firstCompleted + 1 : Math.max(0, userAt), 'work'),
    keptAfterSummary: firstSummary >= 0 ? after(firstSummary + 1, 'summary') : 0,
  }
}

// ── What this session has shown so far ──────────────────────────────────────

/** What one applied fold turned out to be. */
export type FoldObservation = {
  /** `append` folded raw work; `fold` merged at least one earlier summary. */
  kind: 'append' | 'fold'
  pool: 'done' | 'active' | 'fold'
  removedTokens: number
  summaryTokens: number
  removedSummaryTokens: number
  removedSummaryCount: number
}

/**
 * The estimates the policy adapts as it goes, each held between bounds so one
 * odd turn cannot run away with it: how long results stay in use, how fast the
 * context grows, how often an archived output is read again and how short
 * the summaries come out.
 */
export class SessionEstimators {
  tau: number = POLICY_PRIORS.INIT_REUSE_TAU
  baseTau: number = POLICY_PRIORS.INIT_REUSE_TAU
  deltas: number[] = [...POLICY_PRIORS.INIT_STEP_DELTAS]
  offloadAlpha: number = POLICY_PRIORS.INIT_OFFLOAD_ALPHA
  offloadBeta: number = POLICY_PRIORS.INIT_OFFLOAD_BETA
  compactOut: number = POLICY_PRIORS.INIT_COMPACT_OUT
  summaryRatio: number = POLICY_PRIORS.INIT_SUMMARY_RATIO
  foldRatio: number = POLICY_PRIORS.INIT_FOLD_RATIO
  mixedRatio: number = POLICY_PRIORS.INIT_FOLD_RATIO
  stageCalls = 0
  doneCompactions = 0
  archiveMisses = 0
  previous?: number

  /** The chance an archived output is opened again. */
  rereadChance(): number {
    const total = this.offloadAlpha + this.offloadBeta
    const floor = 1 / (Math.min(POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N, total) + 2)
    return clamp(this.offloadAlpha / total, floor, POLICY_PRIORS.OFFLOAD_Q_MAX)
  }

  doneMissRate(): number {
    if (this.archiveMisses === 0) return 0
    return Math.min(3, this.archiveMisses / clamp(this.doneCompactions, 1, 4))
  }

  observeStep(latest: number): void {
    this.stageCalls += 1
    if (this.previous !== undefined && latest > this.previous) {
      this.deltas.push(Math.min(POLICY_PRIORS.DEFAULT_READ_HARD_CAP, latest - this.previous))
      if (this.deltas.length > POLICY_PRIORS.DELTA_WINDOW_LEN) this.deltas.shift()
    }
    this.previous = latest
  }

  /** A file was used again `distance` steps later, or an archive was opened. */
  observeReuse(distance: number, archiveMiss = false): void {
    if (archiveMiss) this.archiveMisses += 1
    if (distance <= 0) return
    const bounded = !archiveMiss && this.stageCalls > 0 ? Math.min(distance, this.stageCalls) : distance
    const mapped = Math.min(POLICY_PRIORS.TAU_MAX, bounded) / Math.LN2
    const step = (from: number, target: number): number => {
      const moved = POLICY_PRIORS.EWMA_TAU_ALPHA * (target - from)
      const damped = clamp(moved, -POLICY_PRIORS.TAU_MAX_STEP_DELTA, POLICY_PRIORS.TAU_MAX_STEP_DELTA)
      return clamp(from + damped, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX)
    }
    this.tau = step(this.tau, archiveMiss ? this.tau * POLICY_PRIORS.ARCHIVE_MISS_BOOST : mapped)
    if (!archiveMiss) this.baseTau = step(this.baseTau, mapped)
  }

  observeOffload(reread: boolean): void {
    const total = this.offloadAlpha + this.offloadBeta
    if (total + 1 > POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N) {
      const scale = (POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N - 1) / total
      this.offloadAlpha *= scale
      this.offloadBeta *= scale
    }
    if (reread) this.offloadAlpha += 1
    else this.offloadBeta += 1
  }

  observeFold(fold: FoldObservation): void {
    const { removedTokens, summaryTokens, removedSummaryTokens } = fold
    if (fold.pool === 'done') this.doneCompactions += 1
    if (removedTokens <= 0 || summaryTokens <= 0) return
    const alpha = POLICY_PRIORS.EWMA_RATIO_ALPHA
    if (fold.kind === 'fold') {
      if (removedSummaryTokens > 0 && removedSummaryTokens < removedTokens) {
        // Only the output past what the raw work alone would have taken is the
        // merged summaries' doing.
        const extra = summaryTokens - this.expectedSummary(removedTokens - removedSummaryTokens)
        this.mixedRatio += alpha * (clamp(extra / removedSummaryTokens, 0, 2) - this.mixedRatio)
        return
      }
      const ratio = clamp(summaryTokens / removedTokens, POLICY_PRIORS.FOLD_RATIO_MIN, POLICY_PRIORS.FOLD_RATIO_MAX)
      this.foldRatio += alpha * (ratio - this.foldRatio)
      return
    }
    const out = clamp(summaryTokens, POLICY_PRIORS.COMPACT_OUT_MIN, POLICY_PRIORS.COMPACT_OUT_MAX)
    this.compactOut += alpha * (out - this.compactOut)
    const ratio = clamp(summaryTokens / removedTokens, POLICY_PRIORS.SUMMARY_RATIO_MIN, POLICY_PRIORS.SUMMARY_RATIO_MAX)
    this.summaryRatio += alpha * (ratio - this.summaryRatio)
  }

  stepStats(): { p90: number; max: number } {
    const sorted = [...this.deltas].sort((a, b) => a - b)
    const count = Math.max(1, sorted.length)
    return {
      p90: sorted[Math.min(count - 1, Math.floor(0.9 * count))] ?? 0,
      max: sorted.at(-1) ?? 0,
    }
  }

  /** How close to the limit is too close, given how fast this session grows. */
  brakingMargin(window: number): number {
    const { p90, max } = this.stepStats()
    const read = POLICY_PRIORS.DEFAULT_READ_HARD_CAP
    const upper = Math.min(Math.round(POLICY_PRIORS.MAX_BRAKING_FRACTION * window), POLICY_PRIORS.MAX_BRAKING_READS * read)
    const raw = Math.max(Math.round(POLICY_PRIORS.BRAKING_P90_MULT * p90), max) + POLICY_PRIORS.USER_TURN_PADDING
    return clamp(raw, Math.min(upper, read), upper)
  }

  expectedSummary(removed: number): number {
    return Math.min(POLICY_PRIORS.COMPACT_OUT_MAX, Math.round(removed * this.summaryRatio))
  }

  expectedFold(summaries: number, mixed = false): number {
    return Math.min(POLICY_PRIORS.FOLD_OUTPUT_CAP, Math.round(summaries * (mixed ? this.mixedRatio : this.foldRatio)))
  }
}

// ── When a fold is worth asking for ─────────────────────────────────────────

export type PolicyConfig = {
  /** The size past which the summarizer takes over. */
  usableWindow: number
  /**
   * The size from which finished work is offered whether it has paid or not:
   * there is still room to write a summary with care, and a single large read
   * can use up the rest.
   */
  earlyFrom?: number
  /** How many times over a fold has to pay for itself. */
  lambda: number
}

export type FoldMode = 'none' | 'done' | 'active' | 'fold' | 'early' | 'urgent'

export type Decision = {
  notify: boolean
  mode: FoldMode
  urgent: boolean
  /** Whether earlier summaries may be merged into this fold as well. */
  piggyback: boolean
  removableTokens: number
  workIds: string[]
  summaryIds: string[]
  /** Only summaries are open: the raw work is not worth touching yet. */
  foldOnly: boolean
  /** The first group that must stay, when one was protected. */
  protectedTailId?: string
  inventory: Inventory
}

/** The counters a later process needs to go on where this one stopped. */
export type PolicySnapshot = {
  estimators: Partial<SessionEstimators>
  rentDone: number
  rentActive: number
  rentSummary: number
  rentMixed: number
}

/** What carrying each pool has cost so far, in cached input tokens. */
type Rent = { done: number; active: number; summary: number; mixed: number }

/**
 * Decides, after each response, whether asking the model to fold is worth it.
 *
 * The rule is ski rental. Everything a fold would remove is re-read from the
 * cache on every request, and that is the rent; the fold itself is a price paid
 * once. The notice goes out when the rent already paid reaches the price and
 * the requests still expected would earn it again. Two valves sit outside that:
 * finished work is offered once a turn when the conversation has grown large, and
 * whatever helps when it nears the size the summarizer takes over at.
 */
export class PolicyController {
  estimators = new SessionEstimators()
  private rent: Rent = { done: 0, active: 0, summary: 0, mixed: 0 }
  private cooldown = false
  private urgentHeadroom?: number
  /** Whether this turn has had its early offer. */
  private early = false
  private activeUnlocked = false
  private foldAuthorized = false
  private foldOnly = false
  private emergencyTailId?: string
  private config: PolicyConfig

  constructor(config: PolicyConfig) {
    this.config = config
  }

  configure(config: PolicyConfig): void {
    if (config.usableWindow !== this.config.usableWindow) this.urgentHeadroom = undefined
    this.config = config
  }

  onUserTurn(): void {
    this.estimators.stageCalls = 0
    this.early = false
    this.foldOnly = false
    this.rent.active = 0
    this.activeUnlocked = false
    this.emergencyTailId = undefined
  }

  /** The history was rewritten: the next size is not a step's growth. */
  onRewritten(): void {
    this.estimators.previous = undefined
    this.urgentHeadroom = undefined
  }

  /** A local cut retires the part of the rent its results were paying. */
  onPruned(pool: 'done' | 'active', remaining: number, removed: number): void {
    const left = clamp(remaining / Math.max(1, remaining + Math.max(0, removed)), 0, 1)
    this.rent[pool] *= left
    this.onRewritten()
  }

  onFolded(fold: FoldObservation): void {
    this.cooldown = true
    this.estimators.observeFold(fold)
    if (fold.kind === 'fold' || fold.removedSummaryCount > 0) this.clearSummaries()
    if (fold.pool !== 'fold') {
      this.rent.done = 0
      if (fold.pool === 'active') this.clearActive()
    }
    this.onRewritten()
  }

  /** The engine summarized the conversation: nothing accrued still applies. */
  onNative(): void {
    this.cooldown = true
    this.clearSummaries()
    this.rent.done = 0
    this.clearActive()
    this.onRewritten()
  }

  snapshot(): PolicySnapshot {
    return {
      estimators: { ...this.estimators, previous: undefined },
      rentDone: this.rent.done,
      rentActive: this.rent.active,
      rentSummary: this.rent.summary,
      rentMixed: this.rent.mixed,
    }
  }

  /** Takes a snapshot back; anything in it that is not a sane number is left out. */
  restore(snapshot: Partial<PolicySnapshot> | undefined): void {
    if (!snapshot || typeof snapshot !== 'object') return
    const amount = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
    this.rent = {
      done: amount(snapshot.rentDone),
      active: amount(snapshot.rentActive),
      summary: amount(snapshot.rentSummary),
      mixed: amount(snapshot.rentMixed),
    }
    const kept = snapshot.estimators
    if (!kept || typeof kept !== 'object') return
    const own = this.estimators
    const take = (value: unknown, low: number, high: number, fallback: number): number =>
      typeof value === 'number' && Number.isFinite(value) ? clamp(value, low, high) : fallback
    const most = POLICY_PRIORS.OFFLOAD_MAX_EFFECTIVE_N
    own.tau = take(kept.tau, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX, own.tau)
    own.baseTau = take(kept.baseTau, POLICY_PRIORS.TAU_MIN, POLICY_PRIORS.TAU_MAX, own.baseTau)
    own.offloadAlpha = take(kept.offloadAlpha, 0.01, most, own.offloadAlpha)
    own.offloadBeta = take(kept.offloadBeta, 0.01, most, own.offloadBeta)
    own.compactOut = take(kept.compactOut, POLICY_PRIORS.COMPACT_OUT_MIN, POLICY_PRIORS.COMPACT_OUT_MAX, own.compactOut)
    own.summaryRatio = take(
      kept.summaryRatio,
      POLICY_PRIORS.SUMMARY_RATIO_MIN,
      POLICY_PRIORS.SUMMARY_RATIO_MAX,
      own.summaryRatio,
    )
    own.foldRatio = take(kept.foldRatio, POLICY_PRIORS.FOLD_RATIO_MIN, POLICY_PRIORS.FOLD_RATIO_MAX, own.foldRatio)
    own.mixedRatio = take(kept.mixedRatio, 0, 2, own.mixedRatio)
    own.stageCalls = take(kept.stageCalls, 0, 1e6, own.stageCalls)
    own.doneCompactions = take(kept.doneCompactions, 0, 1e6, own.doneCompactions)
    own.archiveMisses = take(kept.archiveMisses, 0, 1e6, own.archiveMisses)
    if (Array.isArray(kept.deltas)) {
      const deltas = kept.deltas.filter((delta) => Number.isFinite(delta) && delta > 0)
      if (deltas.length > 0) own.deltas = deltas.slice(-POLICY_PRIORS.DELTA_WINDOW_LEN)
    }
  }

  private clearSummaries(): void {
    this.rent.summary = 0
    this.rent.mixed = 0
    this.foldAuthorized = false
    this.foldOnly = false
  }

  private clearActive(): void {
    this.rent.active = 0
    this.activeUnlocked = false
    this.emergencyTailId = undefined
  }

  /**
   * How much of the task at hand is old enough to fold: the prefix whose
   * expected savings most outweigh the chance of having to read it again.
   */
  private splitActive(active: readonly PolicyNode[], latest: number): { older: PolicyNode[]; tail: PolicyNode[]; rework: number } {
    const { tau, summaryRatio } = this.estimators
    let best = 0
    let bestValue = 0
    let rework = 0
    let removed = 0
    let chance = 0
    let reloaded = 0
    for (let count = 1; count < active.length; count += 1) {
      const node = active[count - 1]
      if (!node) break
      const stillUsed = Math.exp(-(active.length - count) / tau)
      removed += node.tokens
      chance += stillUsed
      reloaded += stillUsed * Math.min(node.tokens, POLICY_PRIORS.DEFAULT_READ_HARD_CAP)
      const expected = Math.min(1, chance) * reworkCost(Math.max(0, latest - removed)) + (PRICES.written + tau) * reloaded
      const value = tau * removed * (1 - summaryRatio) - expected
      if (value > bestValue) {
        bestValue = value
        best = count
        rework = expected
      }
    }
    return { older: active.slice(0, best), tail: active.slice(best), rework }
  }

  decide(nodes: readonly PolicyNode[], latest: number): Decision {
    const { usableWindow, lambda } = this.config
    const estimators = this.estimators
    const cooling = this.cooldown
    this.cooldown = false
    estimators.observeStep(latest)

    const inventory = inventoryOf(nodes)
    const { completed, summaries } = inventory
    const { older, tail, rework } = this.splitActive(inventory.active, latest)
    const margin = estimators.brakingMargin(usableWindow)
    const { p90, max } = estimators.stepStats()
    const net = (tokens: number): number => Math.max(0, tokens - estimators.expectedSummary(tokens))

    const olderTokens = sum(older)
    const allTokens = inventory.completedTokens + olderTokens
    const netDone = net(inventory.completedTokens)
    const netActive = net(olderTokens)
    const netAll = net(allTokens)
    const several = summaries.length >= 2
    const foldOut = estimators.expectedFold(inventory.summaryTokens)
    const mixedOut = estimators.expectedFold(inventory.summaryTokens, true)
    const netFold = inventory.summaryTokens - foldOut
    const netMixed = inventory.summaryTokens - mixedOut

    this.rent.done += netDone
    this.rent.active += netActive
    if (several) {
      this.rent.summary += Math.max(0, netFold)
      this.rent.mixed += Math.max(0, netMixed)
    } else this.clearSummaries()

    // ── What each fold would cost ──
    const text = POLICY_PRIORS.SUFFIX_TEXT_TOKENS
    const suffixDone = text + inventory.keptAfterCompleted + inventory.activeTokens
    const suffixActive = text + sum(tail)
    const price = (output: number, structural: number): number =>
      lambda * foldCost(latest, output, rewritten(structural, latest))
    const missed = estimators.doneMissRate()
    const costDone =
      price(estimators.compactOut, suffixDone) +
      (missed > 0
        ? lambda *
          missed *
          reworkCost(Math.max(0, latest - inventory.completedTokens), POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS)
        : 0)
    const costActive = price(estimators.compactOut, suffixActive) + lambda * rework
    const costFold = price(foldOut, text + inventory.keptAfterSummary)

    // ── Whether the rent paid and the calls ahead cover it ──
    const calls = (tau: number): number =>
      Math.max(POLICY_PRIORS.MIN_PAYBACK_CALLS, Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * tau))
    const ahead = calls(estimators.tau)
    const doneDue =
      !cooling && netDone > 0 && this.rent.done >= costDone && netDone * calls(estimators.baseTau) >= costDone
    const hysteresis = this.activeUnlocked ? 1 : POLICY_PRIORS.ACTIVE_WORK_HYSTERESIS
    const activeDue =
      !cooling && olderTokens > 0 && this.rent.active >= hysteresis * costActive && netAll * ahead >= costActive
    const foldDue =
      !cooling && several && netFold > 0 && this.rent.summary >= costFold && netFold * ahead >= costFold

    // Summaries merged into a fold that is happening anyway cost only their own
    // output and whatever cache that fold would not already have broken.
    const canPiggyback = (removedWork: number, suffix: number): boolean => {
      if (!several || netMixed <= 0) return false
      const extra = Math.max(
        0,
        rewritten(inventory.keptAfterSummary, latest) - removedWork - rewritten(suffix - text, latest),
      )
      const cost = PRICES.output * mixedOut + (PRICES.written - 1) * extra
      return this.rent.mixed >= lambda * Math.max(1, Math.round(cost))
    }

    let mode: FoldMode = 'none'
    let selected: readonly PolicyNode[] = []
    let piggyback = false
    let protectedTailId = tail[0]?.id
    const takeDone = (as: FoldMode): void => {
      mode = as
      selected = completed
      protectedTailId = older[0]?.id ?? tail[0]?.id
      this.rent.done = 0
    }
    const takeAll = (as: FoldMode): void => {
      mode = as
      selected = [...completed, ...older]
      if (olderTokens > 0) this.activeUnlocked = true
      protectedTailId = tail[0]?.id
      this.rent.done = 0
      this.rent.active = 0
    }
    const takeSummaries = (): void => {
      mode = 'fold'
      selected = summaries
      this.authorizeSummaries()
    }
    const addSummaries = (): void => {
      piggyback = true
      this.authorizeSummaries()
    }

    // ── The limit is close: relief first, economics second ──
    const headroom = usableWindow - latest
    const step = Math.max(POLICY_PRIORS.USER_TURN_PADDING, Math.round(p90))
    const urgent =
      headroom <= margin &&
      (this.urgentHeadroom === undefined ||
        headroom <= this.urgentHeadroom - step ||
        headroom <= max + POLICY_PRIORS.USER_TURN_PADDING)
    if (urgent) {
      const needed = Math.max(p90, latest - (usableWindow - margin) + POLICY_PRIORS.USER_TURN_PADDING)
      if (netDone >= needed) takeDone('urgent')
      else if (netAll >= needed) takeAll('urgent')
      else if (netAll > 0 && several && netAll + netMixed >= needed) {
        // Merging summaries comes before giving up any of the protected tail.
        takeAll('urgent')
        addSummaries()
      } else {
        // Peel the protected tail from its old end, but never the last group.
        let peeled = 0
        let gross = allTokens
        while (peeled < tail.length - 1 && net(gross) < needed) {
          gross += tail[peeled]?.tokens ?? 0
          peeled += 1
        }
        const netPeeled = peeled > 0 ? net(gross) : 0
        if (several && netFold >= needed && netFold > Math.max(netPeeled, netAll)) takeSummaries()
        else if (netPeeled > netAll) {
          takeAll('urgent')
          this.activeUnlocked = true
          selected = [...completed, ...older, ...tail.slice(0, peeled)]
          this.emergencyTailId = tail[peeled]?.id
          protectedTailId = this.emergencyTailId
          if (netPeeled < needed && several && netMixed > 0) addSummaries()
        } else if (netAll > 0) {
          takeAll('urgent')
          if (several && netMixed > 0) addSummaries()
        } else if (several && netFold > 0) takeSummaries()
      }
      if (selected.length > 0) this.urgentHeadroom = headroom
    }

    // ── The ordinary case ──
    if (selected.length === 0) {
      if (doneDue) {
        takeDone('done')
        if (canPiggyback(inventory.completedTokens, suffixDone)) addSummaries()
      } else if (activeDue) {
        takeAll('active')
        if (canPiggyback(allTokens, suffixActive)) addSummaries()
      } else if (foldDue) takeSummaries()
      else if (!cooling && !this.early && latest >= (this.config.earlyFrom ?? Number.POSITIVE_INFINITY) && netDone >= step) {
        this.early = true
        takeDone('early')
      }
    }

    const removableTokens = sum(selected)
    const notify = removableTokens > 0
    if (notify) this.foldOnly = (mode as FoldMode) === 'fold'

    const emergencyAt = tail.findIndex((node) => node.id === this.emergencyTailId)
    const open = this.activeUnlocked
      ? [...completed, ...older, ...(emergencyAt > 0 ? tail.slice(0, emergencyAt) : [])]
      : completed
    return {
      notify,
      mode: notify ? mode : 'none',
      urgent: notify && urgent,
      piggyback,
      removableTokens,
      workIds: this.foldOnly ? [] : open.map((node) => node.id),
      summaryIds: this.foldAuthorized && several ? summaries.map((node) => node.id) : [],
      foldOnly: this.foldOnly,
      protectedTailId,
      inventory,
    }
  }

  private authorizeSummaries(): void {
    this.foldAuthorized = true
    this.rent.summary = 0
    this.rent.mixed = 0
  }
}

// ── When a local cut is worth its cache ─────────────────────────────────────

/** Whether a cut that is ready pays for the prompt cache it breaks. */
export type CutBalance = {
  /** What the cut takes off every later request, in tokens. */
  saved: number
  /** What the first request after it is expected to send uncached. */
  rewritten: number
  /** The rewrite's price, in cached input tokens. */
  cost: number
  /** What carrying the results has cost so far, in the same unit. */
  rent: number
  due: boolean
}

/**
 * The same ski-rental rule, for a cut that asks no model: its only price is the
 * cache it breaks. `rent` is what the results have already cost to carry.
 */
export function cutBalance(
  policy: PolicyController,
  cut: { saved: number; suffix: number; tokensAfter: number; rent: number },
): CutBalance {
  const uncached = rewritten(cut.suffix, cut.tokensAfter)
  const cost = (PRICES.written - 1) * uncached
  const calls = Math.max(
    POLICY_PRIORS.MIN_PAYBACK_CALLS,
    Math.round(POLICY_PRIORS.PAYBACK_TAU_MULT * policy.estimators.baseTau),
  )
  return {
    saved: cut.saved,
    rewritten: uncached,
    cost,
    rent: cut.rent,
    due: cut.saved > 0 && cut.rent >= cost && cut.saved * calls >= cost,
  }
}
