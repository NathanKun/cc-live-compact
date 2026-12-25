// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Claude Code by way of
// DSH Live Compact 1.2.x. This host rewrites its history only between turns, so
// a fold is checked and archived when the model submits it and takes its place
// in the conversation once the turn is out.
import {
  estimateTokens,
  isEngineSummary,
  isIndexRow,
  isFoldRow,
  isPrompt,
  rowTokens,
  sha256Hex,
  type Row,
  type ToolUse,
  byteLength,
  isRefusal,
  isPersonTool,
  sliceEnd,
  sliceStart,
} from './plan'
import {
  checkpointBody,
  checkpointText,
  cue,
  directoryOf,
  foldFileName,
  CONTEXT_TOOL_NAME,
  DIRECTORY_TOKENS,
  RECORD_MAX_BYTES,
  SPAN_TOKENS,
} from './archive'
import type { FoldRecord } from './archive'
import { isNoticeRider, mayBePart, type Wire } from './wire'
import type { Decision, FoldObservation, PolicyNode } from './policy'

/** How many ranges one submission may fold. */
export const FOLD_CHANGES_MAX = 8

/** The longest summary accepted, in characters. */
export const SUMMARY_MAX = 32_000

/** What the notice may cost, in tokens. */
export const NOTICE_TOKENS = 800

/** What a fold has to take off the conversation, for a range this large. */
export function minimumSaving(tokens: number): number {
  return Math.max(256, Math.ceil(tokens * 0.01))
}

/** Rows that stand or fall together: a prompt, or a message with its results. */
export type Group = PolicyNode & {
  /** Names the group whatever row it sits at, so it can be found again. */
  key: string
  first: number
  last: number
  title: string
}

type GroupOptions = {
  /** Call ids whose result cannot be rebuilt from its text, a picture for one. */
  locked?: ReadonlySet<string>
  /** Keys of groups a fold was already accepted for. */
  folded?: ReadonlySet<string>
}

const ID_LETTER = { work: 'r', summary: 'x', user: 'u', notice: 'n' } as const

/** What a call was about, for a one-line title. */
function callTitle(use: ToolUse): string {
  const input = use.input ?? {}
  const hint = input.file_path ?? input.path ?? input.command ?? input.pattern ?? input.description ?? ''
  return `${use.tool} ${typeof hint === 'string' ? hint : ''}`
}

/** Whether a call leaves a to-do list with something still to do. */
function opensTodo(use: ToolUse): boolean {
  const todos = use.input?.todos
  return Array.isArray(todos) && todos.some((todo) => (todo as { status?: unknown } | null)?.status !== 'completed')
}

/**
 * Splits the history into groups the API can lose or keep whole.
 *
 * Some groups are marked incomplete, which means they may not be folded: a call
 * still waiting for its result, a result that holds an image, the to-do list
 * the model is working from, and the engine's own summary, which is all that is
 * left of what it replaced.
 */
export function groupsOf(rows: readonly Row[], options: GroupOptions = {}): Group[] {
  const groups: Group[] = []
  const occurrences = new Map<string, number>()
  let lastTodo: { group: Group; open: boolean } | undefined
  let after = ''

  for (let index = 0; index < rows.length; ) {
    const first = index
    const row = rows[first]
    if (!row) break
    const uses: ToolUse[] = []
    // Counted, not collected: past a compaction the host replays a message it
    // preserved, and then a call and its result stand here twice.
    const waiting = new Map<string, number>()
    let unanswered = 0
    let complete = true
    let kind: Group['kind'] = 'work'

    if (row.role === 'assistant') {
      // This host files one row per block, so a message is a run of them.
      while (rows[index]?.role === 'assistant') {
        for (const use of rows[index]?.toolUses ?? []) {
          uses.push(use)
          waiting.set(use.tool_use_id, (waiting.get(use.tool_use_id) ?? 0) + 1)
          unanswered += 1
        }
        index += 1
      }
      while (unanswered > 0 && (rows[index]?.toolResults?.length ?? 0) > 0) {
        for (const result of rows[index]?.toolResults ?? []) {
          const open = waiting.get(result.tool_use_id) ?? 0
          if (open === 0) continue
          waiting.set(result.tool_use_id, open - 1)
          unanswered -= 1
        }
        index += 1
      }
      complete = unanswered === 0
    } else {
      index += 1
      if ((row.toolResults?.length ?? 0) > 0) complete = false
      else if (isFoldRow(row)) kind = 'summary'
      else if (isEngineSummary(row) || isIndexRow(row)) {
        kind = 'summary'
        complete = false
      } else if (isPrompt(row, rows[index])) kind = 'user'
      // News of a background task that came along with a result now cut: it
      // belongs to the work around it. What the person typed while the model was
      // working stays, but ends no task: the turn went on.
      else kind = isNoticeRider(row.text) ? 'work' : 'notice'
    }

    const members = rows.slice(first, index)
    const persons = new Set(uses.filter((use) => isPersonTool(use.tool)).map((use) => use.tool_use_id))
    const stays = members.some(
      (member) =>
        // What the person wrote while allowing a call stands in the row of its result.
        (member.toolResults?.length && member.text?.trim()) ||
        member.toolResults?.some(
          ({ tool_use_id: id, text, isError }) => options.locked?.has(id) || persons.has(id) || isRefusal(text, isError === true),
        ),
    )
    // Never in a summary's words: a picture, and what the person said.
    if (stays) complete = false
    const call = uses[0]
    // The same words may stand in several places ("Done."), and a very long list
    // may lack the first ones: they are told apart by the call before them.
    const name = call ? `c:${call.tool_use_id}` : `t:${sha256Hex(`${row.role}\n${after}\n${row.text}`).slice(0, 16)}`
    if (call) after = call.tool_use_id
    const seen = occurrences.get(name) ?? 0
    occurrences.set(name, seen + 1)
    const key = seen === 0 ? name : `${name}~${seen}`
    const group: Group = {
      id: `${ID_LETTER[kind]}${String(first).padStart(4, '0')}`,
      key,
      kind,
      first,
      last: index - 1,
      tokens: members.reduce((total, member) => total + rowTokens(member), 0),
      complete,
      title: cue(call ? callTitle(call) : kind === 'summary' ? checkpointBody(row.text) : row.text, 48),
    }
    // Already spoken for, or listed a second time by a host that sends it once:
    // it neither pays rent nor can be offered.
    if (options.folded?.has(key) || (call && seen > 0)) {
      group.kind = 'notice'
      group.tokens = 0
      group.complete = false
    }
    groups.push(group)
    const todo = uses.findLast((use) => use.tool === 'TodoWrite')
    if (todo) lastTodo = { group, open: opensTodo(todo) }
  }

  if (lastTodo?.open) lastTodo.group.complete = false
  return groups
}

// ── Offering a fold ─────────────────────────────────────────────────────────

export type Grant = {
  /** The groups open to folding, oldest first, by kind. */
  workIds: string[]
  summaryIds: string[]
  /** What each listed group was when it was listed. */
  keys: Map<string, string>
  notice: string
}

type Range = { first: Group; last: Group; tokens: number; groups: Group[] }

/** Neighbouring groups of one kind, joined; anything else between them parts them. */
function rangesOf(groups: readonly Group[], allowed: ReadonlySet<string>): Range[] {
  const ranges: Range[] = []
  let previous: Group | undefined
  for (const group of groups) {
    if (!group.complete || !allowed.has(group.id)) {
      previous = undefined
      continue
    }
    const open = ranges.at(-1)
    if (open && previous === open.last && previous.kind === group.kind) {
      open.groups.push(group)
      open.last = group
      open.tokens += group.tokens
    } else ranges.push({ first: group, last: group, tokens: group.tokens, groups: [group] })
    previous = group
  }
  return ranges
}

const FIDELITY = [
  'Preserve the latest request and all binding constraints.',
  'Keep exact names, numbers, units and source references.',
  'Distinguish observations from assumptions and proposals.',
  'Record unresolved questions, failures and next actions.',
  'Check original evidence before correcting a fact.',
].join('\n')

/** What the emptiest checkpoint costs. */
const CHECKPOINT_MIN = estimateTokens(
  checkpointText({
    id: '0'.repeat(16),
    summary: 'a',
    directory: `<live_compact_directory>\n- a [1 tok] → fold:${'0'.repeat(16)}#L1-L1\n</live_compact_directory>`,
    path: `/home/user/.claude/live-compact/shadow/${'0'.repeat(36)}/${foldFileName('0'.repeat(16))}`,
    transcript: 'a',
  }),
)

/** A short summary, and one line of the directory, in tokens. */
const SUMMARY_ALLOWANCE = 150
const ENTRY_TOKENS = 45

/**
 * What a checkpoint for a range this large takes up. A range it would not pay
 * for is not offered: entries may not be skipped, so one that is refused later
 * would hold up its neighbours.
 */
function checkpointCost(tokens: number): number {
  const directory = Math.min(DIRECTORY_TOKENS, Math.ceil(tokens / SPAN_TOKENS) * ENTRY_TOKENS)
  return CHECKPOINT_MIN + SUMMARY_ALLOWANCE + directory
}

/**
 * Writes the notice that offers the ranges a decision opened, or null when none
 * of them is worth a checkpoint of its own.
 */
export function offerFold(
  groups: readonly Group[],
  decision: Decision,
  context: { headroom: number; fidelity: boolean; summarizes?: boolean },
): Grant | null {
  const allowed = new Set([...decision.summaryIds, ...decision.workIds])
  const shown = rangesOf(groups, allowed)
    .filter(({ tokens }) => tokens - checkpointCost(tokens) >= minimumSaving(tokens))
    .slice(0, FOLD_CHANGES_MAX)
  if (shown.length === 0) return null

  let notice = renderNotice(shown, decision, context)
  while (shown.length > 1 && estimateTokens(notice) > NOTICE_TOKENS) {
    shown.pop()
    notice = renderNotice(shown, decision, context)
  }
  const keys = new Map(shown.flatMap((range) => range.groups.map((group) => [group.id, group.key] as const)))
  return {
    workIds: decision.workIds.filter((id) => keys.has(id)),
    summaryIds: decision.summaryIds.filter((id) => keys.has(id)),
    keys,
    notice,
  }
}

function renderNotice(
  shown: readonly Range[],
  decision: Decision,
  context: { headroom: number; fidelity: boolean; summarizes?: boolean },
): string {
  const thousands = (tokens: number): number => Math.max(1, Math.round(tokens / 1000))
  const listed = shown.reduce((total, range) => total + range.tokens, 0)
  const entries = shown.map(({ first, last, tokens }) => {
    const ids = first === last ? first.id : `${first.id}..${last.id}`
    return `- ${ids} (${tokens} tokens, ${first.kind}${first.title ? `: ${first.title}` : ''})`
  })
  const goal = decision.urgent
    ? `At most ~${Math.max(0, Math.round(context.headroom / 1000))}K tokens are left before ${context.summarizes === false ? 'the context window is full' : 'this conversation is summarized as a whole'}. Fold now.`
    : decision.foldOnly
      ? 'Merge adjacent summaries within a listed xA..xB range into one that describes the current state.'
      : `Aim to save ~${thousands(Math.min(decision.removableTokens, listed))}K; skip it when you are about to finish or little here is obsolete.`
  return [
    '<live_compact_notice>',
    'Finished ranges you may fold into a summary of your own:',
    ...entries,
    goal,
    ...(decision.protectedTailId ? [`Everything from ${decision.protectedTailId} on stays as it is.`] : []),
    `Call ${CONTEXT_TOOL_NAME} with {"action":"fold","changes":[{"start_id":"…","end_id":"…","text":"…"}]}, 1–${FOLD_CHANGES_MAX} changes; "find" looks inside the groups first.`,
    'r = work, x = earlier summary. Each entry is a block of its own: never span two entries, and skip none between two you fold. The originals are archived and stay readable. Folds take effect when this turn ends, so carry on with the task.',
    context.fidelity ? FIDELITY : 'Preserve constraints, decisions, evidence, failures and next actions.',
    '</live_compact_notice>',
  ].join('\n')
}

// ── Looking inside before folding ───────────────────────────────────────────

/** Everything a row holds as one text. */
function rowText(row: Row): string {
  return [
    row.text,
    ...(row.toolUses ?? []).map((use) => `${use.tool} ${JSON.stringify(use.input ?? {})}`),
    ...(row.toolResults ?? []).map((result) => result.text),
  ].join('\n')
}

/** The finished groups that hold one of these literal texts, at most twenty. */
export function findGroups(
  rows: readonly Row[],
  groups: readonly Group[],
  queries: readonly string[],
  grant: Grant | undefined,
): { id: string; tokens: number; cue: string }[] {
  const latest = groups.findLastIndex((group) => group.kind === 'user')
  const listed = listedIds(grant)
  const matches: { id: string; tokens: number; cue: string }[] = []
  for (const [index, group] of groups.entries()) {
    if (!group.complete || group.kind === 'user' || group.kind === 'notice') continue
    if (index >= latest && !listed.has(group.key)) continue
    const text = rows.slice(group.first, group.last + 1).map(rowText).join('\n')
    const at = queries.map((query) => text.indexOf(query)).find((found) => found >= 0)
    if (at === undefined) continue
    matches.push({ id: listed.get(group.key) ?? group.id, tokens: group.tokens, cue: cue(sliceStart(sliceEnd(text, text.length - Math.max(0, at - 35)), 125)) })
    if (matches.length === 20) break
  }
  return matches
}

// ── Accepting a fold ────────────────────────────────────────────────────────

/** Why a submission was turned down, in words the model can act on. */
export class FoldRefusal extends Error {}

/** A fold that was accepted and waits for the turn to end. */
export type PendingFold = {
  id: string
  /** The groups it replaces, in order. */
  keys: string[]
  /** The row that takes their place. */
  text: string
  /** What it takes off the conversation, in tokens. */
  saved: number
}

export type FoldPlan = {
  pending: PendingFold
  path: string
  record: FoldRecord
  observation: FoldObservation
}

type Change = { start_id: string; end_id: string; text: string }

function changesOf(value: unknown): Change[] {
  let list = value
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list)
    } catch {
      // Refused below like any other shape.
    }
  }
  if (!Array.isArray(list) || list.length === 0 || list.length > FOLD_CHANGES_MAX) {
    throw new FoldRefusal(`Expected 1–${FOLD_CHANGES_MAX} changes of {start_id, end_id?, text}.`)
  }
  return list.map((item) => {
    const { start_id, end_id = start_id, text } = (item ?? {}) as Partial<Change>
    if (typeof start_id !== 'string' || typeof end_id !== 'string' || typeof text !== 'string' || !text.trim()) {
      throw new FoldRefusal('Every change needs a start_id from the notice and a non-empty text.')
    }
    if (text.length > SUMMARY_MAX) throw new FoldRefusal(`A summary may hold at most ${SUMMARY_MAX} characters.`)
    return { start_id, end_id, text: text.trim() }
  })
}

/** What a summary of a long stage must hold at least; a sentence or two is always enough. */
const leastSummary = (tokens: number): number => (tokens < 20_000 ? 0 : Math.min(40, Math.floor(tokens / 2_000)))

/** Refuses a submission that leaves out an entry between two it folds. */
function refuseGaps(listed: readonly string[], used: ReadonlySet<string>): void {
  const at = listed.flatMap((id, index) => (used.has(id) ? [index] : []))
  for (let index = 1; index < at.length; index += 1) {
    const [before, after] = [at[index - 1] ?? 0, at[index] ?? 0]
    if (after !== before + 1) {
      throw new FoldRefusal(`${listed[before + 1]} lies between two ranges you fold; include it or fold fewer.`)
    }
  }
}

/** Refuses folds that together would bring an older, unfinished to-do list back. */
function refuseTodoRevival(rows: readonly Row[], groups: readonly Group[], gone: (group: Group) => boolean): void {
  const lists = groups
    .flatMap((group) => {
      const uses = rows.slice(group.first, group.last + 1).flatMap((row) => row.toolUses ?? [])
      const todo = uses.findLast((use) => use.tool === 'TodoWrite')
      return todo ? [{ group, open: opensTodo(todo) }] : []
    })
    .reverse()
  if (lists[0] && gone(lists[0].group) && lists.find(({ group }) => !gone(group))?.open) {
    throw new FoldRefusal('This would leave an older, unfinished to-do list as the newest one; keep the latest list.')
  }
}

/** The ids a notice gave, by what they stood for. */
const listedIds = (grant: Grant | undefined): Map<string, string> => new Map([...(grant?.keys ?? [])].map(([id, key]) => [key, id]))

/**
 * Checks a submission against the notice it answers and builds what each range
 * becomes. Nothing is written here: a refusal leaves no trace.
 */
export function planFolds(input: {
  rows: readonly Row[]
  groups: readonly Group[]
  grant: Grant | undefined
  changes: unknown
  /** This session's folder in the archive. */
  folder: string
  /** Keys of groups accepted earlier in this turn. */
  folded?: ReadonlySet<string>
  /** What the engine sent along with a result, by call id: archived with it. */
  riders?: Wire['riders']
}): FoldPlan[] {
  const { rows, groups, grant } = input
  const changes = changesOf(input.changes)
  if (!grant) throw new FoldRefusal('There is no open fold notice; folds are accepted only in answer to one.')

  // An id says where a group stood when the notice was written. In a very long
  // conversation the host lists the newest rows alone, so everything moves up
  // with each new one: what was listed is found by what it is.
  const listed = listedIds(grant)
  const named = (group: Group): string => listed.get(group.key) ?? group.id
  const place = (id: string): number => {
    const key = grant.keys.get(id)
    return groups.findIndex((group) => (key === undefined ? group.id === id : group.key === key))
  }

  const used = new Set<string>()
  const lastPrompt = groups.findLastIndex((group) => group.kind === 'user')
  const plans = changes.flatMap((change): FoldPlan | [] => {
    const end = place(change.end_id)
    let start = place(change.start_id)
    if (start < 0 && mayBePart(rows)) {
      // The oldest rows have dropped off the list since the notice was written.
      // What is left of the range is folded; the rest stays as it is.
      const ids = [grant.workIds, grant.summaryIds].find((list) => list.includes(change.start_id)) ?? []
      if (end < 0 && ids.includes(change.end_id) && changes.length > 1) return []
      start = ids.slice(ids.indexOf(change.start_id), ids.indexOf(change.end_id) + 1).map(place).find((at) => at >= 0) ?? -1
    }
    if (start < 0 || end < start) throw new FoldRefusal(`${change.start_id}..${change.end_id} is not a range of the notice.`)
    const span = groups.slice(start, end + 1)
    for (const group of span) {
      // News that a cut has since given a row of its own was part of what was listed.
      const news = group.kind === 'work' && !listed.has(group.key) && isNoticeRider(rows[group.first]?.text ?? '')
      const id = news ? group.key : named(group)
      if (used.has(id) || input.folded?.has(group.key)) throw new FoldRefusal(`${id} is already folded.`)
      if (!group.complete || !(news || listed.has(group.key))) {
        throw new FoldRefusal(
          `${change.start_id}..${change.end_id} takes in ${id} (${group.kind}), which the notice does not list; fold separate entries as separate changes.`,
        )
      }
      used.add(id)
    }

    const members = rows.slice(span[0]?.first ?? 0, (span.at(-1)?.last ?? -1) + 1).map((row) => leanRow(row, input.riders))
    const removedTokens = span.reduce((total, group) => total + group.tokens, 0)
    if (estimateTokens(change.text) < leastSummary(removedTokens)) {
      throw new FoldRefusal(`${change.start_id}..${change.end_id} holds ${removedTokens} tokens; a summary this short would lose what was found out. Say what was done, decided and learned.`)
    }
    const id = sha256Hex(`${input.folder}\n${span.map((group) => group.key).join(',')}\n${change.text}`).slice(0, 16)
    const target = `fold:${id}`
    const path = `${input.folder}/${foldFileName(id)}`
    const directory = directoryOf(members, target)
    const text = checkpointText({ id, summary: change.text, directory: directory.inline, path, transcript: directory.transcript })
    const summaryTokens = estimateTokens(text)
    if (removedTokens - summaryTokens < minimumSaving(removedTokens)) {
      throw new FoldRefusal(`${change.start_id}..${change.end_id} would save too little (${removedTokens} → ${summaryTokens} tokens).`)
    }
    const summaries = span.filter((group) => group.kind === 'summary')
    const removedSummaryTokens = summaries.reduce((total, group) => total + group.tokens, 0)
    return {
      path,
      pending: { id, keys: span.map((group) => group.key), text, saved: removedTokens - summaryTokens },
      record: {
        target,
        chars: directory.transcript.length,
        sha256: sha256Hex(directory.transcript),
        text: directory.transcript,
        catalog: directory.catalog,
        rows: members,
        references: directory.references,
      },
      observation: {
        kind: summaries.length > 0 ? 'fold' : 'append',
        pool: summaries.length === span.length ? 'fold' : start > lastPrompt ? 'active' : 'done',
        removedTokens,
        summaryTokens,
        removedSummaryTokens,
        removedSummaryCount: summaries.length,
      },
    }
  })

  if (plans.length === 0) throw new FoldRefusal('Nothing the notice lists is in reach any more.')
  refuseGaps(grant.summaryIds, used)
  refuseGaps(grant.workIds, used)
  refuseTodoRevival(rows, groups, (group) => used.has(named(group)) || (input.folded?.has(group.key) ?? false))
  for (const plan of plans) {
    if (byteLength(JSON.stringify(plan.record)) > RECORD_MAX_BYTES) {
      throw new FoldRefusal('The range is too large to archive in one piece; fold it in two or more parts.')
    }
  }
  return plans
}

/**
 * Puts accepted folds in the place of the rows they summarize. A fold whose
 * groups are no longer there, side by side and in order, is left out: the
 * history changed under it, and its rows stay.
 */
export function applyFolds(rows: readonly Row[], folds: readonly PendingFold[]): AppliedFolds {
  const groups = groupsOf(rows)
  const spans: { first: number; last: number; fold: PendingFold; ids: Set<string> }[] = []
  for (const fold of folds) {
    const at = groups.findIndex((group) => group.key === fold.keys[0])
    const span = at < 0 ? [] : groups.slice(at, at + fold.keys.length)
    const first = span[0]
    const last = span.at(-1)
    if (!first || !last || !fold.keys.every((key, index) => span[index]?.key === key)) continue
    if (!span.every((group) => group.complete)) continue
    spans.push({ first: first.first, last: last.last, fold, ids: new Set(rows.slice(first.first, last.last + 1).flatMap(callIds)) })
  }

  const inside = (index: number): boolean => spans.some((span) => index >= span.first && index <= span.last)
  const gone = new Set(spans.flatMap((span) => [...span.ids]))
  // The host may list a stretch a second time. That copy goes too; a fold that
  // would leave one half of a call behind does not land at all.
  const copies = new Set<number>()
  for (const [index, row] of rows.entries()) {
    const ids = callIds(row)
    if (inside(index) || !ids.some((id) => gone.has(id))) continue
    if (ids.every((id) => gone.has(id))) copies.add(index)
    else return applyFolds(rows, folds.filter((fold) => !spans.some((span) => span.fold === fold && ids.some((id) => span.ids.has(id)))))
  }

  const next: Row[] = []
  const replaced: { row: Row; ids: ReadonlySet<string> }[] = []
  for (let index = 0; index < rows.length; index += 1) {
    const span = spans.find((each) => each.first === index)
    const row = rows[index]
    if (span) {
      const checkpoint: Row = { role: 'user', text: span.fold.text, toolUses: [] }
      replaced.push({ row: checkpoint, ids: span.ids })
      next.push(checkpoint)
      index = span.last
    } else if (row && !copies.has(index)) next.push(row)
  }
  return { rows: next, applied: spans.map((span) => span.fold.id), replaced }
}

/** A row as the conversation had it, without what the host keeps for itself: an edit's comes with the whole file. */
function leanRow(row: Row, riders?: Wire['riders']): Row {
  return {
    role: row.role,
    text: row.text,
    toolUses: (row.toolUses ?? []).map(({ tool_use_id, tool, input }) => ({ tool_use_id, tool, input })),
    ...(row.toolResults
      ? {
          toolResults: row.toolResults.map(({ tool_use_id, text, isError }) => ({
            tool_use_id,
            text: [text, ...(riders?.get(tool_use_id) ?? []).map((rider) => rider.text)].join('\n\n'),
            isError,
          })),
        }
      : {}),
  }
}

export type AppliedFolds = {
  rows: Row[]
  /** The folds that took their place. */
  applied: string[]
  /** Their checkpoints, and the calls each one stands for. */
  replaced: { row: Row; ids: ReadonlySet<string> }[]
}

const callIds = (row: Row): string[] =>
  [...(row.toolUses ?? []), ...(row.toolResults ?? [])].map((part) => part.tool_use_id)

// ── What a step used ────────────────────────────────────────────────────────

const FILE_NAME =
  /(?<![\p{L}\p{M}\p{N}_./~-])(?:[A-Za-z]:)?[\p{L}\p{M}\p{N}_./~-]+\.(?:js|jsx|ts|tsx|mjs|cjs|py|c|cc|cpp|h|hpp|rs|go|java|json|jsonl|yml|yaml|toml|md|csv|txt|sh|html|css)\b/gu

/** The files a call names, so that coming back to one can be noticed. */
export function filesOf(input: unknown): Set<string> {
  const files = new Set<string>()
  if (!input || typeof input !== 'object') return files
  const { file_path, path, notebook_path, ...rest } = input as Record<string, unknown>
  const add = (value: string): void => {
    const file = value.replace(/\\+/g, '/')
    if (file.length <= 4_096 && !file.includes('/live-compact/')) files.add(file)
  }
  for (const direct of [file_path, path, notebook_path]) if (typeof direct === 'string' && direct) add(direct)
  // Long arguments are file contents or prompts, not a list of what was opened.
  const command = typeof rest.command === 'string' ? rest.command.slice(0, 8_000).replace(/\\+/g, '/') : ''
  for (const match of command.matchAll(FILE_NAME)) add(match[0])
  return files
}
