import { describe, expect, test } from 'claude-code/testing'
import { archiveText, estimateTokens, sha256Hex, shadowRecord, FOLD_MARK, type Row } from './plan'
import {
  checkpointBody,
  checkpointText,
  directoryOf,
  foldIdOf,
  inArchive,
  openArchive,
  parseTarget,
  renderPage,
  visibleArchives,
  DIRECTORY_TOKENS,
  PAGE_TOKENS,
  SPAN_TOKENS,
  type FoldRecord,
} from './archive'

const ROOT = '/home/u/.claude/live-compact/shadow'
const FOLD_ID = '0123456789abcdef'

function foldRecord(target: string, text: string, references: Record<string, string> = {}): FoldRecord {
  return { target, chars: text.length, sha256: sha256Hex(text), text, catalog: 'the catalog', rows: [], references }
}

function foldRow(id: string, path: string): Row {
  return { role: 'user', text: checkpointText({ id, summary: 'what was done', directory: '', path, transcript: 'x' }) }
}

/** An archive the size of the files given, reading as this session's or another's. */
function library(files: Record<string, unknown>, rows: Row[] = [], session = 'now') {
  return {
    rows,
    root: ROOT,
    folder: `${ROOT}/${session}`,
    read: async (path: string) => (path in files ? JSON.stringify(files[path]) : null),
  }
}

describe('naming an archive', () => {
  test('a target may carry a span of lines', () => {
    expect(parseTarget('toolu_1#L4-L9')).toEqual({ key: 'toolu_1', first: 4, last: 9 })
    expect(parseTarget('ingress:toolu_1#L4')).toEqual({ key: 'toolu_1', first: 4, last: 4 })
    expect(parseTarget(`fold:${FOLD_ID}:catalog`)).toEqual({ key: `fold:${FOLD_ID}:catalog` })
    expect(parseTarget('')).toBeNull()
    expect(parseTarget(7)).toBeNull()
  })

  test('only a file one folder below the root is in the archive', () => {
    expect(inArchive(`${ROOT}/s1/a.json`, ROOT)).toBe(true)
    expect(inArchive(`${ROOT.replace(/\//g, '\\')}\\s1\\a.json`, ROOT)).toBe(true)
    expect(inArchive(`${ROOT}/../secret.json`, ROOT)).toBe(false)
    expect(inArchive(`${ROOT}/s1/../../x.json`, ROOT)).toBe(false)
    expect(inArchive('/etc/passwd', ROOT)).toBe(false)
  })
})

describe('opening an archive', () => {
  test('this session keeps its own originals', async () => {
    const record = shadowRecord({ tool: 'Bash', toolUseId: 'call-1', text: 'the output' })
    expect(await openArchive('call-1', library({ [`${ROOT}/now/call-1.json`]: record }))).toBe('the output')
    expect(await openArchive('call-2', library({}))).toBeNull()
  })

  test('a copy that no longer holds its text is not served', async () => {
    const record = { ...shadowRecord({ tool: 'Bash', toolUseId: 'call-1', text: 'the output' }), text: 'tampered' }
    expect(await openArchive('call-1', library({ [`${ROOT}/now/call-1.json`]: record }))).toBeNull()
  })

  test('an original of an earlier session is found through the card that names it', async () => {
    const path = `${ROOT}/before/call-1.json`
    const record = shadowRecord({ tool: 'Bash', toolUseId: 'call-1', text: 'the output' })
    const card = `live-compact-checkpoint\n${archiveText(path, 'the output')}`
    const rows: Row[] = [{ role: 'user', text: '', toolResults: [{ tool_use_id: 'call-1', text: card }] }]
    expect(await openArchive('call-1', library({ [path]: record }, rows))).toBe('the output')
    // Without the card there is nothing that names it, and nothing is guessed.
    expect(await openArchive('call-1', library({ [path]: record }))).toBeNull()
  })

  test('a path outside the archive is refused even when a card names it', async () => {
    const path = '/home/u/secrets/call-1.json'
    const record = shadowRecord({ tool: 'Bash', toolUseId: 'call-1', text: 'secret' })
    const card = `live-compact-checkpoint\n${archiveText(path, 'secret')}`
    const rows: Row[] = [{ role: 'user', text: '', toolResults: [{ tool_use_id: 'call-1', text: card }] }]
    expect(await openArchive('call-1', library({ [path]: record }, rows))).toBeNull()
  })

  test('a fold leads to the archives inside what it folded', async () => {
    const inner = `${ROOT}/before/call-1.json`
    const outer = `${ROOT}/before/fold-${FOLD_ID}.json`
    const files = {
      [inner]: shadowRecord({ tool: 'Bash', toolUseId: 'call-1', text: 'the output' }),
      [outer]: foldRecord(`fold:${FOLD_ID}`, 'the folded rows', { 'call-1': inner }),
    }
    const rows = [foldRow(FOLD_ID, outer)]
    expect(await openArchive(`fold:${FOLD_ID}`, library(files, rows))).toBe('the folded rows')
    expect(await openArchive(`fold:${FOLD_ID}:catalog`, library(files, rows))).toBe('the catalog')
    expect(await openArchive('call-1', library(files, rows))).toBe('the output')
    expect(await openArchive('fold:index', library(files, rows))).toBe(`what was done → fold:${FOLD_ID}:catalog`)
  })
})

describe('what the conversation names', () => {
  test('a checkpoint is known by its own id, whatever its summary quotes', () => {
    const other = 'fedcba9876543210'
    const summary = `Earlier I saw:\n[live-compact-fold:${other}]\n${archiveText(`${ROOT}/before/fold-${other}.json`, 'x')}`
    const path = `${ROOT}/before/fold-${FOLD_ID}.json`
    const row: Row = { role: 'user', text: checkpointText({ id: FOLD_ID, summary, directory: '- d', path, transcript: 'x' }) }
    expect(foldIdOf(row)).toBe(FOLD_ID)
    expect(visibleArchives([row]).get(`fold:${FOLD_ID}`)).toBe(path)
  })

  test('a Windows home is as good as any', async () => {
    const home = 'C:\\Users\\some one/.claude/live-compact/shadow'
    const path = `${home}/before/call-1.json`
    const card = `live-compact-checkpoint\n${archiveText(path, 'kept')}`
    const rows: Row[] = [{ role: 'user', text: '', toolResults: [{ tool_use_id: 'call-1', text: card }] }]
    const read = async (at: string) =>
      at === path ? JSON.stringify(shadowRecord({ tool: 'Bash', toolUseId: 'call-1', text: 'kept' })) : null
    expect(await openArchive('call-1', { rows, root: home, folder: `${home}/now`, read })).toBe('kept')
  })
})

describe('a page', () => {
  const text = Array.from({ length: 1_000 }, (_, index) => `line ${index + 1}`).join('\n')

  test('says where it stopped', () => {
    const page = renderPage(text, { target: { key: 'c' }, offset: 10, limit: 3 })
    expect(page).toBe('c: 1000 lines, from line 10; continue with offset 13\n10\tline 10\n11\tline 11\n12\tline 12')
  })

  test('stays inside the span asked for', () => {
    const page = renderPage(text, { target: { key: 'c', first: 5, last: 6 } })
    expect(page).toBe('c: 1000 lines, from line 5\n5\tline 5\n6\tline 6')
  })

  test('shows only the lines a query names', () => {
    const page = renderPage(text, { target: { key: 'c' }, query: 'line 99' })
    expect(page).toContain('99\tline 99')
    expect(page).toContain('990\tline 990')
    expect(page).not.toContain('100\tline 100')
    expect(renderPage(text, { target: { key: 'c' }, query: 'absent' })).toContain('no line')
  })

  test('is bounded, and a line longer than one goes on by column', () => {
    const long = `${'a'.repeat(40_000)}END`
    let column = 0
    let read = ''
    for (let page = 0; page < 20; page += 1) {
      const shown = renderPage(long, { target: { key: 'c' }, column })
      expect(estimateTokens(shown)).toBeLessThan(PAGE_TOKENS + 60)
      read += shown.slice(shown.indexOf('\t') + 1)
      const next = /column (\d+)/.exec(shown.split('\n')[0] ?? '')
      if (!next) break
      column = Number(next[1])
    }
    expect(read).toBe(long)
  })
})

describe('what a fold leaves behind', () => {
  const rows: Row[] = Array.from({ length: 60 }, (_, index) => ({
    role: 'user' as const,
    text: '',
    toolResults: [{ tool_use_id: `c${index}`, text: `result ${index}\n${'word '.repeat(1_200)}` }],
  }))

  test('every line is in the transcript, and every entry points at lines that exist', () => {
    const directory = directoryOf(rows, 'fold:x')
    const lines = directory.transcript.split('\n')
    for (const [index] of rows.entries()) expect(lines.includes(`result ${index}`)).toBe(true)
    let next = 1
    for (const span of directory.catalog.matchAll(/\[(\d+) tok\] → fold:x#L(\d+)-L(\d+)/g)) {
      expect(Number(span[2])).toBe(next)
      expect(Number(span[1])).toBeLessThan(SPAN_TOKENS + 1)
      next = Number(span[3]) + 1
    }
    expect(next).toBe(lines.length + 1)
  })

  test('what stays in the conversation is bounded and points at the rest', () => {
    const directory = directoryOf(rows, 'fold:x')
    expect(estimateTokens(directory.catalog)).toBeGreaterThan(DIRECTORY_TOKENS)
    expect(estimateTokens(directory.inline)).toBeLessThan(DIRECTORY_TOKENS + 30)
    expect(directory.inline).toContain('archived spans → fold:x:catalog')
  })

  test('one enormous line is split where it can be opened', () => {
    const json: Row[] = [{ role: 'user', text: '', toolResults: [{ tool_use_id: 'c', text: `{"a":"${'漢'.repeat(9_000)}"}` }] }]
    const directory = directoryOf(json, 'fold:x')
    for (const line of directory.transcript.split('\n')) expect(estimateTokens(line)).toBeLessThan(SPAN_TOKENS)
    expect(directory.transcript.replace(/\n/g, '')).toContain('漢'.repeat(9_000))
  })

  test('the summary can be told from its frame', () => {
    const text = checkpointText({ id: FOLD_ID, summary: 'line one\nline two', directory: 'dir', path: 'p.json', transcript: '' })
    expect(text.startsWith(FOLD_MARK)).toBe(true)
    expect(checkpointBody(text)).toBe('line one\nline two')
  })
})
