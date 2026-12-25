import { describe, expect, test } from 'claude-code/testing'
import { estimateTokens, isPreview } from './plan'
import { isReading, previewOf, touchesArchive, type Arrival } from './ingress'

const POLICY = { latest: 100_000, carrySteps: 10, rereadChance: 0.1, minTokens: 0 }

function log(lines: number): string {
  return Array.from({ length: lines }, (_, index) => `step ${index + 1} did something ordinary`).join('\n')
}

function arrival(change: Partial<Arrival> = {}): Arrival {
  return {
    tool: 'Bash',
    toolUseId: 'call-1',
    text: log(1_000),
    isError: false,
    input: { command: 'npm test' },
    path: '/home/u/.claude/live-compact/shadow/s1/call-1.json',
    ...change,
  }
}

describe('what is previewed', () => {
  test('never what a person said', () => {
    expect(previewOf(arrival(), POLICY) === null).toBe(false)
    for (const tool of ['Poll', 'FetchInboxMessage', 'ArtifactComments', 'mcp__host__ask_user']) expect(previewOf(arrival({ tool }), POLICY)).toBe(null)
    const refused = `The user doesn't want to proceed with this tool use. The tool use was rejected. To tell you how to proceed, the user said:\n${log(2_000)}`
    expect(previewOf(arrival({ text: refused, isError: true }), POLICY)).toBe(null)
  })

  test('never with half a character, wherever the error line is cut', () => {
    for (const pad of ['', 'x']) {
      const lines = log(1_000).split('\n')
      lines[400] = `${pad}${'😀'.repeat(400)} error: broken ${'😀'.repeat(400)}`
      const text = previewOf(arrival({ text: lines.join('\n') }), POLICY)?.text ?? ''
      expect(text).toContain('error: broken')
      expect(/\p{Cs}/u.test(text)).toBe(false)
    }
  })

  test('a long command output, with its beginning, its end and the way back', () => {
    const preview = previewOf(arrival(), POLICY)
    expect(isPreview(preview?.text, 'call-1')).toBe(true)
    expect(preview?.text).toContain('step 1 did')
    expect(preview?.text).toContain('step 1000 did')
    expect(preview?.text).toContain('[omitted lines 31–965')
    expect(preview?.text).toContain('/shadow/s1/call-1.json')
    expect(preview?.text).toContain('{"action":"read","target":"call-1"}')
    expect(estimateTokens(preview?.text ?? '')).toBeLessThan(1_100)
  })

  test('the first failure in it is named by line', () => {
    const lines = log(1_000).split('\n')
    lines[499] = 'TypeError: cannot read x'
    const preview = previewOf(arrival({ text: lines.join('\n') }), POLICY)
    expect(preview?.text).toContain('[first error @ line 500] TypeError: cannot read x')
  })

  test('JSON is shown by its shape', () => {
    const list = JSON.stringify(Array.from({ length: 500 }, (_, id) => ({ id, name: `item ${id}` })))
    expect(previewOf(arrival({ text: list }), POLICY)?.text).toContain('JSON array (500)')
    const records = Array.from({ length: 500 }, (_, id) => JSON.stringify({ id, name: `item ${id}` })).join('\n')
    expect(previewOf(arrival({ text: records }), POLICY)?.text).toContain('NDJSON (500 records) keys: id, name')
  })
})

describe('what arrives whole', () => {
  test('a short output', () => {
    expect(previewOf(arrival({ text: log(100) }), POLICY)).toBeNull()
  })

  test('a file the model chose to read, up to a much higher size', () => {
    const text = log(1_000)
    expect(previewOf(arrival({ tool: 'Read', text, input: { file_path: '/a.ts' } }), POLICY)).toBeNull()
    expect(previewOf(arrival({ text, input: { command: "sed -n '1,400p' a.ts" } }), POLICY)).toBeNull()
    expect(previewOf(arrival({ tool: 'Read', text: log(9_000), input: {} }), POLICY) === null).toBe(false)
  })

  test('a call this mod did not see begin', () => {
    expect(previewOf(arrival({ input: undefined }), POLICY)).toBeNull()
  })

  test('a failure short of eight thousand tokens', () => {
    expect(previewOf(arrival({ text: log(900), isError: true }), POLICY)).toBeNull()
    expect(previewOf(arrival({ text: log(5_000), isError: true }), POLICY) === null).toBe(false)
  })

  test('an edit, a report by another agent, and anything from the archive', () => {
    for (const tool of ['Edit', 'Agent', 'TodoWrite', 'mcp__cc-live-compact__live_compact_context']) {
      expect(previewOf(arrival({ tool }), POLICY)).toBeNull()
    }
    const input = { command: 'jq .text ~/.claude/live-compact/shadow/s1/call-0.json' }
    expect(previewOf(arrival({ input }), POLICY)).toBeNull()
  })

  test('anything below the size the person set', () => {
    expect(previewOf(arrival(), { ...POLICY, minTokens: 50_000 })).toBeNull()
  })
})

describe('telling a read from a run', () => {
  test('by what every part of the command does', () => {
    const reading = (command: string) => isReading('Bash', { command })
    expect(reading('cat a.ts')).toBe(true)
    expect(reading('cd src && sed -n "1,40p;80p" a.ts; tail -5 b.ts')).toBe(true)
    expect(reading('F=a.ts; head -50 $F | cut -c1-200')).toBe(true)
    expect(reading('git diff HEAD~1')).toBe(true)
    expect(reading('cat a.ts && npm test')).toBe(false)
    expect(reading('npm test | tail -40')).toBe(false)
    expect(reading('echo done')).toBe(false)
    expect(isReading('mcp__x__cat', { command: 'cat a' })).toBe(false)
  })

  test('the archive is recognized however its path is written', () => {
    expect(touchesArchive({ file_path: 'C:\\Users\\u\\.claude\\live-compact\\shadow\\s\\c.json' })).toBe(true)
    expect(touchesArchive({ file_path: '/work/live-compact/hooks/plan.ts' })).toBe(false)
    expect(touchesArchive(undefined)).toBe(false)
  })
})
