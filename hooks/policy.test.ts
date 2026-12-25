import { describe, expect, test } from 'claude-code/testing'
import {
  conservatismOf,
  cutBalance,
  ingressThreshold,
  previewPays,
  PolicyController,
  SessionEstimators,
  type Decision,
  type PolicyNode,
} from './policy'

/** A finished task of `count` groups, and the prompt of the next one. */
function finished(count: number, tokens: number): PolicyNode[] {
  const work = Array.from({ length: count }, (_, index) => ({
    id: `r${index + 1}`,
    kind: 'work' as const,
    tokens,
    complete: true,
  }))
  return [
    { id: 'u0', kind: 'user', tokens: 50, complete: true },
    ...work,
    { id: 'u1', kind: 'user', tokens: 50, complete: true },
  ]
}

function controller(usableWindow = 1_000_000, lambda = 1): PolicyController {
  return new PolicyController({ usableWindow, lambda })
}

/** Runs steps until the policy asks for a fold, and says after how many. */
function stepsToNotice(policy: PolicyController, nodes: PolicyNode[], latest: number, most: number): number {
  for (let step = 1; step <= most; step += 1) if (policy.decide(nodes, latest).notify) return step
  return Number.POSITIVE_INFINITY
}

test('a fold has to pay for itself as often as the setting says', () => {
  expect(conservatismOf('standard')).toEqual({ lambda: 1, fidelity: false })
  expect(conservatismOf('light')).toEqual({ lambda: 2, fidelity: true })
  expect(conservatismOf('1.5')).toEqual({ lambda: 1.5, fidelity: false })
  expect(conservatismOf(3)).toEqual({ lambda: 3, fidelity: true })
  // What 0.5.0 called `auto` looked at the model's name.
  expect(conservatismOf('auto')).toEqual({ lambda: 1, fidelity: false })
})

describe('long results on arrival', () => {
  test('the threshold rises with the chance of having to read the result again', () => {
    const rarely = ingressThreshold(300_000, 10, 0.1)
    const often = ingressThreshold(300_000, 10, 0.8)
    expect(rarely).toBeGreaterThan(1_299)
    expect(often).toBeGreaterThan(rarely)
    expect(ingressThreshold(5_000_000, 10, 1)).toBe(12_000)
  })

  test('a preview that hides too little is not worth the trip back', () => {
    expect(previewPays({ latest: 100_000, total: 1_400, preview: 900, body: 700 }, 10, 0.1)).toBe(false)
    expect(previewPays({ latest: 100_000, total: 6_000, preview: 900, body: 700 }, 10, 0.1)).toBe(true)
  })

  test('outputs that keep being opened again are previewed less', () => {
    const estimators = new SessionEstimators()
    const before = estimators.rereadChance()
    for (let index = 0; index < 5; index += 1) estimators.observeOffload(true)
    expect(estimators.rereadChance()).toBeGreaterThan(before)
    for (let index = 0; index < 40; index += 1) estimators.observeOffload(false)
    expect(estimators.rereadChance()).toBeLessThan(0.1)
  })
})

describe('when a fold is asked for', () => {
  /** A session whose files stay in use for long, so that savings have time to add up. */
  const lasting = (lambda = 1): PolicyController => {
    const policy = controller(1_000_000, lambda)
    policy.restore({ estimators: { tau: 40, baseTau: 40 } })
    return policy
  }

  test('only once the rent paid reaches the price', () => {
    const steps = stepsToNotice(lasting(), finished(40, 2_000), 90_000, 200)
    expect(steps).toBeGreaterThan(20)
    expect(steps).toBeLessThan(60)
  })

  test('not at all while there is room and the session looks short', () => {
    expect(stepsToNotice(controller(), finished(40, 2_000), 90_000, 400)).toBe(Number.POSITIVE_INFINITY)
  })

  test('the work of finished tasks goes first and the task at hand stays', () => {
    const policy = lasting()
    const nodes = [...finished(40, 2_000), { id: 'now', kind: 'work' as const, tokens: 500, complete: true }]
    let decision: Decision | undefined
    for (let step = 0; step < 60 && !decision?.notify; step += 1) decision = policy.decide(nodes, 90_000)
    expect(decision?.mode).toBe('done')
    expect(decision?.workIds.length).toBe(40)
    expect(decision?.workIds.includes('now')).toBe(false)
  })

  test('later when it has to pay for itself twice', () => {
    const nodes = finished(60, 2_000)
    const once = stepsToNotice(lasting(), nodes, 130_000, 400)
    const twice = stepsToNotice(lasting(2), nodes, 130_000, 400)
    expect(once).toBeLessThan(twice)
  })

  test('near the size the summarizer takes over at, it does not wait', () => {
    const policy = controller(100_000)
    const decision = policy.decide(finished(40, 2_000), 92_000)
    expect(decision.mode).toBe('urgent')
    expect(decision.urgent).toBe(true)
  })

  test('once a conversation is large its finished work is offered early, once a turn, and the task at hand is not', () => {
    const policy = new PolicyController({ usableWindow: 300_000, earlyFrom: 240_000, lambda: 1 })
    const now = Array.from({ length: 20 }, (_, i) => ({ id: `now-${i}`, kind: 'work' as const, tokens: 2_000, complete: true }))
    const nodes = [...finished(20, 2_000), ...now]
    expect(policy.decide(nodes, 236_000).notify).toBe(false)
    const decision = policy.decide(nodes, 241_000)
    expect(decision.mode).toBe('early')
    expect(decision.urgent).toBe(false)
    expect(decision.workIds.length).toBe(20)
    expect(decision.workIds.some((id) => id.startsWith('now-'))).toBe(false)
    expect(policy.decide(nodes, 243_000).notify).toBe(false)
    policy.onUserTurn()
    expect(policy.decide(nodes, 245_000).mode).toBe('early')
  })

  test('what may not be folded is never offered', () => {
    const nodes = finished(40, 2_000).map((node) => (node.id === 'r7' ? { ...node, complete: false } : node))
    const decision = controller(100_000).decide(nodes, 92_000)
    expect(decision.workIds.includes('r7')).toBe(false)
    expect(decision.workIds.length).toBe(39)
  })

  test('a process that takes over decides as the last one would have', () => {
    const first = lasting()
    const nodes = finished(40, 2_000)
    for (let step = 0; step < 4; step += 1) first.decide(nodes, 90_000)
    const second = controller()
    second.restore(JSON.parse(JSON.stringify(first.snapshot())))
    expect(stepsToNotice(second, nodes, 90_000, 100)).toBe(stepsToNotice(first, nodes, 90_000, 100))
  })

  test('a damaged snapshot is read as far as it makes sense', () => {
    const policy = controller()
    policy.restore({ rentDone: Number.NaN, rentActive: -5, estimators: { tau: 1e9, deltas: ['x'] as never } })
    expect(policy.estimators.tau).toBe(40)
    expect(policy.estimators.deltas.length).toBe(4)
    expect(policy.decide(finished(3, 100), 5_000).notify).toBe(false)
  })
})

describe('when a cut pays for its cache', () => {
  test('a small saving never does', () => {
    // The median cut measured on Opus 5.6: 26K off a 200K conversation.
    const balance = cutBalance(controller(), {
      saved: 26_000,
      suffix: 40_000,
      tokensAfter: 163_000,
      rent: 26_000 * 1_000,
    })
    expect(balance.rewritten).toBe(130_400)
    expect(balance.rent).toBeGreaterThan(balance.cost)
    expect(balance.due).toBe(false)
  })

  test('a saving larger than what is left does, once its rent is due', () => {
    const cut = { saved: 120_000, suffix: 8_000, tokensAfter: 60_000 }
    expect(cutBalance(controller(), { ...cut, rent: 120_000 * 5 }).due).toBe(false)
    expect(cutBalance(controller(), { ...cut, rent: 120_000 * 20 }).due).toBe(true)
  })
})
