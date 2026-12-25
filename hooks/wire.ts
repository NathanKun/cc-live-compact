import type { Row } from './plan'

/**
 * What the list the engine sends says and the session's own rows do not.
 *
 * A row is shown to a hook as role, text and tool blocks. A picture in a result,
 * a message the person typed while the model was working, the news that a
 * background task ended: the engine keeps those beside the row and adds them
 * when it builds the request. A row handed back changed loses them, so a rewrite
 * has to read them here first.
 */
export type Wire = {
  /** The same conversation as rows, to check what the API would be sent. */
  rows: Row[]
  /** Every call id with a result in the list. Of any other nothing is known. */
  known: Set<string>
  /** Results that cannot be rebuilt from their text. */
  locked: Set<string>
  /** What came along with a result and has to outlive it, in order. */
  riders: Map<string, Rider[]>
  /** Which response asked for a call: calls of one response share a number. */
  response: Map<string, number>
  /** Results no response has followed yet: the model has not read them. */
  unread: Set<string>
}

export type Rider = {
  /**
   * `person` for the person's own words, `rule` for what still holds whatever
   * has happened since, `notice` for news that a summary of the stage covers.
   */
  kind: 'person' | 'rule' | 'notice'
  text: string
}

const OPEN = '<system-reminder>\n'
const CLOSE = '\n</system-reminder>'
const PERSON = 'The user sent a new message while you were working:'
/**
 * What may go with the result it came with. The engine sends its lists and the
 * environment again by itself after a rewrite, and runs the session hooks again;
 * the reminders and this mod's own notice were for that moment only. Whatever is
 * not listed here is carried: a text nobody foresaw may be one that matters.
 */
const EXPENDABLE =
  /^(?:# Environment\n|You are powered by the model |The following deferred tools are |Available agent types for |The following skills are available for |# MCP Server Instructions\n|SessionStart:compact hook |The user hasn't heard from you |The (?:task tools haven't|TodoWrite tool hasn't) been used recently|[^\n]{0,80} hook additional context: <live_compact_notice>)/
/**
 * News of the stage a result belongs to, which a summary of that stage covers:
 * the end of a background task, what a hook or the editor had to say about a
 * call, a file the person pointed at.
 */
const NEWS =
  /^(?:\[SYSTEM NOTIFICATION - NOT USER INPUT\]|<task-notification>|<new-diagnostics>|[^\n]{0,80} hook (?:additional context|success): |Called the \w+ tool with the following input: |Result of calling the \w+ tool:)/
/** Said once, when somebody else changed a file the model had read: unaware of it, the model would write its own version back. */
const FILE_CHANGED = /^Note: ([^\n]{1,1000}?) changed on disk since you last read it\./

/** The engine lists this many messages at most, the newest. */
export const LIST_MAX = 4_096

/**
 * Whether a list may be the newest part of a longer one. The engine lets it open
 * on a message of the person's side, so it can be some short of the full count.
 */
export function mayBePart(list: readonly unknown[]): boolean {
  return list.length > LIST_MAX - 64
}

type Block = { type?: string; text?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean }

/** Whether a row holds nothing but the person's words from the middle of a turn. */
export function isPersonRider(text: string | undefined): boolean {
  return typeof text === 'string' && text.startsWith(OPEN + PERSON)
}

/** Whether a row holds nothing but the host's news from the middle of a turn. */
export function isNoticeRider(text: string | undefined): boolean {
  return typeof text === 'string' && text.startsWith(OPEN) && isNotice(text.slice(OPEN.length))
}

const isNotice = (body: string): boolean => NEWS.test(body) || FILE_CHANGED.test(body)

/** The file a note says was changed, if the text is such a note. */
const changedFile = (text: string): string | undefined => FILE_CHANGED.exec(text.slice(OPEN.length))?.[1]

function riderOf(body: string): Rider | null {
  if (!body.trim() || EXPENDABLE.test(body)) return null
  const kind = body.startsWith(PERSON) ? 'person' : isNotice(body) ? 'notice' : 'rule'
  return { kind, text: `${OPEN}${body}${CLOSE}` }
}

/** The reminders in the text the engine put after a result's own, or null when there is something else in it. */
function ridersIn(rest: string): (Rider | null)[] | null {
  const [before, ...parts] = rest.split(`\n\n${OPEN}`)
  if (before?.trim()) return null
  const riders: (Rider | null)[] = []
  for (const part of parts) {
    const end = part.lastIndexOf(CLOSE)
    if (end < 0 || part.slice(end + CLOSE.length).trim()) return null
    riders.push(riderOf(part.slice(0, end)))
  }
  return riders
}

const blocksOf = (content: unknown): Block[] =>
  typeof content === 'string'
    ? [{ type: 'text', text: content }]
    : Array.isArray(content)
      ? content.filter((block): block is Block => typeof block === 'object' && block !== null)
      : []

/** What the session's own rows say, to tell it from what the engine added. */
export type OwnRows = {
  /** Each result's text, by call id. */
  texts: ReadonlyMap<string, string>
  /** Rows that follow a result before the next response, by the ids of all results there. */
  beside?: ReadonlyMap<string, string[]>
}

/**
 * Reads the engine's list against the session's rows. What a result says itself
 * comes from the row: text that only looks like a reminder but is part of the
 * output is no reminder.
 */
export function readWire(messages: readonly unknown[], own: OwnRows): Wire {
  const wire: Wire = { rows: [], known: new Set(), locked: new Set(), riders: new Map(), response: new Map(), unread: new Set() }
  let responses = 0
  let previous = ''
  /** The last result since the model spoke, which is what a loose block came with. */
  let last = ''
  let prompted = false
  const add = (id: string, rider: Rider | null): void => {
    if (!rider) return
    // Carried by an earlier rewrite, it is a row of the session by now.
    const rows = own.beside?.get(id)
    const at = rows?.findIndex((text) => text.trim() === rider.text.trim()) ?? -1
    if (at >= 0) rows?.splice(at, 1)
    else wire.riders.set(id, [...(wire.riders.get(id) ?? []), rider])
  }
  for (const [index, message] of (messages as readonly { role?: string; content?: unknown }[]).entries()) {
    const blocks = blocksOf(message.content)
    if (message.role === 'assistant') {
      if (previous !== 'assistant') responses += 1
      const uses = blocks.filter((block) => block.type === 'tool_use' && block.id)
      for (const use of uses) wire.response.set(use.id as string, responses)
      wire.unread.clear()
      last = ''
      prompted = false
      wire.rows.push({ role: 'assistant', text: '', toolUses: uses.map((use) => ({ tool_use_id: use.id as string, tool: use.name ?? '', input: use.input })) } as unknown as Row)
    } else {
      const results = blocks.filter((block) => block.type === 'tool_result' && block.tool_use_id)
      let loose = false
      for (const block of blocks) {
        const id = block.type === 'tool_result' ? block.tool_use_id : undefined
        if (!id) {
          // Beside the result instead of inside it, as the engine has it when a
          // picture came along. A row cannot be given a picture back.
          if (!last) continue
          const said = block.text ?? ''
          const ours = block.type === 'text' && !said.startsWith(OPEN) && !said.startsWith(PERSON) && own.beside?.get(last)?.some((text) => text.includes(said.trim()))
          loose ||= !ours
          if (block.type !== 'text') wire.locked.add(last)
          else if (said.startsWith(OPEN)) add(last, riderOf(said.slice(OPEN.length).replace(/\n<\/system-reminder>\s*$/, '')))
          else if (said.startsWith(PERSON)) add(last, riderOf(said))
          else if (ours) prompted ||= said.trim() !== ''
          else wire.locked.add(last)
          // A prompt right behind the result, after an interrupt for one: what
          // hangs there may be the prompt's, which keeps it, or the result's.
          if (prompted && wire.riders.has(last)) wire.locked.add(last)
          continue
        }
        last = id
        wire.known.add(id)
        wire.unread.add(id)
        const parts = blocksOf(block.content)
        if (parts.some((part) => part.type !== 'text')) wire.locked.add(id)
        const text = parts.map((part) => part.text ?? '').join('')
        const said = own.texts.get(id)
        if (said !== undefined && text.startsWith(said)) {
          wire.riders.delete(id)
          const riders = ridersIn(text.slice(said.length))
          if (riders === null) wire.locked.add(id)
          for (const rider of riders ?? []) add(id, rider)
        } else if (text.includes(OPEN)) {
          // Where the output ends cannot be told, so nor can what came with it.
          wire.locked.add(id)
        }
      }
      // Beside several results it cannot be told which of them it came with.
      if (loose && results.length > 1) for (const { tool_use_id: id } of results) wire.locked.add(id as string)
      // A long list opens where the engine cut it off, which may be on an answer.
      const answers = index === 0 && mayBePart(messages) ? [] : results
      wire.rows.push({ role: 'user', text: '', toolResults: answers.map((block) => ({ tool_use_id: block.tool_use_id as string, text: '', isError: block.is_error === true })) } as unknown as Row)
    }
    previous = message.role ?? ''
  }
  return wire
}

/** The calls whose results a rewrite has to leave as they are. */
export function lockedCalls(rows: readonly Row[], wire: Wire): Set<string> {
  const locked = new Set(wire.locked)
  for (const row of rows) for (const { tool_use_id: id } of row.toolResults ?? []) if (!wire.known.has(id)) locked.add(id)
  return locked
}

export function ownRows(rows: readonly Row[]): OwnRows {
  const texts = new Map<string, string>()
  const beside = new Map<string, string[]>()
  let stretch: string[] = []
  for (const row of rows) {
    if (row.role === 'assistant') stretch = []
    else if (!row.toolResults?.length && row.text) stretch.push(row.text)
    for (const result of row.toolResults ?? []) {
      texts.set(result.tool_use_id, result.text ?? '')
      beside.set(result.tool_use_id, stretch)
    }
  }
  return { texts, beside }
}

/** Rows a rewrite changed or replaced, by the call ids they answered. */
export type Rewritten = {
  /** Results that are still there, in a row the engine will build again. */
  changed: ReadonlySet<string>
  /** Checkpoints, and the calls each one stands for. */
  folded: readonly { row: Row; ids: ReadonlySet<string> }[]
}

const rowOf = (rider: Rider): Row => ({ role: 'user', text: rider.text, toolUses: [] })

/**
 * Puts back what the engine kept beside the rows a rewrite changed, as rows of
 * their own. After a cut that is everything; after a fold the news of the stage
 * is left out, since that is part of what was summarized.
 *
 * They go in once every result of the response has been given: the API wants
 * the results of parallel calls together, with nothing in between.
 */
export function carryRiders(rows: readonly Row[], wire: Wire, rewritten: Rewritten): Row[] {
  const after = new Map<number, Row[]>()
  // Once per call: the host may list a stretch twice.
  const given = new Set<string>()
  const put = (index: number, id: string, wanted: (rider: Rider) => boolean = () => true): void => {
    if (given.has(id)) return
    given.add(id)
    const riders = (wire.riders.get(id) ?? []).filter(wanted)
    if (riders.length > 0) after.set(index, [...(after.get(index) ?? []), ...riders.map(rowOf)])
  }

  for (const { row, ids } of rewritten.folded) {
    const at = rows.indexOf(row)
    if (at >= 0) for (const id of ids) put(at, id, (rider) => rider.kind !== 'notice')
  }

  const ends = new Map<number, number>()
  rows.forEach((row, index) => {
    for (const result of row.toolResults ?? []) {
      const response = wire.response.get(result.tool_use_id)
      if (response !== undefined) ends.set(response, index)
    }
  })
  rows.forEach((row, index) => {
    for (const { tool_use_id: id } of row.toolResults ?? []) {
      if (!rewritten.changed.has(id)) continue
      const response = wire.response.get(id)
      put(response === undefined ? index : (ends.get(response) ?? index), id)
    }
  })

  return after.size === 0 ? [...rows] : latestOnly(rows.flatMap((row, index) => [row, ...(after.get(index) ?? [])]), new Set([...after.values()].flat()))
}

/**
 * Drops what a carried row says again: the same reminder, or an older note on
 * the same file. The last one stands, since one that was withdrawn in between
 * and given again is in force. What the person said is never taken for a repeat.
 */
function latestOnly(rows: readonly Row[], carried: ReadonlySet<Row>): Row[] {
  const topic = (row: Row): string | undefined => {
    const text = row.text ?? ''
    if (row.role !== 'user' || row.toolResults?.length || !text.startsWith(OPEN) || isPersonRider(text)) return undefined
    const file = changedFile(text)
    return file === undefined ? text.trim() : `file ${file}`
  }
  const repeated = new Set([...carried].map(topic))
  const said = new Set<string>()
  return rows
    .toReversed()
    .filter((row) => {
      const about = topic(row)
      if (about === undefined || !repeated.has(about)) return true
      if (said.has(about)) return false
      said.add(about)
      return true
    })
    .toReversed()
}
