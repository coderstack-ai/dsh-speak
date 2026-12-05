const v = process.versions
console.log(JSON.stringify({
  electron: v.electron, chrome: v.chrome, node: v.node, platform: v.platform, asar: v.asar,
}, null, 2))
