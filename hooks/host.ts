import type { EngineInterface } from 'claude-code'
import { ownRows, readWire, type Wire } from './wire'
import {
  pairingProblem,
  shadowHolds,
  shadowPath,
  shadowRead,
  shadowRecord,
  shadowRoot,
  COMPACT_COMMAND,
  EARLY_SHARE,
  GATE_SHARE,
  MARKER,
  NO_REPORT_GATE_SHARE,
  START_SHARE,
  URGENT_TOKENS,
  type Cut,
  type Row,
  BIG_GATE,
} from './plan'
import { readFoldRecord, type FoldRecord } from './archive'

export async function homeOf($: EngineInterface): Promise<string | undefined> {
  try {
    return (await $.env.get('HOME')) || (await $.env.get('USERPROFILE')) || undefined
  } catch {
    return undefined
  }
}

/** The session's id, or a stand-in that is still a valid folder name. */
export async function sessionIdOf($: EngineInterface): Promise<string> {
  try {
    return (await $.session.id()) || 'session'
  } catch {
    return 'session'
  }
}

export type Reading = {
  /** Input tokens of the last response; 0 when the host has no reading. */
  tokens: number
  /** The model's window in tokens; 0 when unknown. */
  window: number
  /** The count at which the engine summarizes, when it reports one. */
  threshold: number | null
  /** What the messages alone come to, reasoning included. */
  messages?: number
  /** False when the person switched automatic compaction off. */
  summarizes?: boolean
}

/**
 * What the host says about the window. `breakdown: "summary"` estimates
 * locally and sends nothing, and is the only place the engine reports the
 * count its own summarizer fires at.
 */
export async function readingOf($: EngineInterface): Promise<Reading> {
  const reading: Reading = { tokens: 0, window: 0, threshold: null }
  try {
    const context = (await $.session.usage({ breakdown: 'summary' })).context
    if (typeof context.tokens === 'number' && Number.isFinite(context.tokens) && context.tokens > 0) {
      reading.tokens = context.tokens
    }
    if (typeof context.window === 'number' && Number.isFinite(context.window) && context.window > 0) {
      reading.window = context.window
    }
    const threshold = context.breakdown?.autoCompactThreshold
    if (typeof threshold === 'number' && Number.isFinite(threshold) && threshold > 0) reading.threshold = threshold
    const messages = context.breakdown?.categories?.find(({ name }) => name === 'Messages')?.tokens
    if (typeof messages === 'number' && Number.isFinite(messages) && messages > 0) reading.messages = messages
    if (context.breakdown?.isAutoCompactEnabled === false) reading.summarizes = false
  } catch {
    // No reading: the mod asks on its cadence and the hook decides.
  }
  return reading
}

/** What the mod goes by in a conversation, all in tokens. */
export type Sizes = {
  /** Where the engine summarizes, as far as is known; the window where it never does. */
  limit: number
  /** Close to that: `GATE_SHARE` of it, or `bigGate` when the person set a lower one. */
  gate: number
  /** Where cuts at the end of a turn start, and where folds are offered from. */
  start: number
  foldsFrom: number
  /** Whether the mod may answer in place of the engine's summary. */
  takeover: boolean
  /** Whether the engine summarizes by itself at all. */
  summarizes: boolean
}

/** The size at which the engine was seen to summarize, and the count it reported then. */
export type Fired = { at: number; reported: number }

/** How far past the size it once fired at a conversation may be before that is taken for outdated. */
const FIRED_SLACK = 1.05

/**
 * Works out the sizes from what the engine says and what it was seen to do.
 *
 * The count it reports is not always the fire point: a host compacts at a share of
 * the context limit it is configured with. Measured here, a 512k limit at 70%
 * reports 479,000 and fires at 358,400, and a report of 351,000 went with 222,206.
 * So once it has fired in a session that size counts, for as long as the report
 * stays what it was. A person may change the limit at any time.
 *
 * With automatic compaction switched off nothing makes room but this mod, up to
 * the end of the window.
 */
export function sizesOf(
  reading: Reading,
  settings: { bigGate: number; minTokens?: number; takeover: boolean },
  fired?: Fired,
): Sizes {
  const summarizes = reading.summarizes !== false
  const takeover = settings.takeover && summarizes
  const seen = fired && fired.reported === reading.threshold && reading.tokens <= fired.at * FIRED_SLACK ? fired.at : Number.POSITIVE_INFINITY
  const said = summarizes ? reading.threshold && Math.min(reading.threshold, seen) : reading.window || undefined
  const near = said ? Math.floor(said * GATE_SHARE) : reading.window > 0 ? Math.floor(reading.window * NO_REPORT_GATE_SHARE) : BIG_GATE
  const gate = Math.min(settings.bigGate, near)
  // A fixed number when the host tells nothing of its size. One the person set for a
  // larger window does not count on a smaller one: it would leave nothing to work in.
  const from = (share: number): number => {
    if (settings.minTokens !== undefined && settings.minTokens < gate) return settings.minTokens
    return said || reading.window > 0 ? Math.floor((gate * share) / GATE_SHARE) : URGENT_TOKENS
  }
  return {
    limit: said ?? near,
    gate,
    start: from(takeover ? START_SHARE : EARLY_SHARE),
    foldsFrom: from(EARLY_SHARE),
    takeover,
    summarizes,
  }
}

/**
 * The call and result ids a list holds, whichever order the replay put them in
 * and however often. `without` leaves out what a fold took away.
 */
export function pairSignature(rows: readonly Row[], without?: ReadonlySet<string>): string {
  const calls = new Set<string>()
  const results = new Set<string>()
  for (const row of rows) {
    for (const use of row.toolUses ?? []) if (!without?.has(use.tool_use_id)) calls.add(use.tool_use_id)
    for (const result of row.toolResults ?? []) if (!without?.has(result.tool_use_id)) results.add(result.tool_use_id)
  }
  return `${[...calls].sort().join(',')}|${[...results].sort().join(',')}`
}

/** The session's own rows, or null when the host answers with none. */
export async function rowsOf($: EngineInterface): Promise<Row[] | null> {
  try {
    const rows = await $.session.messages()
    return Array.isArray(rows) && rows.length > 0 ? (rows as unknown as Row[]) : null
  } catch {
    return null
  }
}

/**
 * The list the engine puts on the wire, read against the session's own rows, or
 * null when it cannot be had.
 *
 * The two are not the same list. This host replays a message it preserved past
 * a compaction, so the session's own view can hold a call and its result in the
 * other order, or twice, while the request carries each pair once and the right
 * way round. And only this list has what came along with a result: pictures,
 * and what the person wrote while the model was working. Without it nothing is
 * rewritten, since nobody could say what that would lose.
 */
export async function wireOf($: EngineInterface, rows: readonly Row[], agentId?: string): Promise<Wire | null> {
  try {
    const list = agentId === undefined
      ? await $.session.messages({ as: 'api' })
      : await $.session.messages({ as: 'api', agentId })
    return Array.isArray(list) && list.length > 0 ? readWire(list, ownRows(rows)) : null
  } catch {
    return null
  }
}

/** Where this session's originals are kept, or null without a home. */
export type Archive = {
  /** `~/.claude/live-compact/shadow`. */
  root: string
  /** This session's folder under it. */
  folder: string
  /**
   * The path one call's copy goes to. The same function names the copy inside
   * the card, so a card always points at the file its own cut wrote — never at
   * a guess.
   */
  pathOf: (toolUseId: string) => string
}

export async function archiveOf($: EngineInterface): Promise<Archive | null> {
  const home = await homeOf($)
  if (!home) return null
  const sessionId = await sessionIdOf($)
  const probe = shadowPath(home, sessionId, 'x')
  return {
    root: shadowRoot(home),
    folder: probe.slice(0, probe.lastIndexOf('/')),
    pathOf: (toolUseId) => shadowPath(home, sessionId, toolUseId),
  }
}

/** A file's text, or null when it is not there or cannot be read. */
export async function readFile($: EngineInterface, path: string): Promise<string | null> {
  try {
    const text = await $.fs.read(path)
    return typeof text === 'string' && text !== '' ? text : null
  } catch {
    return null
  }
}

/**
 * Keeps one original under the shadow root before a card or a preview stands
 * for it. What could not be kept stays in the conversation as it was.
 *
 * The file is a record, not the bare text: `toolUseId`, `tool`, `chars`, the
 * SHA-256 of the text, and the text itself — pi-live-compact's shape. The
 * digest is what makes the promise checkable from outside; a person who opens
 * a shadow can hash it and learn whether the copy is the one that was cut.
 *
 * A write is read back before its cut stands. pi gets atomicity from a
 * tmp-file rename; `$.fs` here offers no rename, so the same guarantee is
 * bought the other way round: whatever did not read back as this very text is
 * treated as not kept, and that result stays whole in the history.
 */
export async function keepOriginal(
  $: EngineInterface,
  path: string,
  original: { tool: string; toolUseId: string; text: string },
): Promise<boolean> {
  try {
    // A shadow already holding this exact text is left as it is: the same
    // result cut twice — a session resumed and cut again — must not rewrite
    // the record its first card points at. Nor may another result: some model
    // hosts repeat call ids, and the card already out there would then open
    // onto the wrong text.
    if (await $.fs.exists(path)) {
      const held = shadowRead(await $.fs.read(path))
      if (held && shadowHolds(held, held.text)) return held.text === original.text
    }
    await $.fs.write(path, JSON.stringify(shadowRecord(original)))
    const back = shadowRead(await $.fs.read(path))
    return back !== null && shadowHolds(back, original.text)
  } catch {
    // Not kept: leave that result alone.
    return false
  }
}

/** Keeps the original of each cut, and returns the cuts whose original is safe. */
export async function backUp($: EngineInterface, cuts: readonly Cut[], archive: Archive | null): Promise<Cut[]> {
  const kept: Cut[] = []
  if (!archive) return kept
  for (const cut of cuts) {
    if (await keepOriginal($, archive.pathOf(cut.toolUseId), cut)) kept.push(cut)
  }
  return kept
}

/** Writes a fold's record and reads it back, by the same rule. */
export async function keepFold($: EngineInterface, path: string, record: FoldRecord): Promise<boolean> {
  try {
    await $.fs.write(path, JSON.stringify(record))
    return readFoldRecord(await $.fs.read(path), record.target) !== null
  } catch {
    return false
  }
}

/**
 * Asks the engine for a compaction the way the person would: `/compact` with
 * this mod's marker as its instructions.
 *
 * `$.session.compact()` is the direct route, and in a headless (-p / SDK) host
 * — every session an embedding application runs — the engine refuses it:
 *
 *   HooksError: $.session.compact: not available in a headless (-p / SDK)
 *   session yet: compaction here runs inside a turn (a /compact prompt)
 *
 * `$.command.run` runs `/compact` as a prompt instead, which those hosts do
 * allow; the event that comes back is `session.compact` with `manual`, and the
 * marker tells this mod's ask from a person's own `/compact`.
 */
export async function queueCompact($: EngineInterface): Promise<void> {
  try {
    await $.command.run({ command: COMPACT_COMMAND, args: MARKER })
  } catch {
    // The host may refuse a command asked from inside a hook the turn waits
    // on: ask again once the turn is out and the session is idle.
    try {
      $.clock.after(0, () => {
        void $.command.run({ command: COMPACT_COMMAND, args: MARKER }).catch(() => undefined)
      })
    } catch {
      // Nothing else to try: a cut is an optimisation, not a repair.
    }
  }
}
