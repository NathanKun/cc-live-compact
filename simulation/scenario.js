// The conversation the simulation plays: what the person asks, which tools the
// model calls, and how large each result is. Nothing here knows the plugin.

/** Text of a given size, shaped like what the tool would print. */
export function textOf(kind, tokens, seed = 0) {
  const lines = []
  let size = 0
  const add = (line) => {
    lines.push(line)
    size += line.length + 1
  }
  const until = tokens * 4
  for (let n = 1; size < until; n += 1) {
    const k = (n * 7 + seed * 13) % 97
    if (kind === 'test') {
      if (n === 1) add('> app@2.4.0 test\n> vitest run')
      add(k === 41 ? `  FAIL  auth/refresh.test.ts > rotates token #${n}: expected 401, got 200` : `  ok ${n} suite ${k} case finished in ${k * 3} ms`)
    } else if (kind === 'tsc') add(`src/auth/token.ts(${n * 3},${k}): error TS2345: Argument of type 'string' is not assignable to parameter of type 'Token'.`)
    else if (kind === 'log') add(`2026-12-24T10:${String(n % 60).padStart(2, '0')}:${String(k % 60).padStart(2, '0')}Z info  request ${n} GET /api/session/${k} 200 ${k}ms`)
    else if (kind === 'grep') add(`src/auth/file${k}.ts:${n}:  const refresh = await store.rotate(token${n})`)
    else if (kind === 'web') add(`Section ${n}. Refresh token rotation issues a new token on every use and revokes the previous one (note ${k}).`)
    else add(`${n}\t  const value${n} = resolve(options.item${k}, { retry: ${k % 5}, key: 'k${n}' })`)
  }
  if (kind === 'json') {
    const items = Array.from({ length: Math.max(1, Math.round(tokens / 19)) }, (_, id) => ({ id, key: `feature.${id}`, enabled: id % 3 === 0, region: 'eu-west-3' }))
    return JSON.stringify(items)
  }
  return lines.join('\n').slice(0, until)
}

const read = (file, tokens, more = {}) => ({ tool: 'Read', input: { file_path: file }, kind: 'code', tokens, ...more })
const bash = (command, kind, tokens, more = {}) => ({ tool: 'Bash', input: { command }, kind, tokens, ...more })
const edit = (file) => ({ tool: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b' }, kind: 'code', tokens: 190 })

/** Many large reads in a row: the kind of task that fills a context on its own. */
const sweep = (folder, count) =>
  Array.from({ length: count }, (_, index) => ({ calls: [read(`${folder}/page-${String(index + 1).padStart(2, '0')}.tsx`, 10_400 + ((index * 370) % 1_300))] }))

/** @param {{ sweeps: number[] }} host how many large reads it takes to fill this window, task by task */
export function scenarioFor({ sweeps: [first, second, third] }) {
  return [
    {
      ask: '先看看登录模块是怎么写的',
      steps: [
        { calls: [{ tool: 'Glob', input: { pattern: 'src/auth/**' }, kind: 'grep', tokens: 260 }, { tool: 'Grep', input: { pattern: 'refresh' }, kind: 'grep', tokens: 820 }] },
        { calls: [read('src/auth/session.ts', 3_400), read('src/auth/token.ts', 2_600)] },
        { calls: [read('src/middleware.ts', 1_900)] },
      ],
    },
    {
      ask: '跑一遍测试，看看现在是什么状态',
      steps: [
        { calls: [bash('npm test', 'test', 6_400, { name: 'suite' })] },
        { calls: [bash('cat test/auth.test.ts', 'code', 4_200)] },
        { calls: [bash('npx tsc --noEmit', 'tsc', 2_900, { isError: true })] },
      ],
    },
    {
      ask: '把刷新令牌改成每次轮换',
      steps: [
        { calls: [read('src/auth/store.ts', 5_200), bash('npm ls --all', 'grep', 1_250)] },
        { recall: 'suite', query: 'FAIL' },
        { calls: [edit('src/auth/store.ts'), edit('src/auth/token.ts')] },
        { calls: [bash('npm test -- auth', 'test', 1_150)] },
      ],
    },
    {
      ask: '线上配置好像和本地不一样，查一下',
      steps: [
        { calls: [bash('curl -s https://config.internal/flags', 'json', 5_800), { tool: 'mcp__sentry__search_issues', input: { query: 'refresh 401' }, kind: 'log', tokens: 3_100 }] },
        { calls: [{ tool: 'WebFetch', input: { url: 'https://example.com/rotation' }, kind: 'web', tokens: 8_600 }] },
        { calls: [read('config/prod.yaml', 2_200)] },
      ],
    },
    {
      ask: '对照一下这个报错页面和服务日志',
      steps: [
        { calls: [{ tool: 'mcp__browser__snapshot', input: { url: '/login' }, kind: 'log', tokens: 1_200, image: true }] },
        { calls: [bash('tail -400 server.log', 'log', 7_200)] },
      ],
      end: 'aborted',
    },
    { ask: '接着说，把根因写下来', steps: [{ calls: [read('src/config/load.ts', 3_700)] }], end: 'max_tokens' },
    { ask: '继续', steps: [{ calls: [edit('docs/root-cause.md')] }] },
    { ask: '把所有前台页面迁移到新接口', steps: sweep('src/pages', first) },
    { ask: '跑全量测试', steps: [{ calls: [bash('npm test', 'test', 14_000)] }, { calls: [edit('src/pages/page-03.tsx')] }] },
    { ask: '后台管理端也一起迁移', steps: sweep('src/admin', second), ignoresNotices: true },
    { ask: '把剩下的几个页面做完', steps: [...sweep('src/legacy', third), { calls: [edit('src/legacy/index.ts')] }], ignoresNotices: true },
    { ask: '更新一下文档，收个尾', steps: [{ calls: [read('docs/README.md', 700), edit('docs/README.md')] }] },
  ]
}
