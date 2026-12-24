import type { EngineInterface } from 'claude-code'
import {
  pairingProblem,
  shadowHolds,
  shadowPath,
  shadowRead,
  shadowRecord,
  shadowRoot,
  COMPACT_COMMAND,
  GATE_SHARE,
  MARKER,
  NO_REPORT_GATE_SHARE,
  START_SHARE,
  URGENT_TOKENS,
  type Cut,
  type Row,
} from './plan'
import { readFoldRecord, type FoldRecord } from './archive'

export async function homeOf($: EngineInterface): Promise<string | undefined> {
  try {
    return (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE')) ?? undefined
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
  } catch {
    // No reading: the mod asks on its cadence and the hook decides.
  }
  return reading
}

/**
 * Where this mod stands down: `GATE_SHARE` of the count the engine reports it
 * summarizes at, or `NO_REPORT_GATE_SHARE` of the window when the engine
 * reports no count. Past that the summarizer is about to replace the
 * conversation anyway, so a cut would be undone.
 *
 * The share is there because the reported count is not the fire point: a host
 * compacts at a share of the context limit it is configured with. Measured
 * here, a 512k limit at 70% reports 479,000 and fires at 358,400 — the 80%
 * share puts the gate at 383,200 instead of 479,000, which is 25k past the
 * fire point rather than 121k past it. `bigGate` remains the hard ceiling.
 */
export function gateOf(reading: Reading, gate: number): number {
  const ceiling = reading.threshold
    ? Math.floor(reading.threshold * GATE_SHARE)
    : reading.window > 0
      ? Math.floor(reading.window * NO_REPORT_GATE_SHARE)
      : 0
  return ceiling > 0 ? Math.min(gate, ceiling) : gate
}

/**
 * The size this mod starts at, given the one it stands down at: `minTokens` when
 * the person set it, else a share that follows the engine's own count. A host
 * that says nothing about its window leaves only a fixed number.
 */
export function startOf(reading: Reading, gate: number, minTokens?: number): number {
  if (minTokens !== undefined) return minTokens
  return reading.threshold || reading.window > 0 ? Math.floor((gate * START_SHARE) / GATE_SHARE) : URGENT_TOKENS
}

/**
 * Whether a break the session's own view reports is only the replay's ordering.
 *
 * The host replays a message it preserved past a compaction, so that view can
 * hold a result before the call it answers. The list the engine sends carries
 * each pair the right way round. A break the wire list also shows is real; one
 * it does not show is the replay's, and standing down on it would refuse every
 * cut this session has left. A host that cannot produce the wire list is taken
 * at its word, as before.
 */
export async function replayOrdering($: EngineInterface, rows: readonly Row[]): Promise<boolean> {
  const wire = await rowsOf($, 'api')
  if (!wire) return false
  return pairingProblem(wire) === null && pairingProblem(rows) !== null
}

/** The call and result ids a list holds, whichever order the replay put them in. */
export function pairSignature(rows: readonly Row[]): string {
  const calls: string[] = []
  const results: string[] = []
  for (const row of rows) {
    for (const use of row.toolUses ?? []) calls.push(use.tool_use_id)
    for (const result of row.toolResults ?? []) results.push(result.tool_use_id)
  }
  calls.sort()
  results.sort()
  return `${calls.join(',')}|${results.join(',')}`
}

/** The session's own rows, or null when the host answers with none.
 *
 * `as: 'api'` asks for the list the engine puts on the wire. The two are not
 * the same list: this host replays a preserved message past a compaction, so
 * the session's own view can hold a call and its result in the other order,
 * while the request carries each pair the right way round. Only the wire list
 * says what the API would accept.
 */
export async function rowsOf($: EngineInterface, as?: 'api'): Promise<Row[] | null> {
  try {
    const rows = as === 'api' ? await $.session.messages({ as }) : await $.session.messages()
    return Array.isArray(rows) && rows.length > 0 ? (rows as unknown as Row[]) : null
  } catch {
    return null
  }
}

/**
 * The call ids whose result carries an image or a document beside its text.
 * The engine rebuilds a row it is handed back from `role`, `text` and its tool
 * blocks alone, so a result like that cannot be replaced with a card without
 * dropping what it holds. The plan leaves its whole row whole.
 */
export async function imageResultIds($: EngineInterface, agentId?: string): Promise<Set<string>> {
  const found = new Set<string>()
  try {
    const api = agentId === undefined
      ? await $.session.messages({ as: 'api' })
      : await $.session.messages({ as: 'api', agentId })
    if (!Array.isArray(api)) return found
    for (const message of api) {
      const content = (message as { content?: unknown }).content
      if (!Array.isArray(content)) continue
      for (const block of content) {
        const typed = block as { type?: string; tool_use_id?: string; content?: unknown }
        if (typed.type !== 'tool_result' || !typed.tool_use_id) continue
        const inner = typed.content
        if (
          Array.isArray(inner) &&
          inner.some((part) => {
            const kind = (part as { type?: string } | null)?.type
            return typeof kind === 'string' && kind !== 'text'
          })
        ) {
          found.add(typed.tool_use_id)
        }
      }
    }
  } catch {
    // No API form to read: the rows are used as given.
  }
  return found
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
