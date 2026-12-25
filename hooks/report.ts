import { pressureOf } from './plan'
import type { Reading, Sizes } from './host'
import { NO_TOTALS, type State } from './state'

function amount(tokens: number): string {
  return Math.abs(tokens) >= 1_000 ? `${(tokens / 1_000).toFixed(1)}K` : String(Math.round(tokens))
}

/** What `/live-compact` prints. */
export function reportOf(
  state: State,
  now: {
    reading: Reading
    sizes: Sizes
    /** The size past which the person wants the end of a turn left alone. */
    stop: number
    pager: boolean
    settings: { localCut: boolean; economic: boolean; takeover: boolean; ingressOffload: boolean; stageFold: boolean }
  },
): string {
  const { reading, settings } = now
  const { gate, start, foldsFrom, limit } = now.sizes
  const totals = state.totals ?? NO_TOTALS
  const needsPager = (on: boolean): string => (!on ? 'off' : now.pager ? 'on' : 'off here (this host gave the plugin no tool)')
  const lines = [
    'Live Compact',
    `Context: ${reading.tokens > 0 ? amount(reading.tokens) : 'not reported'}; ${now.sizes.summarizes ? 'the engine summarizes at about' : 'automatic compaction is off, the window ends at'} ${amount(limit)}${now.sizes.summarizes && reading.threshold && limit < reading.threshold ? ` (it says ${amount(reading.threshold)}, but fired there)` : ''}`,
    `Cuts start at ${amount(start)}${foldsFrom === start ? '' : `, folds at ${amount(foldsFrom)}`}; the current task is left alone ${now.sizes.takeover ? 'until the engine would summarize' : `below ${amount(pressureOf(gate, start))}`}${Number.isFinite(now.stop) ? `; past ${amount(now.stop)} the end of a turn is left alone` : ''}`,
    `Cuts: ${settings.localCut ? (settings.economic ? 'on, when they pay' : 'on, after every turn that has some') : 'off'} — ${totals.cuts} results, ${amount(totals.cutTokens)} tokens`,
    `Previews: ${needsPager(settings.ingressOffload)} — ${totals.previews} results, ${amount(totals.previewTokens)} tokens`,
    `Folds: ${needsPager(settings.stageFold)} — ${totals.folds} stages, ${amount(totals.foldTokens)} tokens${state.folds ? `, ${state.folds.length} waiting for the turn to end` : ''}`,
    `In place of the engine's summary: ${now.sizes.takeover ? 'on' : settings.takeover ? 'off here (the engine never makes one)' : 'off'} — ${totals.takeovers} times`,
    `Archive reads: ${totals.recalls}`,
  ]
  // Measured, where the lines above are estimates of the texts taken out.
  const { sizes } = state
  if (sizes) {
    lines.push(
      `Last rewrite, by the requests around it: ${amount(sizes.before)} before, ${amount(sizes.after)} after, new messages included`,
    )
  }
  if (totals.compared > 1) {
    lines.push(`All ${totals.compared} rewrites measured that way: ${amount(totals.shrunk)} tokens less`)
  }
  if (state.blocked) lines.push(`Not cutting: ${state.blocked}`)
  const plan = state.seen?.plan
  if (plan) lines.push(`Last look: ${plan.rounds} tool rounds, ${plan.closed} finished, ${plan.candidates} old enough to cut`)
  const balance = state.seen?.balance
  if (balance) {
    lines.push(
      `Next cut: ${balance.due ? 'pays' : 'does not pay yet'} — saves ${amount(balance.saved)} per request, rewrites ${amount(balance.rewritten)}; ${Math.min(100, Math.round((100 * balance.rent) / Math.max(1, balance.cost)))}% of its price already spent on carrying`,
    )
  }
  if (totals.measured > 0) {
    lines.push(
      `Prompt cache: ${totals.measured} rewrites sent ${amount(totals.rewritten / totals.measured)} tokens uncached on average in the request after`,
    )
  }
  return lines.join('\n')
}
