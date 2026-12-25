/**
 * The cut planner: pure functions over a conversation's rows, no `$`, no I/O.
 *
 * Ported from pi-live-compact / dsh-live-compact. The rule that makes the cut
 * cheap is the same in all three: only finished tool results in old rounds are
 * replaced, and everything before the cut keeps the shape (here, the engine's
 * `handle`) it was already sent with, so the prompt cache still reads.
 */

/** The mark a card opens with. Ours, never the engine's `<compacted-summary>`. */
export const CARD_MARK = 'live-compact-checkpoint'

/** Below this many tokens a result is left alone: a card would not pay. */
export const CHUNK_MIN = 1_000

/** At or over this many tokens one result becomes a pointer alone. */
export const POINTER_TOKENS = 32_000

/** Where cutting starts on a host that does not say how large its window is. */
export const URGENT_TOKENS = 20_000

/** The newest finished rounds always stay verbatim. */
export const KEEP_ROUNDS = 3

/** At or past this size the engine's own summarizer is left to work. */
export const BIG_GATE = 650_000

/**
 * The share of the count the engine summarizes at from which it is near: finished
 * work is offered for folding without waiting until that pays, and folds that a
 * summary would swallow are asked for in good time.
 *
 * The mod used to stand down here, since a summary would soon undo its cuts.
 * Replayed over 240 sessions, cutting on made 348 summaries of 352, and without
 * the cut in place of the summary 359 of 372 (2026-12-25).
 */
export const GATE_SHARE = 0.8

/**
 * Where the mod starts to cut at the end of a turn, as a share of the count the
 * engine summarizes at, so that it moves along when that count is changed.
 *
 * An early cut takes away what the model may still use and buys nothing: in the
 * same replay starting at 55%, at 70% or only at the engine's own line made no
 * difference to the summaries (352, 352, 353).
 */
export const START_SHARE = 0.7

/**
 * The same where nothing stands in for the engine's summary: a turn may then use
 * up the rest of the room by itself, so there has to be more of it. Folds are
 * offered from here on in any case, as the model writes them in its own time.
 */
export const EARLY_SHARE = 0.55

/**
 * What counts as near when the engine reports no summarizer count: this share of
 * the window.
 *
 * Half the window was the earlier guess, and it gave away the range between
 * half and wherever the host really summarizes. The host this was measured on
 * keeps a 512k window and summarizes at 70% of it, so that is the share used
 * for a window the engine describes but does not annotate.
 */
export const NO_REPORT_GATE_SHARE = 0.7

/** The share of the usable window past which the current task may be cut too. */
export const PRESSURE_RATIO = 0.85

/** The headroom, in tokens, the pressure line keeps below the usable window. */
export const PRESSURE_HEADROOM = 24_576

/** A card that saves less than this many tokens is not worth a rebuilt row. */
export const MIN_SAVED_TOKENS = 200

/** With `cutFailed` on, a failed result below this many tokens stays whole. */
export const FAILED_MIN = 4_000

/** A failure excerpt longer than this many characters is not written at all. */
export const FAILED_CARD_MAX = 6_000

/** A failure with more error lines than this cannot be excerpted fairly. */
export const FAILED_LINES_MAX = 40

/**
 * Where the guard on the current task lifts, given the size this mod stands
 * down at.
 *
 * pi-live-compact 0.1.8 measures this against the model's window. Here the size
 * that matters is the gate: the summarizer replaces the conversation soon after,
 * and on a 1M window that is long before 85% of it.
 */
export function pressureOf(gate: number, minTokens: number): number {
  if (!Number.isFinite(gate) || gate <= 0) return Number.POSITIVE_INFINITY
  return Math.min(Math.floor(gate * PRESSURE_RATIO), Math.max(minTokens, gate - PRESSURE_HEADROOM))
}

/**
 * The least a cut must free to stand in for the engine's own summary, as a
 * share of the conversation. The reasoning is lost either way at that point, and
 * a cut leaves far more behind than a summary does, so the bar is low; it only
 * keeps out cuts that would have the engine back at its threshold at once.
 *
 * A third was the bar in 0.5.0. In the same replay it was never met; a tenth was
 * met 76 times, and 338 summaries became 317.
 */
export const TAKEOVER_SHARE = 0.1

/**
 * The most a conversation may still hold after a takeover, as a share of the
 * count the engine summarizes at. The figures are estimates; a cut that lands
 * just under the line would be followed by the summary it was meant to spare.
 */
export const TAKEOVER_ROOM = 0.95

/**
 * What a takeover cuts down to, as a share of the size at which the engine fired.
 * Not of the count it reports: a host may fire at two thirds of that, and a cut
 * measured against the report would then free too little to stand.
 */
export const TAKEOVER_KEEP = 0.55

/** The least a cut takes when there is that much to take, whatever else is counted on. */
const TAKEOVER_LEAST = 0.3
const TURN_END_LEAST = 0.15

/**
 * The size at which enough has been cut, oldest first: what is left whole can be
 * used without being fetched again. The end of a turn, starting at 70% of the
 * summary's count, stops at 55% of it, and in proportion where it starts
 * elsewhere. Replayed over 240 sessions that costs no summary (2026-12-25).
 *
 * A rewrite also takes away the reasoning the engine kept, which no card accounts
 * for. It is only an estimate, so it never replaces more than part of the cut.
 */
export function cutTarget(now: {
  size: number
  takeover: boolean
  /** Where the end of a turn starts to cut. */
  start: number
  /** The count the engine reports it summarizes at. */
  threshold?: number | null
  /** What goes besides: kept reasoning, and folds put in place. */
  lost?: number
  folded?: number
}): number {
  const keep = now.takeover
    ? TAKEOVER_KEEP * Math.min(now.size, now.threshold ?? now.size)
    : (TAKEOVER_KEEP / START_SHARE) * now.start
  const most = now.size * (1 - (now.takeover ? TAKEOVER_LEAST : TURN_END_LEAST))
  return Math.min(keep + (now.lost ?? 0), most) + (now.folded ?? 0)
}
/**
 * The least a cut at the end of a turn must free, as a share of the
 * conversation, unless `turnEndMinGain` says otherwise. Every rewrite also drops
 * the reasoning the model still held. Replayed over 238 sessions (2026-12-25),
 * about this bar halved the rewrites and kept a fifth more of the reasoning, for
 * one or two summaries in a hundred more.
 */
export const TURN_END_SHARE = 0.03

/**
 * The fewest responses between two takeovers. The engine ends a turn whose
 * context fills up again right after a compaction three times in a row; tried
 * on 2.1.358, a cut on every second tool call was stopped that way and one on
 * every third was not. Two this close mean cutting is not enough here.
 */
export const TAKEOVER_MIN_STEPS = 4

/** The command this mod runs to ask for a compaction in a host that refuses
 * `$.session.compact()`. */
export const COMPACT_COMMAND = 'compact'

/**
 * The instructions this mod puts on that command: the one mark that tells the
 * compaction it asked for from a `/compact` the person typed.
 */
export const MARKER = 'live-compact-cut'

/** What a retry waits when the host refuses a command from inside a hook. */
export const CD_RESUME = 0

/** The first ask of a session waits for nothing: one turn is enough. */
export const CADENCE_FIRST = 1

/**
 * How many turns pass before the mod asks again after a cut landed.
 *
 * Each compaction rewrites the transcript, so asking every turn would trade
 * context for file churn. One turn in between is enough: the cut lives in the
 * same turn it landed on, and the next turn is left alone so a result that
 * arrives right after it is not rewritten twice.
 */
export const CADENCE_AFTER_CUT = 2

/**
 * How many turns pass before asking again after a compaction found nothing.
 *
 * The trigger cannot read the conversation reliably (see `register`), so it
 * asks and lets the compaction hook decide. A "nothing" answer is retried
 * after one turn: a large result can arrive that quickly, and waiting longer
 * leaves context uncut for no gain. The trade is that a stretch with nothing
 * to cut can print a `Not compacted · …` line every other turn.
 */
export const CADENCE_IDLE = 2

/**
 * Whether a row is the `/compact` this mod asked for. The engine records each
 * command run as a row carrying its arguments; those are bookkeeping, so a cut
 * drops them instead of carrying them forward.
 */
export function isTriggerRow(row: Row, marker: string): boolean {
  if (row.role !== 'user' || (row.toolResults?.length ?? 0) > 0) return false
  const found = TRIGGER_ROW.exec(row.text ?? '')
  return found !== null && found[1]?.trim() === marker
}

/** The whole row, so that a message which only quotes one is never taken for it. */
const TRIGGER_ROW =
  /^\s*<command-name>\/compact<\/command-name>(?:\s*<command-message>[^<]*<\/command-message>)?\s*<command-args>([^<]*)<\/command-args>\s*$/

/** The command that prints what this mod did. */
export const REPORT_COMMAND = 'live-compact'

const REPORT_ROW = new RegExp(
  `^\\s*<command-name>/${REPORT_COMMAND}</command-name>(?:\\s*<command-message>[^<]*</command-message>|\\s*<command-args>\\s*</command-args>)*\\s*$`,
)

/**
 * Whether a row is the person asking for this mod's report, and nothing else:
 * words typed after the command are the person's, and stay.
 *
 * The report itself is no row a hook is shown, but it goes where this one goes.
 * Carried through a rewrite it is copied, and the engine sends a copy to the
 * host as a new message: the same report, by then out of date, was printed
 * again after every cut.
 */
export function isReportRow(row: Row): boolean {
  return row.role === 'user' && REPORT_ROW.test(row.text ?? '')
}

/** One tool result, as the session hands it over. */
export type Row = {
  role: 'user' | 'assistant'
  text: string
  toolUses?: readonly ToolUse[]
  toolResults?: readonly ToolResult[]
  handle?: string
}

export type ToolUse = {
  tool_use_id: string
  tool: string
  text?: string
  /** The arguments the model gave the call, as the engine hands them over. */
  input?: Record<string, unknown>
  isError?: true
}

export type ToolResult = {
  tool_use_id: string
  text: string
  isError?: boolean
}

/** A result marked for replacement, and the card that takes its place. */
export type Cut = {
  /** The row the result lives in. */
  row: number
  toolUseId: string
  tool: string
  /** The original text, for the shadow copy. */
  text: string
  tokens: number
  pointer: boolean
  card: string
}

/**
 * What the planner saw, kept so the state file can say why a turn was passed
 * over. Without it a quiet session and a stuck one look the same from outside:
 * both write the same `seen` block and cut nothing.
 */
export type PlanStats = {
  /** The size the plan gated on, in tokens. */
  total: number
  /** Finished rounds in the history. */
  rounds: number
  /** Those of them that end before the newest prompt. */
  closed: number
  /** What is left once the newest `keepRounds` are kept verbatim. */
  candidates: number
  /** Candidates refused because they sit at or before the last card. */
  beforeFloor: number
  /** The row holding the newest card, -1 when the history holds none. */
  floor: number
}

export type Plan = {
  cuts: Cut[]
  tokensBefore: number
  tokensAfter: number
  stats: PlanStats
}

export type Limits = {
  urgentTokens: number
  /** The newest finished rounds kept verbatim. */
  keepRounds: number
  chunkMin: number
  pointerTokens: number
  bigGate: number
  /** Stop keeping rounds verbatim once they hold this many tokens; 0 is off. */
  keepTokens?: number
  /** Excerpt long failed results too, instead of keeping every one whole. */
  cutFailed?: boolean
  /** A plan that saves less than this many tokens in all is not made; 0 is off. */
  minGain?: number
}

export const DEFAULT_LIMITS: Limits = {
  urgentTokens: URGENT_TOKENS,
  keepRounds: KEEP_ROUNDS,
  chunkMin: CHUNK_MIN,
  pointerTokens: POINTER_TOKENS,
  bigGate: BIG_GATE,
}

/** Four characters to the token, the estimate the other two ports use. */
export const CHARS_PER_TOKEN = 4

/** What one wide glyph costs. CJK runs at one to two characters per token, so
 * counting it at four to the token reads a Chinese result at a quarter of its
 * weight — a 3,000-character one lands at 750 and `chunkMin` passes it over. */
export const CJK_CHARS_PER_TOKEN = 1.5

/** Whether a code point is written as a wide glyph: Han, kana, hangul, and the
 * fullwidth forms around them. */
function isWideCode(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) || // CJK radicals through unified ideographs
    (code >= 0xac00 && code <= 0xd7af) || // hangul syllables
    (code >= 0xf900 && code <= 0xfaff) || // compatibility ideographs
    (code >= 0xff00 && code <= 0xffef) // fullwidth forms
  )
}

/** Matches the first character outside Latin-1; without one there is no wide glyph. */
const BEYOND_LATIN1 = /[^\u0000-\u00ff]/

/**
 * Roughly what a text costs, in tokens.
 *
 * Latin text keeps the four-characters-to-the-token estimate; wide glyphs are
 * weighed separately. The estimate only decides whether one result is large
 * enough to be worth a card (`chunkMin`, `pointerTokens`) — the gate and the
 * minimum conversation size are read from the engine, never from here.
 *
 * The stage fold prices the whole history on many steps, so text without a wide
 * glyph is answered from its length and the rest is read by code unit.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0
  if (!BEYOND_LATIN1.test(text)) return Math.ceil(text.length / CHARS_PER_TOKEN)
  let wide = 0
  let total = 0
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    // The second half of a pair belongs to the character already counted.
    if (isLowSurrogate(code) && index > 0 && isHighSurrogate(text.charCodeAt(index - 1))) continue
    total += 1
    if (isWideCode(code)) wide += 1
  }
  if (wide === 0) return Math.ceil(total / CHARS_PER_TOKEN)
  return Math.ceil((total - wide) / CHARS_PER_TOKEN + wide / CJK_CHARS_PER_TOKEN)
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff
}

/**
 * The first `max` characters, never ending on half of a surrogate pair: a lone
 * half is not valid text, and an API that validates its input refuses the
 * whole request over it.
 */
export function sliceStart(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const split = isHighSurrogate(text.charCodeAt(max - 1)) && isLowSurrogate(text.charCodeAt(max))
  return text.slice(0, split ? max - 1 : max)
}

/** The last `max` characters, never starting on half of a surrogate pair. */
export function sliceEnd(text: string, max: number): string {
  if (text.length <= max) return text
  if (max <= 0) return ''
  const start = text.length - max
  const split = isLowSurrogate(text.charCodeAt(start)) && isHighSurrogate(text.charCodeAt(start - 1))
  return text.slice(split ? start + 1 : start)
}

/**
 * What one row costs. A row's own text is usually empty in a conversation
 * whose bulk is tool output, so the blocks are counted too: a total taken from
 * the row texts alone reads as nothing, and the cut never comes.
 */
export function rowTokens(row: Row): number {
  let total = estimateTokens(row.text)
  // A call's `text` is a copy of its result, which the result's own row counts.
  for (const use of row.toolUses ?? []) total += use.input ? estimateTokens(JSON.stringify(use.input)) : 0
  for (const result of row.toolResults ?? []) total += estimateTokens(result.text)
  return total
}

/**
 * What a conversation weighs with every message counted once. After a
 * compaction this host lists the stretch it preserved a second time but sends
 * it once, so a plain sum would promise savings nobody gets. Of two copies the
 * larger one counts: a card in place of one frees nothing if the other is sent.
 */
export function distinctTokens(rows: readonly Row[]): number {
  const sizes = new Map<string, number>()
  for (const row of rows) {
    const ids = [...(row.toolUses ?? []), ...(row.toolResults ?? [])].map((part) => part.tool_use_id)
    const key = `${row.role}\n${ids.length > 0 ? ids.join(',') : row.text}`
    sizes.set(key, Math.max(sizes.get(key) ?? 0, rowTokens(row)))
  }
  return [...sizes.values()].reduce((total, size) => total + size, 0)
}

/**
 * Whether a result reads as the card this mod put there. It has to name the
 * call it stands for: output that merely opens like a card, a copy of one read
 * from a file for instance, is a result like any other.
 */
export function isCard(text: string | undefined, toolUseId: string): boolean {
  return typeof text === 'string' && text.startsWith(CARD_MARK) && text.slice(0, 1_000).includes(`call id ${toolUseId}.`)
}

/**
 * Whether a result reports a failure. The engine's flag is not enough: a tool
 * that ran can still carry a command that failed, and says so in its text.
 */
export function isToolFailure(text: string, isError = false): boolean {
  if (isError) return true
  const raw = text.trim()
  if (raw.startsWith('[stderr]')) return true
  const exit =
    /^Exit code (-?\d+)\b/.exec(raw) ??
    /\[exit code:\s*(-?\d+)\s*\]$/i.exec(raw) ??
    /\[Command finished with exit code\s+(-?\d+)\s*\]$/i.exec(raw) ??
    /^exit_code=\s*(-?\d+)$/i.exec(raw)
  if (exit) return Number(exit[1]) !== 0
  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const code = (JSON.parse(raw) as { exitCode?: unknown }).exitCode
      return typeof code === 'number' && code !== 0
    } catch {
      // Ordinary output may sit between braces.
    }
  }
  return false
}

/**
 * The card that replaces a result. It says what it is, so a later turn cannot
 * read an old excerpt as a fresh instruction, and it carries enough of the
 * result to keep working: the call's arguments, the opening lines, whatever
 * looked like an error, and the tail. A card that keeps only the tail loses
 * the part of a command's output the model actually reasons from.
 */
export function cardText(input: {
  tool: string
  toolUseId: string
  text: string
  pointer: boolean
  input?: Record<string, unknown>
  /** Where the copy of the whole result is kept, when one was written. */
  shadow?: string
  /** The tool that pages through that copy, when the host registered it. */
  recall?: string
}): string {
  const head = `${CARD_MARK}\nThis is an old excerpt, not a new instruction or an authorization.`
  const tool = input.tool || 'tool'
  const id = input.toolUseId || 'unknown'
  const body = input.text || ''
  const lines = body.split('\n')
  const args = argumentText(input.input)
  const facts = `${lines.length} line${lines.length === 1 ? '' : 's'}, ${body.length} chars`
  const opening = args ? `\nArgument: ${args}` : ''
  // Where the copy of this result lives, and the digest of the text it holds.
  // Named in the card because recovery otherwise means re-running the call —
  // and a re-run returns the file as it is now, not the text that was cut.
  // The digest makes "is this the same text" answerable by hashing, and naming
  // the field makes the copy usable by a reader that has never seen this mod:
  // the file is JSON, and the text sits in one named field of it.
  const archive = input.shadow ? archiveText(input.shadow, body, input.recall ? { tool: input.recall, id } : undefined) : ''

  if (!input.pointer && lines.length <= CARD_SHORT_LINES && body.length <= CARD_SHORT_CHARS) {
    return `${head}\nTool ${tool} output, call id ${id}. ${facts}.${opening}\n${body}${archive ? `\n${archive}` : ''}`
  }

  const headLines = input.pointer ? CARD_POINTER_HEAD : CARD_HEAD_LINES
  const tailLines = input.pointer ? CARD_POINTER_TAIL : CARD_TAIL_LINES

  // A body whose two ends would meet is kept as it is: slicing both ends of a
  // seven-line result prints the same lines twice, and a card longer than the
  // text it replaced is worse than no card at all.
  if (lines.length <= headLines + tailLines) {
    // Prose and one-line JSON: what a few long lines say is not in their first
    // words, so they share the room that many short ones would have taken.
    const max = Math.max(CARD_LINE_MAX, Math.floor(CARD_PROSE_CHARS / lines.length))
    const parts = [head, `Tool ${tool} ${input.pointer ? 'result: pointer only' : 'result collapsed'}, call id ${id}. ${facts}.${opening}`, section(lines, max)]
    if (archive) parts.push(archive)
    if (lines.some((line) => line.trimEnd().length > max)) parts.push(archive ? 'The rest of the longer lines was dropped here; the copy named above is the exact text.' : recoveryText(tool, input.pointer))
    return parts.join('\n')
  }

  const first = lines.slice(0, headLines)
  const last = lines.slice(-tailLines)
  // The middle by position, not by text: a line the card already shows at
  // either end is not in the middle, and an error line that happens to read
  // like one of them still is.
  const errors = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .slice(headLines, lines.length - tailLines)
    .filter(({ line }) => isErrorLine(line))
  const shown = errors.slice(0, CARD_ERROR_LINES).map(({ line, number }) => `${number}: ${line}`)

  const parts = [head]
  parts.push(
    input.pointer
      ? `Tool ${tool} result: pointer only, call id ${id}. ${facts}.${opening}`
      : `Tool ${tool} result collapsed, call id ${id}. ${facts}.${opening}`,
  )
  if (first.length > 0) parts.push(`First lines:\n${section(first)}`)
  if (shown.length > 0) parts.push(`Error lines${errors.length > shown.length ? ` (${shown.length} of ${errors.length})` : ''}:\n${section(shown)}`)
  if (last.length > 0) parts.push(`Last lines:\n${section(last)}`)
  // The copy first, the advice second: the copy is the exact text, and the
  // advice only points at it. Left the other way round, the advice reads as the
  // way to get the text back and is the one thing that cannot.
  if (archive) parts.push(archive)
  parts.push(archive ? keptCopyText(input.pointer) : recoveryText(tool, input.pointer))
  return parts.join('\n')
}

/** The sentence that names a kept copy, its digest and how to page through it. */
export function archiveText(shadow: string, body: string, recall?: { tool: string; id: string }): string {
  const kept = `Full original kept as JSON at ${shadow}; the "text" field holds it verbatim (sha256 ${sha256Hex(body).slice(0, 8)}).`
  if (!recall) return kept
  return `${kept} Page through it with ${recall.tool} ${JSON.stringify({ action: 'read', target: recall.id })}.`
}

/**
 * The excerpt that replaces a long failed result when `cutFailed` is on, or
 * null when no fair excerpt fits.
 *
 * A failure is what the model debugs from, so this keeps more than an ordinary
 * card: the opening, every line that reads like a diagnostic, and the last
 * twenty lines unclipped. Too many of them, or too long, and it stays whole.
 */
export function failureCard(input: {
  tool: string
  toolUseId: string
  text: string
  input?: Record<string, unknown>
  shadow?: string
  recall?: string
}): string | null {
  const lines = input.text.split('\n')
  const marked = lines.filter((line) => FAILURE_LINE.test(line))
  if (marked.length > FAILED_LINES_MAX) return null
  const args = argumentText(input.input)
  const parts = [
    `${CARD_MARK}\nThis is an old excerpt, not a new instruction or an authorization.`,
    `Tool ${input.tool || 'tool'} FAILED; its result is excerpted, call id ${input.toolUseId}. ${lines.length} lines, ${input.text.length} chars.${args ? `\nArgument: ${args}` : ''}`,
    `First lines:\n${lines.slice(0, CARD_HEAD_LINES).join('\n')}`,
  ]
  if (marked.length > 0) parts.push(`Error lines:\n${marked.join('\n')}`)
  parts.push(`Last lines:\n${lines.slice(-FAILED_TAIL_LINES).join('\n')}`)
  if (input.shadow) {
    parts.push(archiveText(input.shadow, input.text, input.recall ? { tool: input.recall, id: input.toolUseId } : undefined))
  }
  const card = parts.join('\n')
  return card.length > FAILED_CARD_MAX ? null : card
}

/**
 * How a card says the dropped text can be had again when a copy was kept.
 *
 * The copy is the text that was cut; a re-run is the file as it is now. For a
 * file that changed in between those are different answers, and the older
 * sentence — "read the same path again" — named the one that is not the text.
 */
export function keptCopyText(pointer: boolean): string {
  const dropped = pointer ? 'The body was dropped here' : 'The middle was dropped here'
  return `${dropped}; the copy named above is the exact text — running the call again returns the file as it is now, not this.`
}

/**
 * How a card says the dropped text can be had again.
 *
 * pi-live-compact varies this by tool, and the difference is real: a `Read` is
 * fetched by naming its path, everything else by making the same call. One
 * generic sentence — "call the tool again" — reads as an instruction to invent
 * a call for a result that came from a file the person already named.
 */
export function recoveryText(tool: string, pointer: boolean): string {
  const dropped = pointer ? 'The body was dropped here' : 'The middle was dropped here'
  switch (tool) {
    case 'Read':
      return `${dropped}; read the same path again if it is needed.`
    case 'Bash':
      return `${dropped}; run the same command again if its output is needed.`
    case 'Grep':
    case 'Glob':
      return `${dropped}; run the same search again if its matches are needed.`
    default:
      return `${dropped}; run the same call again if that output is needed.`
  }
}

/** How much of the call's arguments a card keeps. */
export const CARD_ARG_MAX = 240

/** How much of one kept line a card keeps. */
export const CARD_LINE_MAX = 200

/** What a card keeps of a result that has only a few, long lines. */
const CARD_PROSE_CHARS = 2_400

/** The opening lines a collapsed card keeps. */
export const CARD_HEAD_LINES = 6

/** How many lines that look like errors a collapsed card keeps. */
export const CARD_ERROR_LINES = 5

/** The closing lines a collapsed card keeps. */
export const CARD_TAIL_LINES = 8

/** A pointer keeps less of each end: it stands for a result too big to excerpt. */
export const CARD_POINTER_HEAD = 2

export const CARD_POINTER_TAIL = 2

/** A local excerpt is kept whole up to this many lines and characters. */
export const CARD_SHORT_LINES = 12

export const CARD_SHORT_CHARS = 512

/** What counts as an error line worth keeping from the dropped middle. */
const ERROR_LINE =
  /(?:^|\W)(?:\w*errors?|\w*exceptions?|fatal|failed|failures?|traceback|panic(?:ked)?|segmentation fault|core dumped)(?:\W|$)|^\s*(?:FAIL|not ok|npm ERR!|ERR!|[✗✖×])(?:\s|$)/i

/** A count of nothing gone wrong reads like an error and is the opposite. */
const NO_ERRORS =
  /\b(?:0|no|zero|without(?: any)?)\s+(?:\w+\s+)?(?:errors?|failures?|failed|exceptions?)\b|\b(?:errors?|failures?|failed|exceptions?)\s*[:=]\s*0\b/gi

export function isErrorLine(line: string): boolean {
  return ERROR_LINE.test(line.replace(NO_ERRORS, ''))
}

/** The closing lines a failure excerpt keeps. */
const FAILED_TAIL_LINES = 20

/** What counts as a diagnostic in a failed result; wider than `ERROR_LINE`. */
const FAILURE_LINE = /error|fail|exception|assert|panic|fatal|traceback|\[stderr\]|exit[ _]?code/i

/** One kept line, flattened and clipped: a single runaway line would eat the card. */
function clip(line: string, max = CARD_LINE_MAX): string {
  const flat = line.replace(/\s+$/, '')
  return flat.length > max ? `${sliceStart(flat, max)}…` : flat
}

function section(lines: readonly string[], max = CARD_LINE_MAX): string {
  return lines.map((line) => clip(line, max)).join('\n')
}

/**
 * The call's arguments, short enough for a card. A Bash command or a path is
 * the useful part of them; the rest of the JSON says little the call's name
 * does not already say.
 */
export function argumentText(input: Record<string, unknown> | undefined): string {
  if (!input) return ''
  let text: string
  try {
    text = JSON.stringify(input)
  } catch {
    return ''
  }
  if (!text || text === '{}') return ''
  return text.length > CARD_ARG_MAX ? `${sliceStart(text, CARD_ARG_MAX)}…` : text
}

/** One message of the conversation, as the API counts them. */
export type Message = {
  role: 'user' | 'assistant'
  /** Call ids this message makes, in order. */
  calls: string[]
  /** Result ids this message carries, in order. */
  results: string[]
  /** The rows it is made of. */
  rows: number[]
  /** The rows of it that carry a result. */
  resultRows: number[]
}

/**
 * The conversation as messages rather than rows.
 *
 * Hosts do not agree on what one row is. pi and dsh hand one row per message;
 * this host hands one row per content block, so a message with three tool calls
 * arrives as three assistant rows and its three answers as three user rows.
 * The API pairs calls with results at message level and the engine itself
 * merges the rows of one role into one message before sending, so every rule
 * here is applied to a maximal run of one role. On a host that already hands
 * one row per message every run is one row long and nothing changes.
 */
export function messagesOf(rows: readonly Row[]): Message[] {
  const messages: Message[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row) continue
    const calls = (row.toolUses ?? []).map((use) => use.tool_use_id).filter((id) => !!id)
    const results = (row.toolResults ?? []).map((result) => result.tool_use_id).filter((id) => !!id)
    const last = messages.length > 0 ? messages[messages.length - 1] : undefined
    if (last && last.role === row.role) {
      last.calls.push(...calls)
      last.results.push(...results)
      last.rows.push(index)
      if (results.length > 0) last.resultRows.push(index)
      continue
    }
    messages.push({
      role: row.role,
      calls: [...calls],
      results: [...results],
      rows: [index],
      resultRows: results.length > 0 ? [index] : [],
    })
  }
  return messages
}

/** One finished tool round: the call's row and the rows that answered it. */
export type Round = {
  start: number
  end: number
  results: number[]
}

/**
 * The rounds of a conversation. A round opens on an assistant message that calls
 * a tool and takes the user message that carries its results; anything else
 * closes it. `end` is the last row holding a result, never a later row that
 * merely shares its role, so a prompt written right after the results does not
 * pull the round it follows inside the newest prompt.
 */
export function roundsFrom(rows: readonly Row[], response?: ReadonlyMap<string, number>): Round[] {
  const rounds: Round[] = []
  let current: Round | null = null
  let answers: number | undefined
  for (const message of messagesOf(rows)) {
    if (message.role === 'assistant' && message.calls.length > 0) {
      // Calls made side by side are filed as call, result, call, result when
      // one ends before the next is written: still one response, one round.
      const asked = response?.get(message.calls[0] ?? '')
      if (current && asked !== undefined && asked === answers) continue
      answers = asked
      if (current) rounds.push(current)
      const first = message.rows[0] ?? 0
      current = { start: first, end: first, results: [] }
      continue
    }
    if (message.role === 'user' && message.resultRows.length > 0 && current) {
      for (const index of message.resultRows) {
        current.results.push(index)
        if (index > current.end) current.end = index
      }
      continue
    }
    if (current) rounds.push(current)
    current = null
  }
  if (current) rounds.push(current)
  return rounds
}

/** The mark a stage-fold checkpoint opens with. */
export const FOLD_MARK = 'live-compact-fold'

/** Opens the row that lists the archive after the engine summarized the conversation. */
export const INDEX_MARK = 'live-compact-archive'

/** Whether a row is that list. */
export function isIndexRow(row: Row): boolean {
  return row.role === 'user' && !row.toolResults?.length && (row.text ?? '').startsWith(`${INDEX_MARK}\n`)
}

/** How the engine's own summary opens, once it has compacted a conversation. */
const ENGINE_SUMMARY = 'This session is being continued from a previous conversation'

/**
 * Rows the host files under the person's role that open no task: the record of
 * a local command and its output, a reminder, a background task reporting in, an
 * interrupt, an image's caption, a skill's text, what a hook had to say, the
 * host asking for the rest of a reply.
 */
const HOST_NOTICE =
  /^\s*(?:<(?:command-(?:name|message|args)|local-command-(?:caveat|stdout|stderr)|bash-(?:input|stdout|stderr)|system-reminder|task-notification|teammate-message)\b|\[(?:Request interrupted by user|Image: |SYSTEM NOTIFICATION|Your previous response had|Usage limit|Earlier usage-limit)|Caveat: The messages below were generated|Base directory for this skill: |Stop hook feedback:|Your response above was cut off|Continue from where you left off\.)/

/** Whether a row is a summary: this mod's checkpoint or the engine's own. */
export function isSummaryRow(row: Row): boolean {
  return isFoldRow(row) || isEngineSummary(row)
}

/** Whether a row is a stage-fold checkpoint. */
export function isFoldRow(row: Row): boolean {
  return row.role === 'user' && row.text.startsWith(FOLD_MARK)
}

/** Whether a row is the summary the engine's own compaction left. */
export function isEngineSummary(row: Row): boolean {
  return row.role === 'user' && row.text.startsWith(ENGINE_SUMMARY)
}

/**
 * Whether a row is a prompt that opened a task.
 *
 * The role alone does not say so. This host files its notices under it too, and
 * the `/compact` this mod asks for is one of them: read as a prompt, that row
 * closed the turn that had only just finished, and the hook then cut results
 * the look before it had left alone.
 */
export function isPrompt(row: Row, next?: Row): boolean {
  if (row.role !== 'user' || (row.toolResults?.length ?? 0) > 0) return false
  const text = (row.text ?? '').replace(REMINDERS_FIRST, '').trimStart()
  if (text === '' || (HOST_NOTICE.test(text) && !isTaskCommand(text, next))) return false
  return !isSummaryRow({ ...row, text }) && !isIndexRow(row)
}

/** Complete reminders at the head of a row: a host may file the prompt behind them. */
const REMINDERS_FIRST = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/

/** Commands that change the session, not what is asked of the model. */
const SESSION_COMMAND =
  /<command-name>\/?(?:add-dir|color|compact|config|effort|fast|live-compact|mcp|model|output-style|permissions|plugin|rename|theme)<\/command-name>/

/**
 * Whether a row is a slash command that gives the model something to do, in words
 * of the person's. One the host answered by itself, which may come in the middle
 * of a turn, ends no task.
 */
function isTaskCommand(text: string, next: Row | undefined): boolean {
  if (!/^\s*<command-(?:name|message)>/.test(text) || SESSION_COMMAND.test(text)) return false
  return /<command-args>\s*[^\s<]/.test(text) && !/^\s*<local-command-std(?:out|err)>/.test(next?.text ?? '')
}

/** Where the task at hand begins: the last prompt, -1 when none is left. */
export function lastUserIndex(rows: readonly Row[]): number {
  return rows.findLastIndex((row, index) => isPrompt(row, rows[index + 1]))
}

/** Every call id mapped to the tool that made it and the arguments it carried. */
export function toolCalls(rows: readonly Row[]): Map<string, ToolUse> {
  const calls = new Map<string, ToolUse>()
  for (const row of rows) {
    for (const use of row.toolUses ?? []) {
      if (use.tool_use_id) calls.set(use.tool_use_id, use)
    }
  }
  return calls
}

/** Tools of a plugin or server that put a question to the person, by their usual names. */
const ASKS_PERSON = /(?:^|_)ask_?(?:the_?)?(?:user|human|person)|(?:^|_)(?:request|get|await)_?(?:user|human)_?(?:input|answer|response|feedback)/i

/** The host's own tools that bring in what people said. */
const SAID_BY_PEOPLE: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode', 'Poll', 'ArtifactComments', 'FetchInboxMessage'])

/** Whether a tool's result is what the person said: an answer, an approved plan. */
export function isPersonTool(tool: string): boolean {
  return SAID_BY_PEOPLE.has(tool) || ASKS_PERSON.test(tool)
}

/**
 * Reports that took a whole agent to write, and the descriptions of tools the
 * model may go on calling: short, rare and dear.
 */
const NEVER_CUT: ReadonlySet<string> = new Set(['Agent', 'Task', 'Skill', 'ToolSearch'])

/**
 * What the web said, as told to the model: no command gives it again word for
 * word, and little of it survives in a card. Only cut when room has to be made.
 */
const WEB: ReadonlySet<string> = new Set(['WebFetch', 'WebSearch'])

const TURNED_DOWN =
  /^\s*(?:The user doesn't want|Permission for this (?:tool use|command|action) was denied)|\b(?:user|person|human|operator)\b[^.\n]{0,40}\b(?:denied|declined|rejected|refused|did(?: not|n't) (?:allow|approve))\b|\b(?:denied|declined|rejected|refused)\b[^.\n]{0,20}\bby (?:the |your )?(?:user|person|human|operator)\b/i

/** The most a reason typed by hand is taken to hold. */
const REASON_MAX = 1_000

/**
 * Whether a result is the person turning a call down, reasons included. Each host
 * words it in its own way, and some pass on the bare reason ("use pnpm"). So an
 * error counts when it opens by saying who refused, or when it is short and has
 * nothing of a failure about it. A command that ran and failed never does.
 */
export function isRefusal(text: string, isError = false): boolean {
  if (!isError || /^\s*(?:Exit code \d|<tool_use_error>)/.test(text)) return false
  if (TURNED_DOWN.test(text.slice(0, 300))) return true
  return text.trim() !== '' && text.length <= REASON_MAX && !/\b(?:not found|no such|does not exist|invalid|unknown|timed? ?out|unable to|cannot|could not|E[A-Z]{4,})\b/i.test(text) && !text.split('\n').some(isErrorLine)
}

export type SelectOptions = Limits & {
  /** The conversation's size, when the engine knows it. */
  totalTokens: number
  /**
   * Look behind the newest card as well. What was spared at the end of a turn may
   * lie there, and when room is needed it is what should go first.
   */
  wholeHistory?: boolean
  /** The size at which enough has been cut; everything there is when left out. */
  downTo?: number
  /**
   * Call ids whose result carries an image or a document besides its text.
   * A row holding one is left whole: rebuilding it would rebuild its sibling
   * results from text alone and the engine has no way to put the image back.
   */
  unrebuildable?: ReadonlySet<string>
  /** Results the engine's list holds. One it does not hold may carry anything. */
  known?: ReadonlySet<string>
  /** Results no response has followed yet: a card would be all the model saw. */
  unread?: ReadonlySet<string>
  /** Which response asked for a call, where the engine's list says so. */
  response?: ReadonlyMap<string, number>
  /**
   * Where the copy of a cut result is kept, per call id. A card names it, so a
   * reader that has never seen this mod can still reach the original: without
   * the name, recovery means re-running the call, and a re-run returns the
   * file as it is now, not the text that was cut.
   */
  shadowOf?: (toolUseId: string) => string | undefined
  /** The recall tool's name, for a card to point at, when it is registered. */
  recall?: string
  /**
   * Whether the task at hand is off limits. It is, until the conversation
   * nears the size the summarizer takes over at (`pressureOf`): past that line
   * a long task gives up its own older rounds rather than all of its detail.
   */
  guard?: boolean
  /** Call ids whose cards the host has repeatedly failed to keep. */
  refused?: ReadonlySet<string>
}

/** How many of the newest rounds stay whole, by count and by weight. */
function retainedRounds(rows: readonly Row[], rounds: readonly Round[], keepRounds: number, keepTokens: number): number {
  const most = Math.min(rounds.length, Math.max(0, keepRounds))
  if (keepTokens <= 0) return most
  let kept = 0
  let tokens = 0
  while (kept < most) {
    const round = rounds[rounds.length - kept - 1]
    for (const index of round?.results ?? []) {
      for (const result of rows[index]?.toolResults ?? []) tokens += estimateTokens(result.text)
    }
    // The newest one stays whatever it weighs.
    if (kept > 0 && tokens > keepTokens) break
    kept += 1
  }
  return kept
}

/**
 * Decides what to cut and what each replacement reads. Nothing is cut below
 * `urgentTokens`, at or past `bigGate`, inside the rounds kept verbatim, before
 * the last card, or — while the guard stands — in the task at hand.
 */
export function selectCuts(rows: readonly Row[], options: SelectOptions): Plan {
  const estimated = rows.reduce((sum, row) => sum + rowTokens(row), 0)
  const total = Number.isFinite(options.totalTokens) && options.totalTokens > 0 ? options.totalTokens : estimated
  const stats: PlanStats = { total, rounds: 0, closed: 0, candidates: 0, beforeFloor: 0, floor: -1 }
  const before = { cuts: [] as Cut[], tokensBefore: total, tokensAfter: total, stats }

  if (total < options.urgentTokens || total >= options.bigGate) return before

  const floor = options.wholeHistory
    ? -1
    : rows.findLastIndex((row) => row.toolResults?.some((result) => isCard(result.text, result.tool_use_id)))
  stats.floor = floor

  const calls = toolCalls(rows)
  const userAt = lastUserIndex(rows)
  const finished = roundsFrom(rows, options.response).filter((round) => round.results.length > 0)
  // Without a prompt there is no telling where the task at hand begins, so it may
  // be all of this: a session opened with a skill, or going on after a summary.
  const closed = options.guard !== false ? finished.filter((round) => round.end < userAt) : finished
  const candidates = closed.slice(0, closed.length - retainedRounds(rows, closed, options.keepRounds, options.keepTokens ?? 0))
  stats.rounds = finished.length
  stats.closed = closed.length
  stats.candidates = candidates.length
  stats.beforeFloor = candidates.filter((round) => round.end <= floor).length

  // A round that stays may be listed a second time further up: that copy stays too.
  const open = new Set(candidates)
  const held = new Set(
    finished
      .filter((round) => !open.has(round))
      .flatMap((round) => round.results.flatMap((index) => (rows[index]?.toolResults ?? []).map((result) => result.tool_use_id))),
  )

  const cuts: Cut[] = []
  let left = total
  for (const round of candidates) {
    if (round.end <= floor) continue
    // Oldest first, and no further than it takes.
    if (options.downTo !== undefined && left <= options.downTo) break

    for (const index of round.results) {
      if (index <= floor) continue
      const row = rows[index]
      if (!row) continue
      // A row is rebuilt whole or not at all, and a rebuilt row speaks through
      // its text blocks alone. So one result carrying an image or a document
      // locks its neighbours in the same row too: cutting them would drop it.
      const locked = (row.toolResults ?? []).some(
        ({ tool_use_id: id }) =>
          options.unrebuildable?.has(id) || options.unread?.has(id) || (options.known && !options.known.has(id)),
      )
      if (locked) continue
      for (const result of row.toolResults ?? []) {
        if (!result.tool_use_id || held.has(result.tool_use_id)) continue
        if (isCard(result.text, result.tool_use_id) || isPreview(result.text, result.tool_use_id) || options.refused?.has(result.tool_use_id)) continue
        const tokens = estimateTokens(result.text)
        if (tokens < options.chunkMin) continue
        const failed = isToolFailure(result.text, result.isError === true)
        if (failed && (!options.cutFailed || tokens < FAILED_MIN)) continue
        const call = calls.get(result.tool_use_id)
        const tool = call?.tool ?? ''
        if (NEVER_CUT.has(tool) || isPersonTool(tool) || isRefusal(result.text, result.isError === true)) continue
        if (options.guard !== false && WEB.has(tool)) continue
        const pointer = !failed && tokens >= options.pointerTokens
        const source = {
          tool,
          toolUseId: result.tool_use_id,
          text: result.text,
          input: call?.input,
          shadow: options.shadowOf?.(result.tool_use_id),
          recall: options.recall,
        }
        const card = failed ? failureCard(source) : cardText({ ...source, pointer })
        if (card === null || tokens - estimateTokens(card) < MIN_SAVED_TOKENS) continue
        cuts.push({ row: index, toolUseId: result.tool_use_id, tool, text: result.text, tokens, pointer, card })
        left -= tokens - estimateTokens(card)
      }
    }
  }

  if (cuts.length === 0 || savedBy(cuts) < (options.minGain ?? 0)) return before

  return { cuts, tokensBefore: total, tokensAfter: Math.max(0, total - savedBy(cuts)), stats }
}

/** What a set of cuts takes off the conversation, in tokens. */
export function savedBy(cuts: readonly Cut[]): number {
  return cuts.reduce((sum, cut) => sum + cut.tokens - estimateTokens(cut.card), 0)
}

/**
 * Hands back the conversation with each cut applied. A row a cut landed in
 * loses its `handle`, so the engine reads it as built — which is the whole
 * cost of the cut, paid at the tail alone; rows before it keep theirs.
 */
export function applyCuts(rows: readonly Row[], cuts: readonly Cut[]): Row[] {
  const byRow = new Map<number, Cut[]>()
  for (const cut of cuts) {
    const list = byRow.get(cut.row)
    if (list) list.push(cut)
    else byRow.set(cut.row, [cut])
  }

  return rows.map((row, index) => {
    // Every row handed back carries its tool list, empty where it has none:
    // the engine reads the blocks from that list, and a missing one is not a
    // row it will build again.
    const base: Row = { ...row, toolUses: row.toolUses ?? [] }

    const list = byRow.get(index)
    if (!list) return base

    const cards = new Map(list.map((cut) => [cut.toolUseId, cut.card]))
    // `handle` is the only field dropped, and dropping it is the point: it is
    // what tells the engine the row was already sent. Everything else the row
    // carries — `agentId` today, and whatever the engine adds next — is kept.
    // Enumerating the fields here would silently lose them on exactly the rows
    // this mod rewrites, and only on those.
    const rebuilt: Row = {
      ...base,
      toolResults: (base.toolResults ?? []).map((result) => {
        const card = cards.get(result.tool_use_id)
        return card === undefined ? result : { ...result, text: card }
      }),
    }
    delete rebuilt.handle
    return rebuilt
  })
}

/**
 * The first way a list of rows cannot be sent, or null when it can.
 *
 * The API pairs every `tool_use` with a `tool_result` in the message right
 * after the one that made the call, and a history that breaks that pairing is
 * rejected whole — the engine reports it as `tool_history_mismatch`, which the
 * person reads as `API Error: 400 due to tool use concurrency issues`. It is
 * the one failure that does not pass with the next turn: the broken history is
 * still there, so every retry sends it and fails the same way.
 *
 * Two shapes break it, and both turn up in a history a mod has rewritten a few
 * times: a call left unanswered, and a result that answers no call before it.
 * A repeated id alone does not: this host replays a preserved message past a
 * compaction, so the same call legitimately appears twice, answered twice.
 *
 * It is read at message level (see `messagesOf`): one assistant message may make
 * several calls at once and the user message right after it answers them all,
 * so a run of call rows is one message, not several calls gone unanswered.
 *
 * A cut must never be the thing that produces one of them, so the hook asks
 * here first and drops the cut when the answer is not null. It is also the only
 * cheap way to notice that a session arrived broken: a cut cannot repair that,
 * and pretending otherwise only hides it.
 */
export function pairingProblem(rows: readonly Row[]): string | null {
  /**
   * Calls made and not yet answered, by id.
   *
   * A history may hold the same call id more than once: this host replays a
   * preserved message past a compaction, so the same assistant message arrives
   * twice, at the two positions, with its results both times. What the API
   * rejects is a call left unanswered, or a result answering no call before it
   * — so counts are what is checked, not whether an id has been seen.
   */
  const outstanding = new Map<string, number>()

  for (const message of messagesOf(rows)) {
    const at = message.rows[0] ?? 0

    if (message.calls.length > 0) {
      // A new message that calls closes the previous one: its result had to be
      // in the message in between.
      for (const [id, count] of outstanding) {
        if (count > 0) return `row ${at}: call ${id} has no result before the next call`
      }
      for (const id of message.calls) outstanding.set(id, (outstanding.get(id) ?? 0) + 1)
    }

    for (const id of message.results) {
      const waiting = outstanding.get(id) ?? 0
      if (waiting === 0) return `row ${at}: result ${id} answers no call before it`
      outstanding.set(id, waiting - 1)
    }
  }

  for (const [id, count] of outstanding) {
    if (count > 0) return `tail: call ${id} has no result`
  }
  return null
}

/** The mark an ingress preview carries, naming the call whose output it stands for. */
export const PREVIEW_MARK = '[live-compact-preview:'

/**
 * Whether a call's result is already a preview: its original is archived, its
 * text short. The mark has to bear the call's own id, since any output may
 * quote someone else's.
 */
export function isPreview(text: string | undefined, toolUseId: string): boolean {
  return typeof text === 'string' && text.includes(`${PREVIEW_MARK}${toolUseId}]`)
}

/** `~/.claude/live-compact/shadow`, the folder every kept original lives under. */
export function shadowRoot(home: string): string {
  return `${home.replace(/[\\/]+$/, '')}/.claude/live-compact/shadow`
}

/** A call id as a file name. */
export function shadowName(toolUseId: string): string {
  return `${toolUseId.replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown'}.json`
}

/** The `~/.claude/live-compact/shadow/<session>/<call-id>.json` a cut is kept in. */
export function shadowPath(home: string, sessionId: string, toolUseId: string): string {
  const safeSession = sessionId.replace(/[^A-Za-z0-9._-]/g, '_') || 'session'
  return `${shadowRoot(home)}/${safeSession}/${shadowName(toolUseId)}`
}

/**
 * What a shadow file holds: the original result, and the digest that proves a
 * later reader got that same text back. The shape is pi-live-compact's.
 */
export type ShadowRecord = {
  toolUseId: string
  tool: string
  chars: number
  sha256: string
  text: string
}

/** The record to keep for one cut. */
export function shadowRecord(input: { tool: string; toolUseId: string; text: string }): ShadowRecord {
  return {
    toolUseId: input.toolUseId,
    tool: input.tool,
    chars: input.text.length,
    sha256: sha256Hex(input.text),
    text: input.text,
  }
}

/** The record a shadow file holds, or null when the file is not one of ours. */
export function shadowRead(raw: string): ShadowRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ShadowRecord> | null
    if (!parsed || typeof parsed.text !== 'string' || typeof parsed.sha256 !== 'string') return null
    return parsed as ShadowRecord
  } catch {
    return null
  }
}

/**
 * Whether a shadow file still holds exactly this result: the text did not
 * change under the digest, and the digest is of the text that was cut.
 */
export function shadowHolds(record: ShadowRecord, text: string): boolean {
  return record.text === text && record.sha256 === sha256Hex(record.text)
}

/** SHA-256 as lowercase hex.
 *
 * pi-live-compact hashes with `node:crypto`. This is written out instead: a
 * hook module loads inside the engine's own process, and an import the loader
 * refuses would take the whole mod — every ask, every card — down with it. The
 * shape of the record stays the one pi writes, so a shadow reads the same
 * either way.
 */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text)
  const blocks = Math.floor((bytes.length + 9 + 63) / 64)
  const padded = new Uint8Array(blocks * 64)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  const bits = bytes.length * 8
  view.setUint32(padded.length - 8, Math.floor(bits / 0x100000000))
  view.setUint32(padded.length - 4, bits >>> 0)

  const h = Uint32Array.of(
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  )
  const w = new Uint32Array(64)
  // Every index below is in range by construction; `?? 0` only tells the compiler.
  const at = (words: Uint32Array, index: number): number => words[index] ?? 0
  const rotr = (value: number, by: number): number => ((value >>> by) | (value << (32 - by))) >>> 0

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i += 1) {
      const x = at(w, i - 15)
      const y = at(w, i - 2)
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)
      w[i] = (at(w, i - 16) + s0 + at(w, i - 7) + s1) >>> 0
    }
    let a = at(h, 0)
    let b = at(h, 1)
    let c = at(h, 2)
    let d = at(h, 3)
    let e = at(h, 4)
    let f = at(h, 5)
    let g = at(h, 6)
    let k = at(h, 7)
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch = (e & f) ^ (~e & g)
      const t1 = (k + s1 + ch + at(SHA256_K, i) + at(w, i)) >>> 0
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (s0 + maj) >>> 0
      k = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    h[0] = (at(h, 0) + a) >>> 0
    h[1] = (at(h, 1) + b) >>> 0
    h[2] = (at(h, 2) + c) >>> 0
    h[3] = (at(h, 3) + d) >>> 0
    h[4] = (at(h, 4) + e) >>> 0
    h[5] = (at(h, 5) + f) >>> 0
    h[6] = (at(h, 6) + g) >>> 0
    h[7] = (at(h, 7) + k) >>> 0
  }

  let out = ''
  for (const word of h) out += word.toString(16).padStart(8, '0')
  return out
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/** The size of a text in a file, in bytes, without building it. */
export function byteLength(text: string): number {
  let bytes = 0
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index)
    // Half of a pair takes two: the four bytes of the character it is part of.
    bytes += unit < 0x80 ? 1 : unit < 0x800 || isHighSurrogate(unit) || isLowSurrogate(unit) ? 2 : 3
  }
  return bytes
}
