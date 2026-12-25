// Derived from Penro Loop v1.1.0 by Xiangjin Xie (muzhi-xie/penro-loop).
// Apache-2.0, see NOTICE and LICENSE-PENRO. Adapted for Claude Code by way of
// DSH Live Compact 1.2.x: this host's tool names, and shell commands that only
// read a file held to the same threshold as the Read tool.
import { archiveText, estimateTokens, isPersonTool, isRefusal, sliceEnd, sliceStart, PREVIEW_MARK } from './plan'
import { CONTEXT_TOOL_NAME } from './archive'
import { ingressThreshold, previewPays, POLICY_PRIORS } from './policy'

/**
 * Tools whose result is never replaced: an edit's confirmation, a plan or a
 * list the model works from, a report another agent wrote to be read whole, and
 * the pager itself.
 */
const KEPT_WHOLE = new Set([
  CONTEXT_TOOL_NAME,
  'Agent',
  'AskUserQuestion',
  'Edit',
  'EnterPlanMode',
  'EnterWorktree',
  'ExitPlanMode',
  'ExitWorktree',
  'KillShell',
  'MultiEdit',
  'NotebookEdit',
  'SendMessage',
  'Skill',
  'Task',
  'TaskCreate',
  'TaskGet',
  'TaskList',
  'TaskStop',
  'TaskUpdate',
  'TodoWrite',
  'ToolSearch',
  'Workflow',
  'Write',
])

/** Tools the model calls to read one thing it chose. */
const READS = new Set(['Read', 'NotebookRead', 'ReadMcpResourceTool', 'WebFetch', 'WebSearch'])

/** A shell command that does nothing but print files. */
const PRINTS = /^(?:cat|bat|head|tail|nl|less|more|type|sed\s+-n|get-content|gc|git\s+(?:show|diff))\b/i

/** Commands that may stand beside one without making it something else. */
const HARMLESS = /^(?:(?:cd|echo|printf|true|wc|sort|cut|tr)\b|[A-Za-z_]\w*=\S*$)/i

/**
 * Whether a call set out to read text rather than to run something. An agent in
 * this host often prints files through the shell, and a preview of a file it
 * just asked for only costs it a second trip.
 */
export function isReading(tool: string, input: Record<string, unknown> | undefined): boolean {
  if (READS.has(tool)) return true
  if (tool !== 'Bash' && tool !== 'PowerShell') return false
  const command = typeof input?.command === 'string' ? input.command : ''
  // A quoted argument may hold the very characters commands are split on.
  const parts = command
    .replace(/'[^']*'|"[^"]*"/g, 'Q')
    .split(/\s*(?:&&|\|\||[;|\n])\s*/)
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.some((part) => PRINTS.test(part)) && parts.every((part) => PRINTS.test(part) || HARMLESS.test(part))
}

/** Whether a call reaches into the archive: its output must not be archived again. */
export function touchesArchive(input: Record<string, unknown> | undefined): boolean {
  return JSON.stringify(input ?? {}).replace(/\\+/g, '/').includes('/live-compact/shadow')
}

const DIAGNOSTIC = /error\b|exception\b|\b(?:fail(?:ed)?|fatal|panic:|traceback|TS\d+|HTTP [45]\d\d)/i
const HEAD_LINES = 30
const TAIL_LINES = 35

/** The shape of JSON or NDJSON output, which its first lines would not show. */
function structured(text: string, lines: readonly string[]): string | null {
  if (!/^\s*[[{]/.test(text)) return null
  const sample = (value: unknown): string => sliceStart(JSON.stringify(value) ?? '', 500)
  const keys = (value: object): string => sliceStart(Object.keys(value).slice(0, 32).join(', '), 500)
  try {
    const parsed = JSON.parse(text) as unknown
    if (Array.isArray(parsed)) {
      return `JSON array (${parsed.length})\nFirst: ${sample(parsed[0])}\nLast: ${sample(parsed.at(-1))}`
    }
    if (parsed && typeof parsed === 'object') {
      return `JSON object keys: ${keys(parsed)}\nSample: ${sliceStart(text.trimStart(), 1_000)}`
    }
    return null
  } catch {
    // Perhaps one record per line instead.
  }
  const records = lines.filter((line) => line.trim())
  const first = records[0]
  const last = records.at(-1)
  if (records.length < 2 || !first || !last) return null
  try {
    for (const line of [...records.slice(0, 16), ...records.slice(-16)]) {
      if (!line.trimStart().startsWith('{')) return null
      JSON.parse(line)
    }
    const shape = keys(JSON.parse(first) as object)
    return `NDJSON (${records.length} records) keys: ${shape}\nFirst: ${sliceStart(first, 700)}\nLast: ${sliceStart(last, 700)}`
  } catch {
    return null
  }
}

/** The opening, the first line that reads like a failure, and the end. */
function excerpt(lines: readonly string[]): string {
  const parts = [sliceStart(lines.slice(0, HEAD_LINES).join('\n'), 1_500)]
  const at = lines.findIndex((line) => DIAGNOSTIC.test(line))
  const line = lines[at]
  if (line !== undefined) {
    const from = Math.max(0, line.search(DIAGNOSTIC) - 150)
    parts.push(`[first error @ line ${at + 1}] ${sliceStart(sliceEnd(line, line.length - from), 600)}`)
  }
  parts.push(
    lines.length > HEAD_LINES + TAIL_LINES
      ? `[omitted lines ${HEAD_LINES + 1}–${lines.length - TAIL_LINES}, edges may be clipped]`
      : '[middle omitted]',
    sliceEnd(lines.slice(-TAIL_LINES).join('\n'), 1_750),
  )
  return parts.join('\n')
}

export type Arrival = {
  tool: string
  toolUseId: string
  text: string
  isError: boolean
  /** The call's arguments; undefined when the call was not seen. */
  input?: Record<string, unknown>
  /** Where the original would be kept. */
  path: string
}

export type IngressPolicy = {
  /** The size of the last request, in tokens. */
  latest: number
  /** How many more requests a result is expected to be carried through. */
  carrySteps: number
  rereadChance: number
  /** A floor the person set; 0 leaves the threshold to the policy. */
  minTokens: number
}

export type Preview = { text: string; saved: number }

/**
 * The preview that stands in for a long result from its first request on, or
 * null when the result should arrive whole.
 *
 * Unlike a cut, this breaks no cache: the full text was never sent. What it can
 * cost is a trip back to the archive, so the threshold weighs that trip and its
 * observed likelihood against carrying the text through the requests to come.
 */
export function previewOf(arrival: Arrival, policy: IngressPolicy): Preview | null {
  const { tool, toolUseId, text, isError, input, path } = arrival
  if (KEPT_WHOLE.has(tool) || isPersonTool(tool) || isRefusal(text, isError) || touchesArchive(input)) return null
  const total = estimateTokens(text)
  const huge = text.length > 200_000
  // A call this mod did not see could have been a read: it gets that threshold.
  const reading = input === undefined || isReading(tool, input)
  const base = reading
    ? POLICY_PRIORS.DEFAULT_READ_HARD_CAP
    : ingressThreshold(policy.latest, policy.carrySteps, policy.rereadChance)
  const threshold = Math.max(base, isError ? POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS : 0, policy.minTokens)
  if (!huge && total <= threshold) return null

  const lines = text.split('\n')
  const body = (isError ? null : structured(text, lines)) ?? excerpt(lines)
  const frame = (saved: number): string =>
    `${body}\n${PREVIEW_MARK}${toolUseId}] Preview of ${lines.length} lines / ~${total} tokens; ~${saved} left out. ` +
    `${archiveText(path, text, { tool: CONTEXT_TOOL_NAME, id: toolUseId })} Add "query" or "offset" for one part.`
  const preview = estimateTokens(frame(total))
  const saved = total - preview
  if (saved <= 0) return null
  const sizes = { latest: policy.latest, total, preview, body: estimateTokens(body) }
  if (!huge && !reading && !previewPays(sizes, policy.carrySteps, policy.rereadChance)) return null
  return { text: frame(saved), saved }
}
