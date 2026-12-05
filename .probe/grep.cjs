const fs = require('node:fs')
const path = require('node:path')
const base = path.dirname(process.env.DSH_INSTALL_DIR)
const pkg = process.argv[2]
const terms = process.argv.slice(3)
const results = []
function walk(dir, depth) {
  if (depth > 5) return
  let entries
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      walk(p, depth + 1)
      continue
    }
    if (!/\.(js|mjs|cjs|ts|tsx|json|md|css)$/.test(e.name)) continue
    let size = 0
    try { size = fs.statSync(p).size } catch { continue }
    if (size > 4 * 1024 * 1024) continue
    let text
    try { text = fs.readFileSync(p, 'utf8') } catch { continue }
    for (const term of terms) {
      let from = 0
      let hits = 0
      while (hits < 3) {
        const idx = text.indexOf(term, from)
        if (idx < 0) break
        const line = text.slice(0, idx).split('\n').length
        results.push(`${term}\t${p.slice(base.length + 1)}\tline ${line}`)
        from = idx + term.length
        hits++
      }
    }
  }
}
walk(path.join(base, pkg), 0)
console.log(results.join('\n') || '(none)')
