const fs = require('node:fs')
const path = require('node:path')
const base = path.dirname(process.env.DSH_INSTALL_DIR)
const dir = path.join(base, process.argv[2])
function walk(d, depth) {
  let entries
  try { entries = fs.readdirSync(d, { withFileTypes: true }) } catch (e) { console.log('ERR', e.message); return }
  for (const e of entries) {
    const p = path.join(d, e.name)
    if (e.isDirectory()) { console.log('  '.repeat(depth) + e.name + '/'); if (depth < 3) walk(p, depth + 1) }
    else console.log('  '.repeat(depth) + e.name + ' ' + fs.statSync(p).size)
  }
}
walk(dir, 0)
