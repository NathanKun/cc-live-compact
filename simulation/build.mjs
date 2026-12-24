// Packs the simulation and the plugin's own hooks into one page that opens from disk.
//   node simulation/build.mjs
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.dirname(here)
const modules = new Map()

function add(file) {
  const name = path.relative(root, file).replaceAll('\\', '/')
  if (modules.has(name)) return name
  const raw = readFileSync(file, 'utf8')
  const source = file.endsWith('.ts') ? stripTypeScriptTypes(raw) : raw
  const imports = {}
  for (const [, specifier] of source.matchAll(/^(?:import|export|\})[^'\n]*from '(\.{1,2}\/[^']+)'/gm)) {
    const target = path.resolve(path.dirname(file), specifier)
    imports[specifier] = add(existsSync(target) ? target : `${target}.ts`)
  }
  // Set after its imports: the page builds the modules in this order.
  modules.set(name, { name, source, imports })
  return name
}

const entry = add(path.join(here, 'view.js'))
const manifest = JSON.parse(readFileSync(path.join(root, '.claude-plugin/plugin.json'), 'utf8'))
const data = JSON.stringify({ entry, manifest, modules: [...modules.values()] }).replaceAll('<', '\\u003c')
const page = readFileSync(path.join(here, 'page.html'), 'utf8').replace('/*SOURCES*/', () => data)
writeFileSync(path.join(here, 'index.html'), page)
console.log(`simulation/index.html: ${modules.size} modules, ${Math.round(page.length / 1024)} KB`)
