import type { EngineInterface } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'
import { checkLanding, loadState, updateState, type State } from './state'

/** Just enough of an engine to keep one file, each call taking its turn. */
function diskOf(files: Map<string, string>): EngineInterface {
  const later = () => Promise.resolve()
  return {
    env: { get: async (name: string) => (name === 'HOME' ? '/home/u' : undefined) },
    session: { id: async () => 's1' },
    fs: {
      exists: async (path: string) => files.has(path),
      read: async (path: string) => {
        await later()
        return files.get(path) ?? ''
      },
      write: async (path: string, text: string) => {
        await later()
        files.set(path, text)
      },
    },
  } as never
}

describe('the state file', () => {
  test('changes made side by side are all kept, and one that fails holds up none', async () => {
    const $ = diskOf(new Map())
    const add = () => updateState($, (state) => { state.turns += 1 })
    const failing = updateState($, () => { throw new Error('no') }).catch(() => 'failed')
    await Promise.all([add(), add(), failing, add(), add()])
    expect(await failing).toBe('failed')
    expect((await loadState($)).turns).toBe(4)
  })

  test('a card that went with a summary was not refused', () => {
    const state = { turns: 0, cadence: 1, landing: ['gone', 'kept', 'dropped'] } as State
    checkLanding(state, new Map([['kept', true], ['dropped', false]]))
    expect(state.misses).toEqual({ dropped: 1 })
    expect(state.landing).toBeUndefined()
  })
})
