// Stands in for the plugin host's own test harness, which hands every test a
// fresh engine (`$`) and the registrar (`on`) its module registers against.
//
// Two registries, as the host has: the hooks the module under test registers
// (`turn.complete`, `session.compact`) and the calls the engine beneath it
// answers (`session.messages`, `fs.read`, `command.run`, …). A call on `$` is
// offered to the hooks whose matcher fits, in the order they were registered,
// then to the engine.
import { pathToFileURL } from 'node:url'
import path from 'node:path'

function eventArg(event, args) {
  if (event === 'env.get' || event === 'env.has') return { name: args[0] }
  if (event === 'fs.read' || event === 'fs.write' || event === 'fs.exists') {
    return { path: args[0], text: args[1] }
  }
  if (event === 'session.messages' || event === 'session.usage') return args[0] ?? {}
  return args[0]
}

function unwrap(result) {
  if (result && typeof result === 'object' && !Array.isArray(result) && 'value' in result) {
    const keys = Object.keys(result)
    if (keys.length === 1) return result.value
  }
  return result
}

/** Whether every key a hook narrows on holds the value the event carries. */
function fits(matcher, e) {
  return Object.entries(matcher ?? {}).every(([key, value]) => e?.[key] === value)
}

/** The hooks of an event that streams are generators, and so is what they call. */
const STREAMING = new Set(['turn.step'])

/** What the plugin's manifest gives a field nobody set. */
async function defaultsOf(root) {
  const { readFile } = await import('node:fs/promises')
  const manifest = JSON.parse(await readFile(path.join(root, '.claude-plugin/plugin.json'), 'utf8'))
  const fields = Object.entries(manifest.userConfig ?? {})
  return Object.fromEntries(fields.filter(([, field]) => 'default' in field).map(([key, field]) => [key, field.default]))
}

export async function fixture({ options = {} } = {}) {
  const hooks = new Map()
  const engine = new Map()

  const $ = new Proxy(
    {},
    {
      get(_, first) {
        if (typeof first !== 'string') return undefined
        const direct = (event) => {
          const registered = hooks.get(event) ?? []
          const below = engine.get(event)
          if (registered.length === 0 && !below) return undefined

          if (STREAMING.has(event)) {
            const run = (index, e) => {
              const hook = registered.slice(index).find(({ matcher }) => fits(matcher, e))
              if (!hook) return below($, e)
              return hook.handler($, e, (passed) => run(registered.indexOf(hook) + 1, passed))
            }
            return (...args) => run(0, eventArg(event, args))
          }

          // `next` hands the event on to whoever sits beneath: the module's
          // later hooks, then the engine's own handler, when the test has one.
          const run = async (index, e) => {
            const hook = registered.slice(index).find(({ matcher }) => fits(matcher, e))
            if (hook) return unwrap(await hook.handler($, e, (passed) => run(registered.indexOf(hook) + 1, passed)))
            if (!below) return e
            return unwrap(await below($, e, async (x) => x))
          }
          return (...args) => run(0, eventArg(event, args))
        }
        const found = direct(first)
        if (found) return found
        return new Proxy(
          {},
          {
            get(__, leaf) {
              if (typeof leaf !== 'string') return undefined
              return direct(`${first}.${leaf}`)
            },
          },
        )
      },
    },
  )

  const hookOn = (event, matcherOrHandler, maybeHandler) => {
    const bare = typeof matcherOrHandler === 'function'
    const hook = { matcher: bare ? undefined : matcherOrHandler, handler: bare ? matcherOrHandler : maybeHandler }
    hooks.set(event, [...(hooks.get(event) ?? []), hook])
  }
  const engineOn = (event, optionsOrHandler, maybeHandler) => {
    engine.set(event, typeof optionsOrHandler === 'function' ? optionsOrHandler : maybeHandler)
  }

  const modulePath = pathToFileURL(path.resolve(process.cwd(), 'register.ts')).href
  const mod = await import(modulePath)
  // The host fills in the manifest's defaults before the module sees them.
  mod.register(hookOn, { ...(await defaultsOf(path.resolve(process.cwd(), '..'))), ...options })

  return { $, on: engineOn, hooks, engine }
}
