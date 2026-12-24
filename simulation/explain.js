// Says why the plugin did what it did. Each answer walks the plugin's own checks
// in their order, with its own functions and limits, and is then held against
// what really happened: the simulation stops when the two disagree.
import {
  applyCuts, distinctTokens, estimateTokens, isCard, isPreview, isToolFailure, lastUserIndex, pressureOf, roundsFrom, rowTokens,
  savedBy, selectCuts, toolCalls,
  BIG_GATE, CHUNK_MIN, POINTER_TOKENS, TAKEOVER_MIN_STEPS, TAKEOVER_SHARE,
} from '../hooks/plan'
import { gateOf, startOf } from '../hooks/host'
import { applyFolds } from '../hooks/fold'
import { isReading, previewOf } from '../hooks/ingress'
import { foldCost, ingressThreshold, reworkCost, rewritten, POLICY_PRIORS } from '../hooks/policy'

export const number = (value) => Math.round(value).toLocaleString('en-US')

export function gatesOf(host, options) {
  const reading = { tokens: 0, window: host.window, threshold: host.threshold }
  const gate = gateOf(reading, BIG_GATE)
  const min = startOf(reading, gate, options.minTokens)
  return { min, pressure: pressureOf(gate, min), gate, engine: host.threshold }
}

// ── A result on its way in ──────────────────────────────────────────────────

export function explainArrival(call, { options, controller, latest }) {
  const total = estimateTokens(call.text)
  const whole = (kind, reason) => ({ previewed: false, kind, reason })
  if (!options.enabled) return whole('off', '插件已关闭')
  if (!options.ingressOffload || !controller) return whole('off', '入站预览已关闭')

  const { estimators } = controller
  const policy = { latest, carrySteps: Math.round(estimators.tau), rereadChance: estimators.rereadChance(), minTokens: 0 }
  const arrival = { tool: call.tool, toolUseId: call.id, text: call.text, isError: call.isError, input: call.input, path: '/home/you/.claude/live-compact/shadow/demo/x.json' }
  // Any other result this long is previewed whatever the thresholds say.
  if (previewOf({ ...arrival, text: 'x'.repeat(200_001) }, policy) === null) return whole('kept', '这类工具的结果从不换成预览')

  const reading = isReading(call.tool, call.input)
  const base = reading ? POLICY_PRIORS.DEFAULT_READ_HARD_CAP : ingressThreshold(latest, policy.carrySteps, policy.rereadChance)
  const threshold = Math.max(base, call.isError ? POLICY_PRIORS.ERROR_INGRESS_FLOOR_TOKENS : 0)
  if (total <= threshold) {
    if (total <= 1_300) return whole('small', `${number(total)} token，没到 ${number(threshold)} 的门槛`)
    if (reading) return whole('read', `模型主动读的内容，门槛放宽到 ${number(threshold)}`)
    return whole('failed', `失败输出要留全，门槛放宽到 ${number(threshold)}`)
  }
  const preview = previewOf(arrival, policy)
  if (!preview) return whole('thin', '换成预览省不了多少')
  return { previewed: true, kind: 'preview', reason: `${number(total)} token，超过 ${number(threshold)} 的门槛：原文归档，只给预览，省 ${number(preview.saved)}` }
}

// ── The fold's account ──────────────────────────────────────────────────────

/** What carrying the finished work has cost against what folding it would. */
export function ledgerOf(controller, before, decision, latest) {
  const { estimators } = controller
  const { usableWindow, lambda } = controller.config
  const inventory = decision.inventory
  const net = Math.max(0, inventory.completedTokens - estimators.expectedSummary(inventory.completedTokens))
  const suffix = POLICY_PRIORS.SUFFIX_TEXT_TOKENS + inventory.keptAfterCompleted + inventory.activeTokens
  const missed = estimators.doneMissRate()
  const reread = missed > 0 ? missed * reworkCost(Math.max(0, latest - inventory.completedTokens), POLICY_PRIORS.DEFAULT_RELOAD_SLICE_TOKENS) : 0
  const price = lambda * (foldCost(latest, estimators.compactOut, rewritten(suffix, latest)) + reread)
  const paid = before.rentDone + net
  if (decision.mode === 'done' && paid < price) throw new Error('fold ledger disagrees with the policy')
  return { finished: inventory.completedTokens, paid, price, headroom: usableWindow - latest, margin: estimators.brakingMargin(usableWindow) }
}

// ── The end of a turn ───────────────────────────────────────────────────────

const imagesIn = (rows) => new Set(rows.filter((row) => row.image).flatMap((row) => row.toolResults.map((result) => result.tool_use_id)))

/** The local cut as the plugin would plan it over these rows. */
function planOf(ctx, rows, images) {
  const { options, host, tokens } = ctx
  const { min, pressure } = gatesOf(host, options)
  const plan = selectCuts(rows, {
    urgentTokens: min, chunkMin: CHUNK_MIN, pointerTokens: POINTER_TOKENS, bigGate: BIG_GATE,
    keepRounds: options.keepRounds, cutFailed: options.cutFailed, minGain: 0,
    totalTokens: tokens, guard: tokens < pressure, unrebuildable: images,
  })
  return options.localCut ? plan.cuts : []
}

/** Who answers when the engine is about to summarize: the plugin's cut or the engine's summary, and why. */
export function explainTakeover({ options, rows, folds, tokens, since, after, shadowOf, recall }) {
  const size = tokens + rows.slice(rows.findLastIndex((row) => row.role === 'assistant') + 1).reduce((sum, row) => sum + rowTokens(row), 0)
  const folded = applyFolds(rows, folds)
  const plan = selectCuts(folded.rows, {
    urgentTokens: 0, chunkMin: CHUNK_MIN, pointerTokens: POINTER_TOKENS, bigGate: Number.POSITIVE_INFINITY,
    keepRounds: Math.max(1, options.keepRounds), cutFailed: options.cutFailed, minGain: 0,
    totalTokens: size, guard: false, unrebuildable: imagesIn(rows), shadowOf, recall,
  })
  const cuts = options.localCut ? plan.cuts : []
  const freed = distinctTokens(rows) - distinctTokens(applyCuts(folded.rows, cuts))
  const share = `裁剪加待生效的折叠能腾出 ${number(freed)}，占 ${Math.floor((100 * freed) / size)}%`
  const [stands, why] = !options.enabled || !options.takeover ? [false, '接管已关闭']
    : since < TAKEOVER_MIN_STEPS ? [false, `上次接管才过了 ${since} 次请求又满了，说明裁剪不够用`]
      : cuts.length === 0 && folded.applied.length === 0 ? [false, '没有可裁可折的内容']
        : freed < size * TAKEOVER_SHARE ? [false, `${share}，不到 ${100 * TAKEOVER_SHARE}%`] : [true, `${share}，够 ${100 * TAKEOVER_SHARE}% 了`]
  if (stands !== (after !== null)) throw new Error(`explanation disagrees on the takeover: ${why}`)
  return { stands, why, cuts: stands ? cuts.length : 0, folds: stands ? folded.applied.length : 0 }
}

export function explainEnd(ctx) {
  const { options, host, rows, before, after, tokens, end, asked } = ctx
  const limits = gatesOf(host, options)
  const folds = before.folds ?? []
  const folding = folds.reduce((sum, fold) => sum + fold.saved, 0)
  const folded = applyFolds(rows, folds)
  const taken = folded.applied.length
  const cuts = planOf(ctx, folded.rows)
  // Images only show in a larger read the plugin makes once it is cutting.
  const real = planOf(ctx, folded.rows, imagesIn(rows))
  const pictured = cuts.length - real.length
  const waits = before.turns + 1 < before.cadence
  const { balance } = after.seen ?? {}
  const reach = tokens >= limits.pressure ? `；已过压力线 ${number(limits.pressure)}，当前任务的结果也算在内，只留最近 ${options.keepRounds} 轮` : ''
  const weighed = options.cutTiming === 'economic' && taken === 0 && tokens < limits.pressure

  const checks = [
    ['插件开着吗', options.enabled, options.enabled ? '开着' : 'enabled 关闭'],
    ['这一轮正常结束了吗', end !== 'aborted', end === 'aborted' ? '被打断：最后一次请求还悬着，此时改历史有风险，什么都不做' : '正常结束'],
    ['引擎没有刚做过整体摘要', !before.resting, before.resting ? '刚摘要过：剩下的都是新内容，缓存也刚写好，歇一轮' : '没有'],
    ['回复没有被输出上限截断', end !== 'max_tokens', end === 'max_tokens' ? '回复写到一半被截断，马上要续写，先不动它依据的历史' : '没有截断'],
    ['上下文够大', tokens >= limits.min || taken > 0, tokens >= limits.min ? `${number(tokens)}，起点 ${number(limits.min)}` : taken > 0 ? `${number(tokens)}，没到起点 ${number(limits.min)}，但有折叠在等` : `${number(tokens)}，没到起点 ${number(limits.min)}：离整体摘要还远，先不动`],
    ['还没到停手线', tokens - folding < limits.gate, `${number(tokens)}${folding ? ` − 待生效折叠 ${number(folding)}` : ''}，停手线 ${number(limits.gate)}${tokens - folding >= limits.gate ? `：离引擎的整体摘要不远了，等到 ${number(limits.engine)} 一次处理，免得缓存连断两次` : ''}`],
    ['有东西可裁或可折', cuts.length > 0 || taken > 0, cuts.length || taken ? [taken && `${taken} 段折叠`, cuts.length && `${real.length} 个旧结果，可省 ${number(savedBy(real))}${pictured > 0 ? `（另有 ${pictured} 个带图片，执行时会排除）` : ''}${reach}`].filter(Boolean).join(' + ') : options.localCut ? '没有够格的旧结果，原因见下方逐条判定' : '裁剪已关闭，也没有待生效的折叠'],
  ]
  if (options.cutTiming === 'economic') {
    checks.push(['裁了划算吗', !weighed || balance?.due === true,
      !weighed ? (taken ? '历史反正要改写，顺带裁，不再算账' : '已过压力线，不再算账')
        : balance ? `继续带着它们已多花 ${number(balance.rent)}，裁掉要付 ${number(balance.cost)}（重写约 ${number(balance.rewritten)} token）：${balance.due ? '该裁了' : `才到 ${Math.min(99, Math.floor((100 * balance.rent) / balance.cost))}%，再等等`}` : ''])
  }
  checks.push(['不在间隔期内', !waits || taken > 0, waits && taken === 0 ? '上一轮刚裁过，隔一轮再裁，免得缓存连着断两次' : taken && waits ? '有折叠在等，不受间隔限制' : '可以裁'])

  const stop = checks.findIndex(([, pass]) => !pass)
  const gates = checks.map(([label, pass, detail], index) => ({ label, detail: stop >= 0 && index > stop ? '' : detail, status: stop < 0 || index < stop ? 'pass' : index === stop ? 'stop' : 'skipped' }))
  if ((stop < 0) !== (asked !== null)) throw new Error(`explanation disagrees on whether to cut: stopped at ${gates[stop]?.label}`)
  if (stop >= 0) return { gates, asked: false, cut: [], folds: 0, saved: 0, why: gates[stop].label, detail: gates[stop].detail }

  const was = new Map(asked.before.flatMap((row) => (row.toolResults ?? []).map((result) => [result.tool_use_id, result.text])))
  const cut = asked.after.flatMap((row) => (row.toolResults ?? []).filter((result) => isCard(result.text) && !isCard(was.get(result.tool_use_id))).map((result) => ({ id: result.tool_use_id, card: result.text, saved: estimateTokens(was.get(result.tool_use_id)) - estimateTokens(result.text) })))
  const cutSaved = cut.reduce((sum, one) => sum + one.saved, 0)
  return { gates, asked: true, skipped: asked.skip, cut, folds: taken, foldSaved: folding, saved: cutSaved + (taken ? folding : 0), summaries: folds.map((fold) => fold.text) }
}

const FATE = {
  cut: '这次换成了卡片',
  ready: '够格了，但上面有一关没过，先留着',
  folded: '随阶段一起折叠进归档',
  card: '以前已经换成卡片',
  preview: '到达时就是预览，本来就短',
  active: '属于刚做完的这个任务，接下来多半还要用',
  recent: '在保留的最近几轮里',
  floor: '排在上一张卡片前面：回头改它，会让卡片之后的缓存全部再断一次',
  image: '带图片：宿主只能用文字重建这一行，图会丢',
  small: `不到 ${number(CHUNK_MIN)} token，换卡片不划算`,
  failed: '失败输出，保留完整诊断',
  beside: '同一轮里有长的 Read，只裁那个 Read',
  off: '裁剪已关闭',
}

/** Every tool result still in the conversation, and why it stays or goes. */
export function explainResults(ctx, ending) {
  const { options, host, rows, before, tokens } = ctx
  if (!options.enabled) return []
  const { min, pressure } = gatesOf(host, options)
  /** Below the start nothing is cut, not even beside a fold that lands. */
  const started = tokens >= min
  const kept = applyFolds(rows, before.folds ?? [])
  const left = new Set(kept.rows.flatMap((row) => (row.toolResults ?? []).map((result) => result.tool_use_id)))
  const calls = toolCalls(rows)
  const guarded = tokens < pressure && lastUserIndex(kept.rows) >= 0
  const promptAt = lastUserIndex(kept.rows)
  const finished = roundsFrom(kept.rows).filter((round) => round.results.length > 0)
  const closed = guarded ? finished.filter((round) => round.end < promptAt) : finished
  const keep = Math.min(closed.length, options.keepRounds)
  const floor = kept.rows.findLastIndex((row) => (row.toolResults ?? []).some((result) => isCard(result.text)))
  const images = imagesIn(rows)

  const fates = new Map()
  for (const round of finished) {
    const inRound = round.results.flatMap((index) => (kept.rows[index].toolResults ?? []).map((result) => ({ index, result, tokens: estimateTokens(result.text) })))
    const longRead = inRound.some((one) => calls.get(one.result.tool_use_id)?.tool === 'Read' && one.tokens >= CHUNK_MIN)
    for (const { index, result, tokens: weight } of inRound) {
      const id = result.tool_use_id
      const tool = calls.get(id)?.tool
      const at = closed.indexOf(round)
      fates.set(id,
        isCard(result.text) ? 'card'
        : isPreview(result.text, id) ? 'preview'
        : !options.localCut ? 'off'
        : at < 0 ? 'active'
        : at >= closed.length - keep ? 'recent'
        : weight < CHUNK_MIN ? 'small'
        : isToolFailure(result.text, result.isError) && !(options.cutFailed && weight >= 4_000) ? 'failed'
        : images.has(id) ? 'image'
        : index <= floor ? 'floor'
        : longRead && tool !== 'Read' ? 'beside'
        : 'ready')
    }
  }
  const ready = [...fates].filter(([, fate]) => fate === 'ready').map(([id]) => id).sort().join()
  const planned = planOf(ctx, kept.rows, images).map((cut) => cut.toolUseId).sort().join()
  if (started && tokens < BIG_GATE && ready !== planned) throw new Error(`explanation disagrees on what to cut: ${ready} / ${planned}`)
  if (started && ending.asked && !ending.skipped && ready !== ending.cut.map((cut) => cut.id).sort().join()) throw new Error('explanation disagrees with the cut that was made')

  return rows.flatMap((row) => (row.toolResults ?? []).map((result) => {
    const id = result.tool_use_id
    let fate = left.has(id) ? fates.get(id) : 'folded'
    if (fate === 'ready' && started && ending.asked && !ending.skipped) fate = 'cut'
    const use = calls.get(id)
    const { file_path, command, pattern, url, query, action, target } = use?.input ?? {}
    return { id, tool: use?.tool ?? '', title: file_path ?? command ?? pattern ?? url ?? (target ? `${action} ${target}` : (query ?? action ?? '')), tokens: estimateTokens(result.text), fate, why: FATE[fate] }
  }))
}
