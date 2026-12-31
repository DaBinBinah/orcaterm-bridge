#!/usr/bin/env node
// 官方模型/倍率/上下文漂移检测。
//
//   node scripts/sync-models.mjs            # 对比官方 rainbow 与本地 SPECS
//   node scripts/sync-models.mjs --write    # 官方表变化时更新 scripts/model-rates.json
//
// 只比较插件对外暴露的 wire id；官方的旧别名（weight=0 / 下架）不强制进插件。
import { readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { modelSpecs, VISION_MODEL_IDS } from "../src/context.mjs"
import { httpFetch } from "../src/net.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const BASELINE = join(HERE, "model-rates.json")
const WRITE = process.argv.includes("--write")
const URL = process.env.ORCATERM_RAINBOW_URL || "https://dnspod.cloud.tencent.com/ajax/rainbow?action=getRainbowConfig"
const GROUP = "orcaterm.内置模型"
const LIMITS_URL = "https://cloud.tencent.com/document/product/1823/130051"

/** 官方写法 "960k" / "1M" → 数字；认不出返回 0 */
function toTokens(text) {
  const m = /^([\d.]+)\s*([kKmM])$/.exec(text)
  return m ? Number(m[1]) * (/k/i.test(m[2]) ? 1_000 : 1_000_000) : 0
}

/** 腾讯云官方模型列表：调用名 → { context, maxInput }。表格列：名称 | 调用名 | 能力 | 上下文 | 最大输入 | 最大输出 */
async function fetchLimits() {
  // 文档站不管要没要都回 gzip，httpFetch 不解压，这里用原生 fetch
  const res = await fetch(LIMITS_URL, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(30_000) })
  const html = await res.text()
  const limits = new Map()
  for (const [row] of html.matchAll(/<tr[\s\S]*?<\/tr>/g)) {
    const cells = [...row.matchAll(/<td[\s\S]*?<\/td>/g)].map(([td]) =>
      td.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim(),
    )
    const context = toTokens(cells[3] ?? "")
    if (context) for (const id of cells[1].split(" ")) limits.set(id, { context, maxInput: toTokens(cells[4]) })
  }
  if (!limits.size) throw new Error("没有从官方模型列表里读到上下文，页面格式可能变了")
  return limits
}

async function fetchRows() {
  const res = await httpFetch(URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ app: "ai", groups: [GROUP], options: { enableEnv: 1 } }),
    timeoutMs: 15_000,
    retry: false,
  })
  const json = JSON.parse(await res.text())
  const group = json?.data?.find((entry) => entry.group === GROUP)
  if (!group || !Array.isArray(group.rows)) throw new Error("rainbow 返回里没有内置模型表")
  return { version: group.versionName || "", rows: group.rows }
}

const current = readFileSync(BASELINE, "utf8")
const base = JSON.parse(current)
const [{ version, rows }, limits] = await Promise.all([fetchRows(), fetchLimits()])
const official = new Map()
for (const row of rows) {
  if (!row.model) continue
  official.set(row.model, {
    rate: row.priceRate === "" ? null : Number(row.priceRate),
    vision: String(row.supportImg) === "1",
    weight: Number(row.weight) || 0,
  })
}

const changes = []
const known = new Set(modelSpecs().map((spec) => spec.id))
for (const [model, row] of official) {
  if (row.weight > 0 && !known.has(model)) changes.push(`${model}: 官方新增主力模型（插件未暴露）`)
}
for (const spec of modelSpecs()) {
  const row = official.get(spec.id)
  const saved = base.models?.[spec.id]
  const limit = limits.get(spec.id.split("/").at(-1))
  if (!limit) changes.push(`${spec.id}: 官方模型列表里没有它的上下文`)
  else if (limit.context !== spec.context || limit.maxInput !== spec.maxInput) {
    changes.push(`${spec.id}: 上下文/最大输入 ${spec.context}/${spec.maxInput} → 官方 ${limit.context}/${limit.maxInput}`)
  }
  if (!row) {
    if (!spec.deprecated) changes.push(`${spec.id}: 官方当前表已没有该模型`)
    continue
  }
  if (saved && saved.rate !== row.rate) changes.push(`${spec.id}: 倍率 ${saved.rate} → ${row.rate}`)
  if (saved && saved.vision !== row.vision) changes.push(`${spec.id}: 图片 ${saved.vision} → ${row.vision}`)
  if (spec.rate !== row.rate) changes.push(`${spec.id}: 源码倍率 ${spec.rate} → 官方 ${row.rate}`)
  if (VISION_MODEL_IDS.has(spec.id) !== row.vision) {
    changes.push(`${spec.id}: 源码图片能力 ${VISION_MODEL_IDS.has(spec.id)} → 官方 ${row.vision}`)
  }
}

if (WRITE) {
  const models = {}
  for (const spec of modelSpecs()) {
    const row = official.get(spec.id)
    models[spec.id] = row
      ? { rate: row.rate, vision: row.vision, deprecated: Boolean(spec.deprecated) }
      : { rate: null, vision: false, deprecated: true }
  }
  writeFileSync(BASELINE, JSON.stringify({ ...base, version, models }, null, 2) + "\n")
  console.log(`已更新 ${BASELINE}（${version}）`)
  process.exit(0)
}

if (changes.length) {
  console.log(`发现 ${changes.length} 处模型/倍率/上下文漂移（官方 ${version || "unknown"}）：`)
  for (const line of changes) console.log(`  - ${line}`)
  process.exit(1)
}
console.log(`模型/倍率/上下文无漂移（官方 ${version || "unknown"}）`)
