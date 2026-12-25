import { describe, expect, test } from 'claude-code/testing'
import { sizesOf, type Fired, type Reading } from './host'
import { Session, type SessionSettings } from './session'
import type { State } from './state'

const SETTINGS: SessionSettings = {
  bigGate: Number.POSITIVE_INFINITY,
  takeover: true,
  ingressOffload: false,
  ingressMinTokens: 0,
  stageFold: true,
  foldConservatism: 'standard',
}
const at = (tokens: number, change: Partial<Reading> = {}): Reading => ({ tokens, window: 1_000_000, threshold: 400_000, ...change })

describe('the sizes the mod goes by', () => {
  test('follow the count the engine reports, folds ahead of cuts', () => {
    expect(sizesOf(at(0), SETTINGS)).toEqual({ limit: 400_000, gate: 320_000, start: 280_000, foldsFrom: 220_000, takeover: true, summarizes: true })
    expect(sizesOf(at(0), { ...SETTINGS, takeover: false }).start).toBe(220_000)
  })

  test('take a number of the person for both, unless it leaves nothing to work in', () => {
    const { start, foldsFrom } = sizesOf(at(0), { ...SETTINGS, minTokens: 100_000 })
    expect([start, foldsFrom]).toEqual([100_000, 100_000])
    expect(sizesOf(at(0), { ...SETTINGS, minTokens: 350_000 }).start).toBe(280_000)
  })

  test('follow the size the engine fired at, while nothing speaks against it', () => {
    const fired: Fired = { at: 250_000, reported: 400_000 }
    expect(sizesOf(at(200_000), SETTINGS, fired).limit).toBe(250_000)
    // The conversation is past it and the engine kept still; then another report.
    expect(sizesOf(at(262_000), SETTINGS, fired).limit).toBe(250_000)
    expect(sizesOf(at(263_000), SETTINGS, fired).limit).toBe(400_000)
    expect(sizesOf(at(200_000, { threshold: 300_000 }), SETTINGS, fired).limit).toBe(300_000)
  })

  test('go to the end of the window when the engine never summarizes', () => {
    const { limit, start, takeover, summarizes } = sizesOf(at(0, { threshold: null, summarizes: false }), SETTINGS)
    expect([limit, start, takeover, summarizes]).toEqual([1_000_000, 550_000, false, false])
  })
})

describe('where the engine was seen to fire', () => {
  const session = (fired?: Fired): Session => new Session('s', { turns: 0, cadence: 1, fired } as State, SETTINGS)
  const saved = (of: Session): Fired | undefined => {
    const state = { turns: 0, cadence: 1 } as State
    of.store(state)
    return state.fired
  }

  test('is taken from the state of an earlier process', () => {
    const fired = { at: 250_000, reported: 400_000 }
    expect(session(fired).measure(at(200_000)).limit).toBe(250_000)
    expect(saved(session(fired))).toEqual(fired)
  })

  test('is the smallest size seen under one report', () => {
    const one = session()
    one.noteFired(at(0), 260_000)
    one.noteFired(at(0), 300_000)
    expect(saved(one)).toEqual({ at: 260_000, reported: 400_000 })
    one.noteFired(at(0, { threshold: 500_000 }), 300_000)
    expect(saved(one)).toEqual({ at: 300_000, reported: 500_000 })
  })

  test('is forgotten when the engine does what it reports, and is nothing without a size', () => {
    const one = session({ at: 250_000, reported: 400_000 })
    one.noteFired(at(0), 0)
    one.noteFired(at(0, { threshold: null }), 100_000)
    expect(saved(one)?.at).toBe(250_000)
    one.noteFired(at(0), 395_000)
    expect(saved(one)).toBe(undefined)
  })
})
