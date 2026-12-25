// The page: settings, the context over time, and one turn at a time in detail.
import { simulate, HOSTS } from './stage.js'
import { number } from './explain.js'

const SVG = 'http://www.w3.org/2000/svg'
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith('on')) node.addEventListener(key.slice(2), value)
    else if (value !== undefined && value !== false) node.setAttribute(key, value === true ? '' : value)
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined && child !== false))
  return node
}
function draw(tag, props = {}, text) {
  const node = document.createElementNS(SVG, tag)
  for (const [key, value] of Object.entries(props)) node.setAttribute(key, value)
  if (text !== undefined) node.textContent = text
  return node
}
const short = (tokens) => `${Math.round(tokens / 1000)}K`
const money = (value) => `$${value.toFixed(value < 1 ? 3 : 2)}`

const FRESH = { host: '1m', model: 'claude-opus-5-6', cutTiming: 'eager', minTokens: '', keepRounds: '', answersNotices: true, ingressOffload: false, localCut: true, takeover: true, stageFold: true, cutFailed: false }
const SELECTS = [
  ['host', '上下文窗口', Object.entries(HOSTS).map(([key, host]) => [key, host.label])],
  ['model', '模型（只影响费用）', [['claude-opus-5-6', 'Claude Opus 5.6'], ['claude-haiku-5-5', 'Claude Haiku 5.5'], ['deepseek-v4.1-flash', 'DeepSeek v4.1 Flash']]],
  ['cutTiming', '裁剪时机 cutTiming', [['eager', 'eager：有就裁（默认）'], ['economic', 'economic：划算才裁']]],
  ['minTokens', '起点 minTokens', [['', '摘要线的 55%（默认）'], ['20000', '20,000（旧默认）']]],
  ['keepRounds', '保留轮数 keepRounds', [['', '3 轮（默认）'], ['0', '不保留'], ['6', '6 轮']]],
]
const CHECKS = [['ingressOffload', '入站预览'], ['localCut', '裁剪旧结果'], ['takeover', '接管整体摘要'], ['stageFold', '阶段折叠'], ['cutFailed', '长失败也裁'], ['answersNotices', '模型会响应折叠提示']]

const FATES = {
  cut: '裁成卡片', folded: '折叠归档', ready: '够格，但没动手', enough: '够格，但地方已够', active: '当前任务', recent: '最近几轮', small: '太小', failed: '失败输出', image: '带图片',
  floor: '在旧卡片之前', preview: '已是预览', card: '已是卡片', off: '裁剪已关',
}

export async function mount(app, manifest) {
  const defaults = Object.fromEntries(Object.entries(manifest.userConfig).filter(([, field]) => 'default' in field).map(([key, field]) => [key, field.default]))
  const settings = { ...FRESH }
  let run
  let bare
  let at = 7

  const summary = el('div')
  const detail = el('section')
  const rules = el('section')
  const bar = el('section', { class: 'settings' })
  const controls = () => bar.replaceChildren(
    ...SELECTS.map(([key, label, choices]) => el('label', {}, label, el('select', { onchange: (event) => change(key, event.target.value) }, choices.map(([value, text]) => el('option', { value, selected: settings[key] === value }, text))))),
    ...CHECKS.map(([key, label]) => {
      const box = el('input', { type: 'checkbox', onchange: (event) => change(key, event.target.checked) })
      box.checked = settings[key]
      return el('label', { class: 'check' }, box, label)
    }),
    el('button', { onclick: () => { Object.assign(settings, FRESH); controls(); refresh() } }, '恢复默认'),
  )
  const change = (key, value) => { settings[key] = value; refresh() }

  async function refresh() {
    app.setAttribute('aria-busy', 'true')
    // Lets the page show that it is busy; the run itself then goes through in one piece.
    await new Promise((resolve) => setTimeout(resolve, 30))
    const { host, model, answersNotices, minTokens, keepRounds, ...options } = settings
    const setup = { host, model, answersNotices, defaults }
    // One after the other: the plugin keeps one session per process.
    const numbers = Object.entries({ minTokens, keepRounds }).filter(([, value]) => value !== '').map(([key, value]) => [key, Number(value)])
    run = await simulate({ ...options, ...Object.fromEntries(numbers) }, setup)
    bare = await simulate({ enabled: false }, setup)
    show()
    app.removeAttribute('aria-busy')
  }
  function show() {
    summary.replaceChildren(overview(run, bare), chart(run, bare, at, select), strip(run, at, select))
    detail.replaceChildren(...turnView(run, at, select))
    rules.replaceChildren(...rulesView(run))
  }
  const select = (index) => { at = Math.max(0, Math.min(run.turns.length - 1, index)); show() }
  document.addEventListener('keydown', (event) => {
    if (/^(?:SELECT|INPUT)$/.test(event.target.tagName) || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'ArrowLeft') select(at - 1)
    if (event.key === 'ArrowRight') select(at + 1)
  })

  controls()
  await refresh()
  app.replaceChildren(
    el('header', {}, el('h1', {}, 'Live Compact 压缩模拟'), el('p', { class: 'soft' }, `对话和宿主是模拟的，插件是真的：页面里直接运行 ${manifest.version} 版的源码。改任何设置都会从头重跑；点某一轮，看它为什么压缩或不压缩。`)),
    bar, el('section', {}, summary), detail, rules,
  )
}

// ── Overview ────────────────────────────────────────────────────────────────

function overview(run, bare) {
  const totals = run.totals ?? {}
  const peak = (one) => Math.max(...one.requests.map((request) => request.prompt))
  const mean = (one) => one.requests.reduce((sum, request) => sum + request.prompt, 0) / one.requests.length
  const stat = (value, label) => el('div', {}, el('b', {}, value), el('span', {}, label))
  return el('div', { class: 'stats' },
    stat(`${short(mean(run))} / ${short(mean(bare))}`, `平均上下文：装插件 / 不装（峰值 ${short(peak(run))} / ${short(peak(bare))}）`),
    stat(number(totals.previews ?? 0), `次预览，挡在外面 ${short(totals.previewTokens ?? 0)} token`),
    stat(number(totals.cuts ?? 0), `个旧结果裁成卡片，减少 ${short(totals.cutTokens ?? 0)}`),
    stat(number(totals.folds ?? 0), `段折叠成摘要，减少 ${short(totals.foldTokens ?? 0)}`),
    stat(`${money(run.cost)} / ${money(bare.cost)}`, '按标价估算的费用：装插件 / 不装'),
  )
}

const outcomeOf = (turn) => {
  const { ending } = turn
  const compacted = turn.compactions.at(-1)
  if (!ending.asked && compacted) return compacted.stands ? { kind: 'cut', word: '接管摘要' } : { kind: 'pass', word: '整体摘要' }
  if (!ending.asked) return { kind: 'pass', word: { '有东西可裁或可折': '没东西可裁', '不在间隔期内': '间隔期', '还没到停手线': '过停手线', '引擎没有刚做过整体摘要': '刚摘要过', '回复没有被输出上限截断': '等续写', '这一轮正常结束了吗': '被打断', '裁了划算吗': '还不划算' }[ending.why] ?? '不动' }
  if (ending.skipped) return { kind: 'pass', word: '没裁成' }
  return ending.folds ? { kind: 'fold', word: ending.cut.length ? `折叠+裁 ${ending.cut.length}` : `折叠 ${ending.folds} 段` } : { kind: 'cut', word: `裁 ${ending.cut.length} 个` }
}

function chart(run, bare, at, select) {
  const W = 1100, H = 330, left = 58, right = 12, top = 84, bottom = 24
  const limits = run.gates
  const lengths = run.turns.map((turn, index) => Math.max(turn.to - turn.from, bare.turns[index].to - bare.turns[index].from) + 1.6)
  const total = lengths.reduce((sum, one) => sum + one, 0)
  const starts = lengths.map((_, index) => left + ((W - left - right) * lengths.slice(0, index).reduce((sum, one) => sum + one, 0)) / total)
  const widthOf = (index) => ((W - left - right) * lengths[index]) / total
  const ceiling = Math.max(limits.engine * 1.06, ...bare.requests.map((request) => request.prompt))
  const y = (tokens) => H - bottom - ((H - bottom - top) * tokens) / ceiling
  const place = (one) => one.turns.flatMap((turn, index) => one.requests.slice(turn.from, turn.to + 1).map((request, step) => ({ ...request, index, step, x: starts[index] + (widthOf(index) * (step + 0.8)) / (turn.to - turn.from + 1.6) })))
  const points = place(run)
  const base = place(bare)
  const svg = draw('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': '每次请求的上下文大小，以及预览、裁剪、折叠和引擎摘要发生的位置' })

  svg.append(draw('rect', { x: starts[at], y: 0, width: widthOf(at), height: H - bottom, fill: 'var(--wash)' }))
  for (let tick = 0; tick <= ceiling; tick += ceiling > 250_000 ? 100_000 : 50_000) {
    svg.append(draw('line', { x1: left, x2: W - right, y1: y(tick), y2: y(tick), stroke: 'var(--line)' }), draw('text', { x: left - 8, y: y(tick) + 4, 'text-anchor': 'end' }, tick ? short(tick) : '0'))
  }
  for (const [tokens, name] of [[limits.engine, '引擎整体摘要'], [limits.min, '开始裁剪'], ...(Number.isFinite(limits.stop) ? [[limits.stop, '停手线']] : []), ...(limits.spares ? [] : [[limits.pressure, '压力线']])]) {
    svg.append(draw('line', { x1: left, x2: W - right, y1: y(tokens), y2: y(tokens), stroke: 'var(--soft)', 'stroke-width': 1.5, 'stroke-dasharray': '6 4' }), draw('text', { x: left + 6, y: y(tokens) - 4 }, `${name} ${number(tokens)}`))
  }
  run.turns.forEach((_, index) => svg.append(draw('text', { x: starts[index] + widthOf(index) / 2, y: H - 7, 'text-anchor': 'middle' }, String(index + 1))))
  const path = (list) => list.map((point, index) => `${index ? 'L' : 'M'}${point.x.toFixed(1)} ${y(point.prompt).toFixed(1)}`).join('')
  svg.append(draw('path', { d: path(base), fill: 'none', stroke: 'var(--soft)', 'stroke-width': 2, 'stroke-linejoin': 'round', opacity: 0.45 }), draw('path', { d: path(points), fill: 'none', stroke: 'var(--ink)', 'stroke-width': 2, 'stroke-linejoin': 'round' }))

  const lane = (row, name) => svg.append(draw('text', { x: left - 8, y: 16 + row * 17, 'text-anchor': 'end' }, name))
  const dot = (row, x, color) => svg.append(draw('circle', { cx: x, cy: 12 + row * 17, r: 5, fill: color, stroke: 'var(--surface)', 'stroke-width': 2 }))
  ;['预览', '裁剪', '折叠', '摘要'].forEach((name, row) => lane(row, name))
  run.turns.forEach((turn, index) => {
    const end = starts[index] + widthOf(index) - 4
    for (const point of points.filter((one) => one.index === index)) if (turn.steps[point.step]?.calls.some((call) => call.previewed)) dot(0, point.x, 'var(--preview)')
    if (turn.ending.cut.length) dot(1, end, 'var(--cut)')
    if (turn.ending.folds) dot(2, end, 'var(--fold)')
    for (const one of turn.compactions) {
      const x = points.find((point) => point.index === index && point.step === one.step)?.x ?? end
      if (!one.stands) dot(3, x, 'var(--soft)')
      if (one.cuts) dot(1, x, 'var(--cut)')
      if (one.folds) dot(2, x, 'var(--fold)')
    }
  })

  const cross = draw('line', { y1: 0, y2: H - bottom, stroke: 'var(--soft)', visibility: 'hidden' })
  svg.append(cross)
  const tip = el('div', { class: 'tip', hidden: true })
  const box = el('div', { class: 'chart' }, svg, tip)
  const nearest = (event) => {
    const bounds = svg.getBoundingClientRect()
    const x = ((event.clientX - bounds.left) * W) / bounds.width
    return points.reduce((best, point) => (Math.abs(point.x - x) < Math.abs(best.x - x) ? point : best))
  }
  svg.addEventListener('pointermove', (event) => {
    const point = nearest(event)
    const other = base.filter((one) => one.index === point.index).reduce((best, one) => (Math.abs(one.x - point.x) < Math.abs(best.x - point.x) ? one : best))
    cross.setAttribute('x1', point.x); cross.setAttribute('x2', point.x); cross.setAttribute('visibility', 'visible')
    tip.hidden = false
    tip.replaceChildren(el('div', { class: 'soft' }, `第 ${point.index + 1} 轮 · 第 ${point.step + 1} 次请求`), el('div', {}, el('b', {}, number(point.prompt)), ' 装插件'), el('div', {}, el('b', {}, number(other.prompt)), ' 不装'), el('div', { class: 'soft' }, `缓存读到 ${number(point.cached)}，重新写入 ${number(point.uncached)}`))
    const share = point.x / W
    tip.style.left = share < 0.6 ? `calc(${share * 100}% + 12px)` : 'auto'
    tip.style.right = share < 0.6 ? 'auto' : `calc(${(1 - share) * 100}% + 12px)`
  })
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden') })
  svg.addEventListener('click', (event) => select(nearest(event).index))
  const plain = el('i'); plain.style.opacity = 0.35
  return el('div', {}, el('div', { class: 'scroll' }, box), el('div', { class: 'legend' }, el('span', {}, el('i'), '装插件的上下文'), el('span', {}, plain, '不装插件'), el('span', {}, '横轴是第几轮，点击可选中')))
}

function strip(run, at, select) {
  return el('div', { class: 'turns' }, run.turns.map((turn, index) => {
    const { kind, word } = outcomeOf(turn)
    return el('button', { 'aria-pressed': String(index === at), 'data-kind': kind, onclick: () => select(index) }, el('b', {}, `${index + 1}`), word)
  }))
}

// ── One turn ────────────────────────────────────────────────────────────────

function verdictOf(turn) {
  const { ending, tokens } = turn
  const size = `上下文 ${number(tokens.end)} → ${number(tokens.next)}`
  const compacted = turn.compactions.at(-1)
  const midway = compacted ? (compacted.stands ? '这一轮进行到一半时，插件已经替引擎的整体摘要裁过一次。' : '这一轮进行到一半时，引擎做了整体摘要。') : ''
  if (!ending.asked) return `${midway}${midway ? '结束时没有再压缩' : '这一轮结束时没有压缩'}，卡在「${ending.why}」：${ending.detail}。`
  if (ending.skipped) return `插件提出了压缩，但执行时放弃了：${ending.skipped}`
  const parts = [ending.folds && `${ending.folds} 段历史换成模型写的摘要`, ending.cut.length && `${ending.cut.length} 个旧结果换成卡片`].filter(Boolean)
  return `这一轮结束后压缩了：${parts.join('，')}。${size}。`
}

function turnView(run, at, select) {
  const turn = run.turns[at]
  return [
    el('div', { class: 'head' },
      el('div', {}, el('h2', {}, `第 ${at + 1} 轮：「${turn.ask}」`), el('p', { class: 'verdict' }, verdictOf(turn))),
      el('nav', {}, el('button', { onclick: () => select(at - 1) }, '← 上一轮'), el('button', { onclick: () => select(at + 1) }, '下一轮 →'))),
    el('div', { class: 'two' },
      el('div', {}, el('h3', {}, '进行中：每个工具结果到达时'), arrivals(turn)),
      el('div', {}, el('h3', {}, '回合结束：按顺序过这几关，全过才压缩'), gates(turn), sample(turn))),
    el('div', { style: 'margin-top:20px' }, el('h3', {}, '此刻对话里的每个工具结果，去还是留'), results(turn)),
  ]
}

function arrivals(turn) {
  const items = turn.steps.flatMap((step, index) => {
    const notice = turn.notices.find((one) => one.step === index)
    const rows = step.calls.map((call) => {
      const folding = call.tool.includes('live_compact') && call.title.startsWith('折叠')
      const row = [
        el('div', { class: 'call' }, el('span', { class: `tag ${call.previewed ? 'preview' : folding ? 'fold' : ''}` }, call.previewed ? '预览' : folding ? '折叠' : '完整'), el('code', { title: `${call.tool} ${call.title}` }, `${call.tool.replace(/^mcp__cc-live-compact__/, '')} ${call.title}`), el('span', { class: 'num soft' }, call.previewed ? `${number(call.tokens)} → ${number(call.kept)}` : number(call.tokens))),
        el('p', {}, folding ? `${call.shown.startsWith('Accepted') ? '已接受：原文先归档，等这一轮结束再替换进对话' : `被拒绝：${call.shown}`}` : call.tool.includes('live_compact') ? '模型用插件的工具翻回归档原文，只取需要的几行' : `${call.reason}${call.image ? '；含一张图片' : ''}`),
      ]
      if (call.previewed) row.push(el('details', { style: 'padding-left:70px' }, el('summary', {}, '看模型实际收到的预览'), el('pre', {}, call.shown)))
      return el('li', {}, row)
    })
    if (notice) {
      const { ledger } = notice
      const why = {
        urgent: ledger.headroom < 0 ? `已经超过折叠的最后期限 ${number(-ledger.headroom)}` : `离折叠的最后期限只剩 ${number(ledger.headroom)}，不到刹车距离 ${number(ledger.margin)}`,
        early: '对话已经很长（过了摘要线的八成），趁还有余地先折叠已完成的任务，手头的任务不动',
        done: `继续带着旧任务已多花 ${number(ledger.paid)}，超过折叠的价钱 ${number(ledger.price)}`,
      }[notice.mode] ?? '继续带着旧内容已不划算'
      const answer = notice.answered ? '模型照做了' : '模型没有理会，继续干活'
      rows.push(el('li', {}, el('div', { class: 'call' }, el('span', { class: 'tag fold' }, '提示'), el('span', {}, `插件请模型折叠 ${notice.ranges} 段历史`), ''), el('p', {}, `${why}。${answer}。`), el('details', { style: 'padding-left:70px' }, el('summary', {}, '看提示原文'), el('pre', {}, notice.text))))
    }
    return rows
  })
  // Out of the list, which folds its middle away: this is what the turn is about.
  const list = (some) => el('ol', { class: 'calls' }, some)
  const note = turn.compactions.length > 0 && list(turn.compactions.map((one) => {
    const done = [one.cuts && `裁 ${one.cuts} 个旧结果`, one.folds && `${one.folds} 段折叠生效`].filter(Boolean).join('，')
    return el('li', {}, el('div', { class: 'call' }, el('span', { class: `tag ${one.stands ? 'cut' : ''}` }, one.stands ? '接管' : '摘要'), el('span', {}, one.stands ? `引擎要做整体摘要，插件先接手：${done}，任务继续` : '引擎做了整体摘要'), el('span', { class: 'num soft' }, `${number(one.before)} → ${number(one.after)}`)), el('p', {}, `发生在第 ${one.step + 1} 次请求之前。${one.why}。`))
  }))
  // An accepted fold starts the account over, so show it as it stood when the notice was written.
  const asked = turn.notices[0]?.ledger
  const ledger = asked ?? turn.steps.findLast((step) => step.ledger)?.ledger
  const account = ledger && ledger.finished > 0 ? el('p', { class: 'soft', style: 'font-size:12px;margin-top:8px' }, `折叠账本（${asked ? '发出提示时' : '本轮最后一步'}）：继续带着旧任务已多花 ${number(ledger.paid)}，折叠要付 ${number(ledger.price)}，进度 ${Math.min(100, Math.floor((100 * ledger.paid) / ledger.price))}%；单位是“读一个缓存 token”。`) : null
  if (items.length <= 9) return el('div', {}, list(items), note, account)
  return el('div', {}, list(items.slice(0, 3)), el('details', {}, el('summary', {}, `中间还有 ${items.length - 7} 项，展开`), list(items.slice(3, -4))), list(items.slice(-4)), note, account)
}

function gates(turn) {
  const mark = { pass: '✓', stop: '✕', skipped: '·' }
  return el('ol', { class: 'gates' }, turn.ending.gates.map((gate) => el('li', { class: gate.status }, el('span', { class: 'mark', 'aria-label': { pass: '通过', stop: '没过', skipped: '没走到' }[gate.status] }, mark[gate.status]), el('div', {}, el('b', {}, gate.label), el('p', {}, gate.detail || '没走到这一关')))))
}

function sample(turn) {
  const { ending } = turn
  return [
    ending.cut[0] && el('details', { style: 'margin-top:8px' }, el('summary', {}, '看裁完后的一张卡片'), el('pre', {}, ending.cut[0].card)),
    ending.summaries?.[0] && el('details', { style: 'margin-top:8px' }, el('summary', {}, '看折叠后留下的摘要'), el('pre', {}, ending.summaries[0])),
  ].filter(Boolean)
}

function results(turn) {
  if (turn.results.length === 0) return el('p', { class: 'soft' }, '插件关闭时不做判断。')
  const groups = new Map()
  for (const one of turn.results) groups.set(one.fate, [...(groups.get(one.fate) ?? []), one])
  const order = Object.keys(FATES)
  const kind = { cut: 'cut', card: 'cut', folded: 'fold', preview: 'preview' }
  return el('div', { class: 'scroll' }, el('table', {}, el('tr', {}, el('th', {}, '判定'), el('th', { class: 'num' }, '个数'), el('th', { class: 'num' }, 'token'), el('th', {}, '为什么'), el('th', {}, '是哪些')),
    [...groups].sort(([a], [b]) => order.indexOf(a) - order.indexOf(b)).map(([fate, list]) => {
      const named = list.map((one) => `${one.tool.split('__').at(-1)} ${one.title.split('/').at(-1)}`)
      return el('tr', {}, el('td', {}, el('span', { class: `tag ${kind[fate] ?? ''}` }, FATES[fate])), el('td', { class: 'num' }, String(list.length)), el('td', { class: 'num' }, number(list.reduce((sum, one) => sum + one.tokens, 0))), el('td', {}, list[0].why), el('td', { class: 'soft', title: named.join('\n') }, named.slice(0, 3).join('、') + (named.length > 3 ? ` 等 ${named.length} 个` : '')))
    })))
}

// ── The rules in one place ──────────────────────────────────────────────────

/** Which of the reasons to fold came up in this run, and how near the account got. */
function foldReasons(run) {
  const notices = run.turns.flatMap((turn) => turn.notices)
  const ledgers = run.turns.flatMap((turn) => turn.steps.flatMap((step) => (step.ledger?.price ? [step.ledger.paid / step.ledger.price] : [])))
  if (ledgers.length === 0) return '这次运行没有算折叠账本。'
  const names = { early: '对话已经很长', urgent: '快到折叠的最后期限', done: '账本到期' }
  const seen = [...new Set(notices.map((notice) => names[notice.mode] ?? '账本到期'))]
  return `这次运行里，折叠提示${seen.length ? `的原因是：${seen.join('、')}` : '没有出现'}。“划算才折”的账本最高走到 ${Math.floor(100 * Math.max(...ledgers))}%。`
}

function rulesView(run) {
  const { min, foldsFrom, pressure, spares, gate, stop, engine } = run.gates
  const list = (title, yes, no) => el('div', {}, el('h3', {}, title), el('ul', {}, yes.map((line) => el('li', { 'data-mark': '✓' }, line)), no.map((line) => el('li', { 'data-mark': '✕' }, line))))
  return [
    el('h2', {}, '全部条件一览（数字随上面的窗口设置变化）'),
    el('div', { class: 'rules' },
      list('预览：结果到达时（默认关闭）', ['普通输出超过约 1,300 token（经常被翻回原文时，门槛会自动调高）', '读文件类（Read、WebFetch、cat、sed -n）超过 12,000', '失败输出超过 8,000'], ['编辑结果、待办清单、其他代理的报告、归档读回的内容', '子代理里的一切', '原文没能存好']),
      list('裁剪：回合结束时', [`上下文到 ${number(min)} 才开始${Number.isFinite(stop) ? `，过了你设的 ${number(stop)} 就停手` : '，之后一直有效'}`, '属于更早的任务，单个不小于 1,000 token', spares ? '当前任务一律不动，要腾地方时交给接管' : `超过压力线 ${number(pressure)} 后，当前任务也可裁`, '最近 3 轮一直保留（可改）', `从最旧的裁起，裁到 ${number(min * 0.55 / 0.7)} 左右就停`, '加起来至少能省下上下文的 3%', '两次裁剪之间隔一轮'], ['失败输出、带图片的结果、网页内容（接管时除外）、已有的卡片和预览', '排在上一张卡片之前的结果（接管时除外）', '回合被打断、回复被截断、引擎刚摘要过']),
      list(`接管：引擎要在 ${number(engine)} 做整体摘要时`, [`回合进行到一半也会接手，从最旧的结果裁起，裁到原来的 55% 左右就停`, '裁剪加待生效的折叠，至少能腾出 10%', '模型还没读到的最新结果一定保留'], ['腾不出 10%：放行引擎的摘要', '上次接管后不到 4 次请求又满了：放行', '你自己输入的 /compact、子代理']),
      list('折叠：过程中提示，结束时生效', [`离引擎的整体摘要 ${number(engine)} 很近（关掉接管时：离 ${number(gate)} 很近；约 1.2 万到 2.4 万，看上下文涨得多快）`, `或者：过了 ${number(gate)}（摘要线的八成），每轮提一次，只列已完成的任务`, '或者：反复携带旧任务的花费，已经达到折叠它的价钱（所有模型用同一组比例）', `上下文到 ${number(foldsFrom)} 才开始提示`, '模型写摘要并通过校验，原文先归档'], ['你说的话、没配齐的调用、图片、当前待办', '一轮最多提示 2 次；一轮内被拒 2 次就暂停', `模型不理会：照常裁剪，到 ${number(engine)} 再看能否接管`])),
    el('p', { class: 'soft', style: 'font-size:13px;margin-top:12px' }, foldReasons(run)),
    el('details', { style: 'margin-top:14px' }, el('summary', {}, '模拟里的假设'), el('ul', { class: 'soft', style: 'font-size:13px;margin-top:6px' }, [
      '系统提示和工具说明按 36,000 token 算；工具输出是按指定大小生成的假内容。',
      'Claude 改写历史后，下一次请求只有系统提示能命中缓存，这是在你机器的 49 次真实裁剪上量到的规律；DeepSeek 按“改动之前的部分都能命中”算。',
      '费用按标价估算，不含思考过程；订阅套餐不按这个计费。插件自己不看模型，也不看标价。',
      '这段对话读了很多长文件，所以接管能腾出很多。真实会话里思考、截图和附件更多：重放这台机器的 235 个会话，接管 76 次，整体摘要从 338 次降到 317 次。',
      '模型对折叠提示的反应是写死的：第 8 轮照做，第 10、11 轮不理会。真实模型怎么反应要看实际会话。',
    ].map((line) => el('li', {}, line)))),
  ]
}
