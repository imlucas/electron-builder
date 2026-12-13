import { build } from "app-builder-lib"
import { decodeBlockMapV3, toBlockMap } from "builder-util-runtime/internal"
import { Arch, Platform } from "electron-builder"
import { coalesceDownloadGaps, computeOperations, downloadGapCoalesceThreshold, OperationKind } from "electron-updater/src/differentialDownloader/downloadPlanBuilder"
import * as fs from "fs/promises"
import * as path from "path"
import { ELECTRON_VERSION } from "./helpers/testConfig"

function pseudoRandom(size: number, seed: number): Buffer {
  const buf = Buffer.allocUnsafe(size)
  let x = seed >>> 0
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0
    buf[i] = x >>> 24
  }
  return buf
}
const words = pseudoRandom(4000, 3)
  .toString("base64")
  .match(/.{1,7}/g) as Array<string>
function source(lines: number, seed: number): string {
  const r = pseudoRandom(lines * 4, seed)
  return Array.from(
    { length: lines },
    (_, i) => `export function ${words[r[i * 4] % words.length]}_${i}(a, b) { return a.${words[r[i * 4 + 1]]}(b, "${words[r[i * 4 + 2]]}${words[r[i * 4 + 3]]}") }`
  ).join("\n")
}

async function release(root: string, name: string, version: string, mac: any, line: string, extra: any = {}) {
  const projectDir = path.join(root, name)
  await fs.mkdir(path.join(projectDir, "lib"), { recursive: true })
  await fs.writeFile(path.join(projectDir, "package.json"), JSON.stringify({ name: "measure", version, main: "index.js", description: "d", author: "a <a@example.com>" }))
  for (let i = 0; i < 1500; i++) {
    await fs.writeFile(path.join(projectDir, "lib", `m${i}.js`), source(250, i + 10))
  }
  await fs.writeFile(path.join(projectDir, "index.js"), `${source(100, 1)}\n${line}\n${source(100, 2)}`)
  await build({
    projectDir,
    targets: Platform.MAC.createTarget("zip", Arch.arm64),
    publish: "never",
    config: {
      electronVersion: ELECTRON_VERSION,
      compression: "normal",
      mac: { sign: { identity: process.platform === "darwin" ? "-" : null }, notarize: false, ...mac },
      directories: { output: path.join(projectDir, "dist") },
      publish: null,
      ...extra,
    } as any,
  })
  const dist = path.join(projectDir, "dist")
  const zip = (await fs.readdir(dist)).find(it => it.endsWith(".zip")) as string
  const { readZipEntries } = await import("./helpers/archiveHelper")
  const entries = await readZipEntries(path.join(dist, zip))
  return {
    entries,
    size: (await fs.stat(path.join(dist, zip))).size,
    map: toBlockMap(decodeBlockMapV3(await fs.readFile(path.join(dist, zip + ".blockmap")))),
    asar: (await fs.stat(path.join(dist, "mac-arm64", "measure.app", "Contents", "Resources", "app.asar"))).size,
  }
}

test("measure", { timeout: 30 * 60 * 1000 }, async ({ tmpDir }) => {
  const root = await tmpDir.getTempDir({ prefix: "measure" })
  const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }
  for (const [label, mac, extra] of [
    ["compressed", {}, {}],
    ["store-asar", { differentialPackage: "store-asar" }, {}],
    ["store-asar+align512", { differentialPackage: "store-asar" }, { asar: { contentAlignment: 512 } }],
  ] as Array<[string, any, any]>) {
    const v1 = await release(root, `${label}-1`, "1.0.0", mac, "console.log('one')", extra)
    // some seconds later, as any other release
    await new Promise(resolve => setTimeout(resolve, 2500))
    const v2 = await release(root, `${label}-2`, "1.0.1", mac, "console.log('three!')", extra)
    const ops = coalesceDownloadGaps(computeOperations(v1.map, v2.map, quiet), downloadGapCoalesceThreshold(true)).filter(it => it.kind === OperationKind.DOWNLOAD)
    const bytes = ops.reduce((sum, it) => sum + it.end - it.start, 0)
    const owner = (pos: number) => { let best = "?"; for (const e of v2.entries) { if (e.dataOffset - 30 - Buffer.byteLength(e.name) <= pos) best = e.name; else break } return best }
    const sorted = [...v2.entries].sort((a, b) => a.dataOffset - b.dataOffset); v2.entries.splice(0, v2.entries.length, ...sorted)
    console.log("OPS\n" + ops.map(it => `${it.start}+${it.end - it.start} ${owner(it.start)} .. ${owner(it.end - 1)}`).join("\n"))
    console.log(`MEASURE ${label}: zip ${v2.size} asar ${v2.asar} download ${bytes} in ${ops.length} ranges (${((100 * bytes) / v2.size).toFixed(2)} %)`)
  }
})
