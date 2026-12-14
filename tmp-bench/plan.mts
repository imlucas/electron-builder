// TEMPORARY (tmp/ci-nsis-block-size-measure only): what a differential update from v1 to v2 downloads, per layout
import * as fs from "fs"
import * as path from "path"
import { gunzipSync } from "zlib"
import { decodeBlockMapV3, toBlockMap } from "../packages/builder-util-runtime/dist/indexInternal.js"
import { coalesce, firstRangeSize, planRecordStage, planSuperStage } from "../packages/electron-updater/dist/differentialDownloader/blockMapV3Fetcher.js"
import { coalesceDownloadGaps, computeOperations, downloadGapCoalesceThreshold, OperationKind } from "../packages/electron-updater/dist/differentialDownloader/downloadPlanBuilder.js"

const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined }

function installer(dir: string): { exe: string; map: Buffer } {
  const exe = fs.readdirSync(dir).find(it => it.endsWith(".exe") && !it.startsWith("__"))
  if (exe == null) throw new Error(`no installer in ${dir}: ${fs.readdirSync(dir).join(", ")}`)
  let map = fs.readFileSync(path.join(dir, exe + ".blockmap"))
  if (map[0] === 0x1f && map[1] === 0x8b) map = gunzipSync(map)
  return { exe: path.join(dir, exe), map }
}

const outDir = process.argv[2]
const rows: Array<Record<string, unknown>> = []
for (const layout of fs.readdirSync(outDir).sort()) {
  const v1 = installer(path.join(outDir, layout, "v1"))
  const v2 = installer(path.join(outDir, layout, "v2"))
  const oldMap = decodeBlockMapV3(v1.map)
  const newMap = decodeBlockMapV3(v2.map)
  const first = Math.min(firstRangeSize(oldMap.header), v2.map.length)
  const superStage = planSuperStage(oldMap, newMap.header, newMap.supers, first)
  const recordStage = planRecordStage(oldMap, newMap.header, newMap.supers, newMap.groups, superStage.superMatch, first)
  const sum = (r: Array<{ start: number; end: number }>) => r.reduce((s, it) => s + it.end - it.start, 0)
  const mapBytes = first + sum(coalesce(superStage.fetch)) + sum(coalesce(recordStage.fetch))
  const ops = coalesceDownloadGaps(computeOperations(toBlockMap(oldMap), toBlockMap(newMap), quiet as any), downloadGapCoalesceThreshold(true))
  let data = 0
  let ranges = 0
  for (const op of ops) {
    if (op.kind === OperationKind.DOWNLOAD) {
      ranges++
      data += op.end - op.start
    }
  }
  const row = { layout, installerBytes: fs.statSync(v2.exe).size, dataBytes: data, ranges, mapBytes, wireBytes: data + mapBytes }
  rows.push(row)
  console.log("ROW " + JSON.stringify(row))
}
console.table(rows)
