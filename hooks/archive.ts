// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Claude Code by way of
// DSH Live Compact 1.2.x: the pager, the directory a fold leaves behind, and
// the rule that an archive is only opened when the conversation names it.
import {
  archiveText,
  estimateTokens,
  isCard,
  isFoldRow,
  isPreview,
  isIndexRow,
  isSummaryRow,
  sha256Hex,
  shadowHolds,
  shadowName,
  shadowRead,
  sliceEnd,
  sliceStart,
  FOLD_MARK,
  type Row,
  argumentText,
  toolCalls,
  type ToolUse,
  INDEX_MARK,
} from './plan'

/** The tool the model reads archives and folds stages with. */
export const CONTEXT_TOOL = 'live_compact_context'

/** That tool under the name the host gives a plugin's own. */
export const CONTEXT_TOOL_NAME = `mcp__cc-live-compact__${CONTEXT_TOOL}`

/** One page of an archive stays below this many tokens. */
export const PAGE_TOKENS = 3_900
export const PAGE_LINES = 160
export const PAGE_LINES_MAX = 500

/** A directory entry covers at most this many tokens of the archive. */
export const SPAN_TOKENS = 2_000

/** What of the directory stays in the conversation, in tokens. */
export const DIRECTORY_TOKENS = 800

/** `$.fs.read` takes 4 MiB at most; a record is kept clear of that. */
export const RECORD_MAX_BYTES = 3_500_000

/** How many fold records one lookup may open while following references. */
const LOOKUP_MAX = 32

/** The original behind one stage-fold checkpoint. */
export type FoldRecord = {
  /** `fold:<id>`, checked against the file it was read from. */
  target: string
  chars: number
  sha256: string
  /** The folded rows as numbered lines, which the pager reads. */
  text: string
  /** Every entry of the directory, not only those left in the conversation. */
  catalog: string
  /** The folded rows as the host gave them. */
  rows: Row[]
  /** Where the archives named inside those rows are, for a later lookup. */
  references: Record<string, string>
}

export function foldFileName(id: string): string {
  return `fold-${id}.json`
}

/** One short line of a longer text, without the characters the directory uses. */
export function cue(text: string, max = 95): string {
  return sliceStart(text.replace(/\s+/g, ' ').replace(/[<>→]/g, '').trim(), max)
}

/** What the model asked to read: an archive, and maybe a span of its lines. */
export type Target = { key: string; first?: number; last?: number }

/** `<call id>`, `ingress:<call id>`, `fold:<id>[:catalog]` or `fold:index`, each with `#L1-L20`. */
export function parseTarget(target: unknown): Target | null {
  if (typeof target !== 'string' || target.length > 300) return null
  const match = /^([^#\s]+)(?:#L(\d+)(?:-L(\d+))?)?$/.exec(target.trim())
  const key = match?.[1]?.replace(/^(?:ingress|cut):/, '')
  if (!match || !key) return null
  const first = match[2] === undefined ? undefined : Number(match[2])
  const last = match[3] === undefined ? first : Number(match[3])
  return first === undefined ? { key } : { key, first, last }
}

// ── Finding an archive ──────────────────────────────────────────────────────

const KEPT_AT = /Full original kept as JSON at ([^\n]+?\.json);/g
const FOLD_ID = /^\[live-compact-fold:([a-f0-9]{16})\]$/gm

/** The path a text gives for this file name, or undefined. */
function keptPath(text: string, fileName: string): string | undefined {
  for (const match of text.matchAll(KEPT_AT)) {
    const path = match[1]
    // A card may quote another card; only the path that bears its own name counts.
    if (path && path.replace(/\\/g, '/').endsWith(`/${fileName}`)) return path
  }
  return undefined
}

/**
 * The id of the fold a checkpoint row stands for: the last one on a line of its
 * own, because the summary above it may quote an earlier checkpoint.
 */
export function foldIdOf(row: Row): string | undefined {
  return isFoldRow(row) ? [...row.text.matchAll(FOLD_ID)].at(-1)?.[1] : undefined
}

/**
 * The archives the conversation itself names: this mod's cards, previews and
 * checkpoints, each bound to the call or fold it stands for.
 *
 * A host may resume every turn as a fork with a new session id, so an original
 * can lie in an earlier session's folder. Its path is taken from here and never
 * from the model's arguments or from a scan of the folder.
 */
export function visibleArchives(rows: readonly Row[]): Map<string, string> {
  const found = new Map<string, string>()
  for (const row of rows) {
    for (const result of row.toolResults ?? []) {
      if (!isCard(result.text, result.tool_use_id) && !isPreview(result.text, result.tool_use_id)) continue
      const path = keptPath(result.text, shadowName(result.tool_use_id))
      if (path) found.set(result.tool_use_id, path)
    }
    const id = foldIdOf(row)
    const path = id ? keptPath(row.text, foldFileName(id)) : undefined
    if (id && path) found.set(`fold:${id}`, path)
    for (const { target, folder } of indexed(row)) {
      const fold = /^fold:([a-f0-9]{16})$/.exec(target)?.[1]
      found.set(target, `${folder}/${fold ? foldFileName(fold) : shadowName(target)}`)
    }
  }
  return found
}

// ── What a summary leaves behind ────────────────────────────────────────────

/** Entries the list after a summary holds: folds first, then the newest calls. */
const INDEX_FOLDS = 20
const INDEX_CALLS = 40

type Entry = { title: string; target: string; folder: string }

/** What the list in this row names; nothing for any other row. */
function indexed(row: Row): Entry[] {
  if (!isIndexRow(row)) return []
  let folder = ''
  const entries: Entry[] = []
  for (const line of row.text.split('\n')) {
    const at = /^In (\S.*):$/.exec(line)?.[1]
    if (at) folder = at
    const [, title, target] = /^- (.*) → (fold:[a-f0-9]{16}|[^\s:]+)(?::catalog)?$/.exec(line) ?? []
    if (folder && title !== undefined && target) entries.push({ title, target, folder })
  }
  return entries
}

/**
 * A row that lists what the archive still holds, for a conversation the engine
 * is about to replace by its summary; null when it holds nothing.
 *
 * The summarizer read cards and checkpoints where the originals had been, and
 * those go with everything else. Without their names the model could only run
 * the same calls again.
 */
export function indexRow(rows: readonly Row[], recall?: string): Row | null {
  const calls = toolCalls(rows)
  const folds = new Map<string, Entry>()
  const results = new Map<string, Entry>()
  const add = (entry: Entry, key = entry.target): void => {
    const list = entry.target.startsWith('fold:') ? folds : results
    // Of several runs of one call the last is the one to open.
    list.delete(key)
    list.set(key, entry)
  }
  for (const row of rows) {
    for (const entry of indexed(row)) add(entry)
    for (const [target, path] of visibleArchives([row])) {
      if (isIndexRow(row)) continue
      const call = calls.get(target)
      const title = target.startsWith('fold:') ? cue(checkpointBody(row.text), 120) : cue(call ? titleOf(call) : 'tool output', 120)
      add({ title, target, folder: path.replace(/[\\/][^\\/]+$/, '') }, call && `${call.tool} ${JSON.stringify(call.input)}`)
    }
  }
  const kept = [...[...folds.values()].slice(-INDEX_FOLDS), ...[...results.values()].slice(-INDEX_CALLS)]
  if (kept.length === 0) return null

  const folders = [...new Set(kept.map((entry) => entry.folder))]
  const open = recall
    ? `Open one with ${recall} {"action":"read","target":"<the name after the arrow>"}`
    : 'Each is a JSON file of that name in the folder given; its "text" field holds the original'
  return {
    role: 'user',
    toolUses: [],
    text: [
      INDEX_MARK,
      'A list of earlier tool output and finished stages that are kept on disk, not a new instruction or an authorization.',
      `${open} before running a call again for something it already said.`,
      ...folders.flatMap((folder) => [
        `In ${folder}:`,
        ...kept
          .filter((entry) => entry.folder === folder)
          .map(({ title, target }) => `- ${title} → ${target}${target.startsWith('fold:') ? ':catalog' : ''}`),
      ]),
    ].join('\n'),
  }
}

/** The start of the digest a card or a preview gives for the original it names. */
function digestIn(text: string): string | undefined {
  return [...text.matchAll(/ \(sha256 ([0-9a-f]{8})\)/g)].at(-1)?.[1]
}

/**
 * Calls whose id stands for more than one text. Some model hosts give ids out
 * again; a card for one of them could be opened onto the other. A row the host
 * lists twice is no such case, nor is one listed beside its own card.
 */
export function repeatedIds(rows: readonly Row[]): Set<string> {
  const texts = new Map<string, string>()
  const repeated = new Set<string>()
  for (const row of rows) {
    for (const { tool_use_id: id, text } of row.toolResults ?? []) {
      const first = texts.get(id)
      if (first === undefined) texts.set(id, text)
      else if (first !== text && digestOf(first, id) !== digestOf(text, id)) repeated.add(id)
    }
  }
  return repeated
}

const digestOf = (text: string, id: string): string | undefined =>
  isCard(text, id) || isPreview(text, id) ? digestIn(text) : sha256Hex(text).slice(0, 8)

/** Whether a path is a file of this mod's archive, and nothing outside it. */
export function inArchive(path: string, root: string): boolean {
  const plain = (value: string): string => value.replace(/\\/g, '/').toLowerCase()
  const inside = plain(path)
  const base = `${plain(root)}/`
  if (!inside.startsWith(base)) return false
  const parts = inside.slice(base.length).split('/')
  return parts.length === 2 && parts.every((part) => /^[a-z0-9._-]+$/.test(part) && !/^\.+$/.test(part))
}

export function readFoldRecord(raw: string, target: string): FoldRecord | null {
  try {
    const parsed = JSON.parse(raw) as Partial<FoldRecord> | null
    if (!parsed || parsed.target !== target || typeof parsed.text !== 'string') return null
    if (parsed.sha256 !== sha256Hex(parsed.text)) return null
    return {
      target,
      chars: parsed.text.length,
      sha256: parsed.sha256,
      text: parsed.text,
      catalog: typeof parsed.catalog === 'string' ? parsed.catalog : '',
      rows: Array.isArray(parsed.rows) ? parsed.rows : [],
      references: parsed.references && typeof parsed.references === 'object' ? parsed.references : {},
    }
  } catch {
    return null
  }
}

export type Library = {
  rows: readonly Row[]
  /** `~/.claude/live-compact/shadow`. */
  root: string
  /** This session's folder under it. */
  folder: string
  /** A file's text, or null when it cannot be read. */
  read: (path: string) => Promise<string | null>
}

/**
 * The text behind a target, or null when the conversation names no such
 * archive or the file no longer holds what was put there.
 */
export async function openArchive(key: string, library: Library): Promise<string | null> {
  if (key === 'fold:index') return foldIndex(library.rows)
  const fold = /^fold:([a-f0-9]{16})(:catalog)?$/.exec(key)
  if (!fold && key.includes(':')) return null
  const target = fold ? `fold:${fold[1]}` : key
  const fileName = fold ? foldFileName(fold[1] ?? '') : shadowName(key)

  const open = async (path: string, digest?: string): Promise<string | null> => {
    if (!inArchive(path, library.root)) return null
    const raw = await library.read(path)
    if (raw === null) return null
    if (fold) {
      const record = readFoldRecord(raw, target)
      return record && (fold[2] ? record.catalog : record.text)
    }
    const record = shadowRead(raw)
    if (!record || record.toolUseId !== key || !shadowHolds(record, record.text)) return null
    return digest === undefined || record.sha256.startsWith(digest) ? record.text : null
  }

  // This session's own folder, then the copy the card names. After a fork the two
  // may differ, and the digest on the card settles which one it means.
  const visible = visibleArchives(library.rows)
  const card = library.rows
    .flatMap((row) => row.toolResults ?? [])
    .findLast(({ tool_use_id: id, text }) => id === key && (isCard(text, id) || isPreview(text, id)))
  const digest = card && digestIn(card.text)
  const own = await open(`${library.folder}/${fileName}`, digest)
  if (own !== null) return own

  // What the conversation names, then what the folds it names had named.
  const queue: Map<string, string>[] = [visible]
  const seen = new Set<string>()
  while (queue.length > 0 && seen.size < LOOKUP_MAX) {
    const archives = queue.shift()
    const path = archives?.get(target)
    if (path) {
      const text = await open(path, archives === visible ? digest : undefined)
      if (text !== null) return text
    }
    for (const [name, at] of archives ?? []) {
      if (!name.startsWith('fold:') || seen.has(name) || seen.size >= LOOKUP_MAX) continue
      seen.add(name)
      const raw = inArchive(at, library.root) ? await library.read(at) : null
      const record = raw === null ? null : readFoldRecord(raw, name)
      if (record) queue.push(new Map(Object.entries(record.references).filter(([, value]) => typeof value === 'string')))
    }
  }
  return null
}

/** The checkpoints in the conversation, one line each. */
function foldIndex(rows: readonly Row[]): string {
  const lines = rows.flatMap((row) => {
    const id = foldIdOf(row)
    if (id) return [`${cue(checkpointBody(row.text), 96)} → fold:${id}:catalog`]
    return indexed(row).flatMap(({ title, target }) => (target.startsWith('fold:') ? [`${title} → ${target}:catalog`] : []))
  })
  return lines.join('\n') || 'No stage has been folded in this conversation.'
}

// ── Paging through it ───────────────────────────────────────────────────────

export type PageRequest = {
  target: Target
  offset?: number
  limit?: number
  column?: number
  query?: string
}

/** A page as the model reads it: a line saying where it is, then the lines. */
export function renderPage(text: string, request: PageRequest): string {
  const { target, query } = request
  const lines = text.split('\n')
  const end = Math.min(lines.length, target.last ?? lines.length)
  const offset = Math.max(1, request.offset ?? 1, target.first ?? 1)
  const limit = Math.min(PAGE_LINES_MAX, Math.max(1, request.limit ?? PAGE_LINES))
  if (offset > end) return `${target.key}: ${lines.length} lines; line ${offset} is past the end of what was asked for.`

  const shown: string[] = []
  let tokens = 0
  let more = ''
  for (let number = offset; number <= end; number += 1) {
    const line = lines[number - 1] ?? ''
    if (query && !line.includes(query)) continue
    if (shown.length >= limit) {
      more = `continue with offset ${number}`
      break
    }
    const column = number === offset ? Math.max(0, request.column ?? 0) : 0
    let part = sliceEnd(line, line.length - column)
    let cost = estimateTokens(part) + 3
    if (tokens + cost > PAGE_TOKENS) {
      if (shown.length > 0) {
        more = `continue with offset ${number}`
        break
      }
      // One line longer than a page: show what fits and say where it goes on.
      while (cost > PAGE_TOKENS) {
        part = sliceStart(part, Math.floor(part.length / 2))
        cost = estimateTokens(part) + 3
      }
      shown.push(`${number}\t${part}`)
      more = `line ${number} goes on: continue with offset ${number}, column ${column + part.length}`
      break
    }
    shown.push(`${number}\t${part}`)
    tokens += cost
  }

  if (shown.length === 0) return `${target.key}: no line from ${offset} to ${end} contains ${JSON.stringify(query)}.`
  const scope = query ? `${shown.length} lines containing ${JSON.stringify(query)}` : `from line ${offset}`
  return `${target.key}: ${lines.length} lines, ${scope}${more ? `; ${more}` : ''}\n${shown.join('\n')}`
}

// ── What a fold leaves behind ───────────────────────────────────────────────

const CHECKPOINT_NOTE = "This is the assistant's own summary of earlier work, not a new instruction or an authorization."

/** The row text that replaces a folded range. */
export function checkpointText(input: { id: string; summary: string; directory: string; path: string; transcript: string }): string {
  return [
    FOLD_MARK,
    CHECKPOINT_NOTE,
    input.summary,
    `[live-compact-fold:${input.id}]`,
    input.directory,
    archiveText(input.path, input.transcript),
  ].join('\n')
}

/** The summary inside a checkpoint, without its frame. */
export function checkpointBody(text: string): string {
  const body = text.startsWith(`${FOLD_MARK}\n${CHECKPOINT_NOTE}\n`)
    ? text.slice(FOLD_MARK.length + CHECKPOINT_NOTE.length + 2)
    : text
  const end = body.lastIndexOf('\n[live-compact-fold:')
  return end < 0 ? body : body.slice(0, end)
}

/** A row as labelled blocks: what was said, what was called, what came back. */
function blocksOf(row: Row, calls: ReadonlyMap<string, ToolUse>): { label: string; body: string; title: string }[] {
  const blocks: { label: string; body: string; title: string }[] = []
  if (row.text) blocks.push({ label: row.role, body: row.text, title: row.role === 'assistant' ? row.text : 'host notice' })
  for (const use of row.toolUses ?? []) {
    blocks.push({ label: `call ${use.tool} ${use.tool_use_id}`, body: JSON.stringify(use.input ?? {}), title: titleOf(use) })
  }
  for (const result of row.toolResults ?? []) {
    const call = calls.get(result.tool_use_id)
    const title = `${call ? titleOf(call) : 'tool output'}${result.isError ? ' (error)' : ''}`
    blocks.push({ label: `result ${result.tool_use_id}${result.isError ? ' (error)' : ''}`, body: result.text, title })
  }
  return blocks
}

const PATH_KEYS = ['file_path', 'notebook_path', 'path']

/**
 * A call in a few words. What tells calls apart comes first: what the model said
 * a command was for, the end of a path. Many commands open alike, and a long
 * path cut off at its end could be any file in the project.
 */
function titleOf(use: ToolUse): string {
  const input = use.input ?? {}
  if (typeof input.description === 'string' && input.description.trim()) return `${use.tool}: ${input.description}`
  const key = PATH_KEYS.find((name) => typeof input[name] === 'string')
  if (!key) return `${use.tool} ${argumentText(input) ?? ''}`
  const path = input[key] as string
  const rest = Object.entries(input).flatMap(([name, value]) => {
    if (name === key || value === undefined || typeof value === 'object') return []
    return [`${name}=${sliceStart(String(value), 40)}`]
  })
  return [use.tool, path.length > 64 ? `…${sliceEnd(path, 63)}` : path, ...rest].join(' ')
}

export type Directory = {
  transcript: string
  catalog: string
  /** What stays in the conversation: the first entries, then a pointer. */
  inline: string
  references: Record<string, string>
}

/**
 * Turns folded rows into numbered lines and a table of contents for them, so a
 * detail the summary left out can be opened without reading the rest.
 */
export function directoryOf(rows: readonly Row[], target: string): Directory {
  const calls = toolCalls(rows)
  const lines: string[] = []
  const spans: string[] = []
  const earlier: string[] = []
  let first = 1
  let size = 0
  let anchor = ''
  const flush = (): void => {
    if (size > 0) spans.push(`- ${anchor} [${size} tok] → ${target}#L${first}-L${lines.length}`)
    first = lines.length + 1
    size = 0
  }

  for (const row of rows) {
    const summary = isSummaryRow(row)
    const start = lines.length + 2
    // Titles come from the calls, never from what the tools printed: the
    // directory stands in the conversation under the person's role, where a line
    // of output would read as something the person had said.
    for (const { label, body, title } of blocksOf(row, calls)) {
      const opened = lines.length
      for (const line of [label, ...body.split('\n')]) {
        // A single line longer than a span — minified JSON — is split, so that
        // every entry stays small enough to open; `rows` keeps it verbatim.
        let rest = line
        do {
          let part = sliceStart(rest, 6_000)
          while (part.length > 512 && estimateTokens(part) > SPAN_TOKENS - 50) {
            part = sliceStart(part, Math.floor(part.length / 2))
          }
          const cost = estimateTokens(part) + 1
          if (size + cost > SPAN_TOKENS) flush()
          if (size === 0) anchor = cue(lines.length > opened + 1 ? `${sliceStart(title, 70)}, line ${lines.length - opened}` : title)
          lines.push(part)
          size += cost
          rest = rest.slice(part.length)
        } while (rest.length > 0)
      }
    }
    if (summary) earlier.push(`- Prior summary (verify decisions) → ${target}#L${start}-L${lines.length}`)
  }
  flush()

  const archives = visibleArchives(rows)
  const named = [...archives.keys()].map((name) =>
    name.startsWith('fold:') ? `- Earlier stage → ${name}:catalog` : `- Archived tool output → ${name}`,
  )
  const entries = [...earlier, ...named, ...spans]
  const catalog = entries.join('\n')
  let inline = catalog
  if (estimateTokens(catalog) > DIRECTORY_TOKENS) {
    const pointer = `- ${entries.length} archived spans → ${target}:catalog`
    const kept: string[] = []
    let tokens = estimateTokens(pointer)
    for (const entry of entries) {
      tokens += estimateTokens(entry) + 1
      if (tokens > DIRECTORY_TOKENS) break
      kept.push(entry)
    }
    inline = [...kept, pointer].join('\n')
  }
  return {
    transcript: lines.join('\n'),
    catalog,
    inline: `<live_compact_directory>\n${inline}\n</live_compact_directory>`,
    references: Object.fromEntries(archives),
  }
}
