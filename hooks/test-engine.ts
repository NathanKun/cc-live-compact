// What the suites that drive the wiring share: a conversation, and an engine to
// run it on. No test lives here.
import type { On } from 'claude-code'

/** What the engine reports of one response. */
export type StepReport = {
  prompt: number
  cached?: number
  output?: number
  stopReason?: string
  toolUses?: { name: string; input: unknown }[]
}

/** A path as the module wrote it: on Windows the host adds a drive to one. */
function plainPath(path: unknown): string {
  return String(path).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '')
}

export function big(tokens: number): string {
  return 'x'.repeat(tokens * 4)
}

export type Row = {
  role: 'user' | 'assistant'
  text: string
  toolUses?: unknown[]
  toolResults?: unknown[]
  handle?: string
}

/** Four finished rounds and a fresh prompt: the oldest rounds are cuttable. */
export function conversation(): Row[] {
  const built: Row[] = [{ role: 'user', text: 'go', toolUses: [], handle: 'h0' }]
  for (let i = 0; i < 4; i += 1) {
    built.push({
      role: 'assistant',
      text: '',
      toolUses: [{ tool_use_id: `call-${i}`, tool: 'Bash', input: {} }],
      handle: `h${i * 2 + 1}`,
    })
    built.push({
      role: 'user',
      text: '',
      toolUses: [],
      toolResults: [{ tool_use_id: `call-${i}`, text: big(2_000), isError: false }],
      handle: `h${i * 2 + 2}`,
    })
  }
  built.push({ role: 'user', text: 'and now something else', toolUses: [], handle: 'htail' })
  return built
}

export type EngineOptions = {
  rows?: Row[]
  /** The rows the session answers with, read fresh on each call. */
  getRows?: () => Row[]
  tokens?: number
  /** The window the engine reports, when it differs from the test's 200k. */
  window?: number
  /** The count the engine reports its own summarizer fires at. */
  threshold?: number
  /** The host reports no fill at all, as an embedding host may. */
  noReading?: boolean
  /** A home directory, or null for a machine that has neither. */
  home?: string | null
  exists?: boolean
  /** The files the mod has written, kept across turns as the disk is. */
  disk?: Map<string, string>
  /** A disk that accepts a write and keeps nothing: the read-back must catch it. */
  dropWrites?: boolean
  /** The session's id, read fresh on each call; `s1` when left out. */
  sessionId?: () => string
  /** The host gives the plugin no tool of its own. */
  noTools?: boolean
  /** What the next response of the model reports. */
  step?: () => StepReport
  /** Called once per `$.session.messages({ as: 'api' })` read. */
  onApiRead?: () => void
  /** The rows the engine puts on the wire, when they differ from the session's own. */
  apiRows?: () => Row[]
  /** Called once per `$.command.run` the mod asks for. */
  onCommandRun?: (input: { command: string; args?: string }) => void
}

/**
 * Stands for the engine beneath the plugin. Every hook here answers as a call
 * on `$` does, `{ value }`, and each registers once.
 */
export function engineUnderTest(on: On, options: EngineOptions = {}): void {
  const seeded = options.rows ?? conversation()
  const home = options.home === undefined ? '/home/u' : options.home
  const disk = options.disk ?? new Map<string, string>()

  on('session.messages', (_, e) => {
    if (e.as === 'api') {
      options.onApiRead?.()
      return { value: (options.apiRows ? options.apiRows() : []) as never }
    }
    return { value: (options.getRows ? options.getRows() : seeded) as never }
  })
  on('session.usage', () => ({
    value: {
      context: {
        tokens: options.noReading ? undefined : (options.tokens ?? 100_000),
        window: options.window ?? 200_000,
        breakdown:
          options.threshold === undefined
            ? undefined
            : ({ autoCompactThreshold: options.threshold } as never),
      },
      rateLimits: [],
      startedAt: 0,
    },
  }))
  on('session.id', () => ({ value: options.sessionId?.() ?? 's1' }))
  on('command.run', (_, e) => {
    options.onCommandRun?.(e as { command: string; args?: string })
    return { text: '' }
  })
  on('env.get', (_, e) => {
    if (e.name === 'HOME') return { value: home ?? undefined }
    return { value: undefined }
  })
  on('fs.exists', (_, e) => ({ value: options.exists ?? disk.has(plainPath(e.path)) }))
  on('fs.read', (_, e) => ({ value: disk.get(plainPath(e.path)) ?? '' }))
  on('fs.write', (_, e) => {
    if (!options.dropWrites) disk.set(plainPath(e.path), e.text as string)
    return { value: undefined }
  })
  on('clock.after', () => ({ value: undefined }))
  on('turn.complete', () => ({ text: 'done' }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.register', (_, e) => {
    if (options.noTools) throw new Error('no plugin tools here')
    return { value: { tool: `mcp__cc-live-compact__${e.name}` } }
  })
  on('command.register', (_, e) => ({ value: { command: e.name } }) as never)
  on('tool.call', () => ({ result: 'ran', text: 'ran' }) as never)
  on('turn.step', async function* (_, e) {
    const { prompt, cached = prompt, output = 0, stopReason = 'tool_use', toolUses = [] } = options.step?.() ?? { prompt: 0 }
    return {
      turnId: e.turnId,
      index: e.index,
      answer: '',
      toolUses,
      stopReason,
      usage: {
        input_tokens: 0,
        output_tokens: output,
        cache_read_input_tokens: cached,
        cache_creation_input_tokens: prompt - cached,
        model: e.model,
      },
    } as never
  })
}

export function turn($: any): Promise<unknown> {
  return $.turn.complete({ reason: 'answer', answer: 'done', durationMs: 1, isAborted: false, turnId: 't1' } as never)
}

/** One response of the model, driven to its end. */
export async function step($: any, index: number, model = 'claude-opus-5-6'): Promise<unknown> {
  const stream = $.turn.step({ turnId: 't1', index, model, messageCount: 1 })
  for (;;) {
    const { done, value } = await stream.next()
    if (done) return value
  }
}

/** The session begins, and the host takes the plugin's tool and command. */
export function start($: any): Promise<unknown> {
  return $.session.start({ cwd: '/work', surface: null, isInteractive: false })
}

/** A tool result on its way into the conversation, as the host files it. */
export async function arrive(
  $: any,
  result: { id: string; tool: string; text: string; isError?: boolean; agentId?: string },
): Promise<string> {
  const appended = await $.session.append({
    message: {
      type: 'user',
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: result.id, content: result.text, is_error: result.isError ?? false }],
    },
    door: 'tool-result',
    origin: { kind: 'tool', tool: result.tool },
    uuid: `u-${result.id}`,
    ...(result.agentId ? { agentId: result.agentId } : {}),
  })
  const { content } = appended.message.content[0]
  return typeof content === 'string' ? content : content.map((part: { text?: string }) => part.text ?? '').join('\n')
}
