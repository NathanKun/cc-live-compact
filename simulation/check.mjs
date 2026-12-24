// Plays the scenario under every combination of settings the page offers. The
// explanations check themselves against the plugin as they go, and every
// combination is played for two models, which must come out the same.
//   node --import ./test-harness/loader.mjs simulation/check.mjs [part parts]
import { readFileSync } from 'node:fs'
import { simulate } from './stage.js'

const manifest = JSON.parse(readFileSync(new URL('../.claude-plugin/plugin.json', import.meta.url), 'utf8'))
const defaults = Object.fromEntries(Object.entries(manifest.userConfig).filter(([, field]) => 'default' in field).map(([key, field]) => [key, field.default]))
const axes = {
  host: ['1m', '200k'], answersNotices: [true, false],
  cutTiming: ['eager', 'economic'], ingressOffload: [true, false], stageFold: [true, false], localCut: [true, false], takeover: [true, false],
  cutFailed: [false, true], keepRounds: [3, 0, 6], minTokens: [undefined, 20_000],
}
let combos = [{}]
for (const [key, values] of Object.entries(axes)) combos = combos.flatMap((combo) => values.map((value) => ({ ...combo, [key]: value })))
// How failures are cut does not touch the takeover: half of that square is enough.
combos = combos.filter((combo) => combo.takeover || !combo.cutFailed)
const [part = 0, parts = 1] = process.argv[2] === 'show' ? [] : process.argv.slice(2).map(Number)
const asked = JSON.parse(process.argv[3] ?? '{}')
const only = process.argv[2] === 'show' ? [{ ...combos[0], ...asked }] : combos.filter((_, index) => index % parts === part)
const [BASE, ...OTHERS] = ['claude-opus-5-6', 'claude-haiku-5-5', 'deepseek-v4.1-flash']
/** All the plugin decided in a run; what the requests cost is the model's. */
const decisions = (run) => JSON.stringify(run.turns)
let failed = 0
let played = 0
for (const { host, model = BASE, answersNotices, ...options } of only) {
  try {
    const run = await simulate(options, { host, model, answersNotices, defaults })
    const other = OTHERS[played++ % OTHERS.length]
    if (model === BASE && decisions(run) !== decisions(await simulate(options, { host, model: other, answersNotices, defaults }))) {
      throw new Error(`${other} was not treated as ${BASE} is`)
    }
    if (process.argv[2] === 'show') {
      for (const turn of run.turns) {
        const { ending } = turn
        console.log(`${turn.index + 1}. ${turn.ask} | ${turn.steps.length} req | ${turn.tokens.end} → ${turn.tokens.next}${turn.compactions.map((one) => ` | ${one.stands ? 'TAKEOVER' : 'SUMMARY'} ${one.before}→${one.after} ${one.why}`).join('')} | notices ${turn.notices.map((n) => `${n.mode}:${n.answered}`)}\n   ${ending.asked ? `ASKED cut ${ending.cut.length} folds ${ending.folds} saved ${ending.saved} ${ending.skipped ?? ''}` : `NO: ${ending.why} — ${ending.detail}`}`)
        const count = {}
        for (const result of turn.results) count[result.fate] = (count[result.fate] ?? 0) + 1
        console.log('  ', JSON.stringify(count), turn.steps.flatMap((s) => s.calls).filter((c) => c.tokens > 1000).slice(0, 5).map((c) => `${c.tool}:${c.kind}`).join(' '))
      }
      console.log('cost', run.cost.toFixed(2), 'requests', run.requests.length, JSON.stringify(run.totals))
    }
  } catch (error) {
    failed += 1
    if (failed <= 4) console.log(JSON.stringify({ host, model, answersNotices, ...options }), '\n  ', String(error.stack).split('\n').slice(0, 4).join('\n   '))
  }
}
console.log(`${only.length} combinations, ${failed} failed`)
process.exitCode = failed ? 1 : 0
