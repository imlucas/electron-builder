// deterministic synthetic app: ~6 MB of JS in 400 files; release 2 edits ~4 KB in 3 files
import fs from "fs"
import path from "path"
const [,, out, version] = process.argv
let s = 12345
const rnd = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296)
const words = "alpha beta gamma delta render update state props window event handler buffer stream node module export import async await promise result error value index cache".split(" ")
const line = () => `  const ${words[(rnd()*words.length)|0]}_${(rnd()*1e6|0)} = ${words[(rnd()*words.length)|0]}(${(rnd()*1e9|0)}, "${words[(rnd()*words.length)|0]} ${words[(rnd()*words.length)|0]}");\n`
fs.rmSync(out, { recursive: true, force: true })
fs.mkdirSync(path.join(out, "src"), { recursive: true })
for (let i = 0; i < 400; i++) {
  let body = `function f${i}() {\n`
  while (body.length < 15000) body += line()
  if (version !== "1.0.0" && (i === 7 || i === 150 || i === 333)) {
    const mid = body.length >> 1
    let patch = ""
    for (let k = 0; k < 20; k++) patch += `  // changed in ${version}: ${words[k % words.length]} fix ${k * 7919}\n`
    body = body.slice(0, mid) + "\n" + patch + body.slice(mid)
  }
  fs.writeFileSync(path.join(out, "src", `m${i}.js`), body + "}\nmodule.exports = f" + i + "\n")
}
fs.writeFileSync(path.join(out, "index.js"), `const { app, BrowserWindow } = require("electron")\napp.whenReady().then(() => { new BrowserWindow().loadURL("about:blank") })\n`)
fs.writeFileSync(path.join(out, "package.json"), JSON.stringify({ name: "blockbench", productName: "BlockBench", version, description: "bench", author: "bench", main: "index.js",
  build: { appId: "org.example.blockbench", electronVersion: "42.4.0", nativeModules: { npmRebuild: false }, win: { verifyUpdateCodeSignature: false }, publish: { provider: "generic", url: "https://example.invalid/updates" } } }, null, 2))
