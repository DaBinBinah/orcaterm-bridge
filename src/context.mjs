// src/context.mjs —— 静态事实层：常量 + 模型表 + 两种 models 形状
//
// 这里**不放任何网络代码**：只放「上游是什么」与「我们怎么称呼它」。
// 任何数值都来自实测或 SPEC，改之前先看 SPEC §1–§3；猜出来的值会静默走偏。
//
// ⚠ 一个文件里有两套 models 形状，它们**不能混**（HOOKS「十一之三」）：
//    · staticModels()    → config 钩子用，OpenCode `#quick` 形状：
//                          `modalities.input` 是**数组**，工具能力叫 `tool_call`（下划线）
//    · providerModels()  → provider.models 用，OpenCode `Model` 形状：
//                          `capabilities.input` 是**对象**，工具能力叫 `toolcall`（没下划线）
//    两个位置写混不会报错，只会让「能不能调工具 / 能不能收图」静默为假。

import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"

export const PROVIDER = "orcaterm-bridge"

// 展示名 = magpie 卡片标题（也写进了 package.json 的 magpie.name，check.mjs 会比对）
export const PROVIDER_NAME = "OrcaTerm Bridge 腾讯云"

// magpie 内置 OpenAI SDK 的 id。留空 = 用 magpie 自带的兼容层，
// 不声明 `@ai-sdk/openai`：我们不上报 tokens，也不需要它帮忙拼 URL。
export const SDK = undefined

export const BASE_V1 = "https://lightai.cloud.tencent.com/assistant"

// ⚠ 参数一个都不能少：`csrfCode` 即使是空值也要带，`sseresume=true` 影响服务端会话恢复。
// 只写 name+mode 是残缺的形状（INTEGRATION §1.1，来自 ref-dsh-proxy 的实测）。
export const CHAT_URL =
  "https://lightai.cloud.tencent.com/assistant/chat?name=orcaterm&mode=0&csrfCode=&sseresume=true"

// 控制台侧的产品 API（额度 / OAuth 换票）。⚠ 它不接受任何多余 data 字段。
export const CAPI_URL = "https://api.orcaterm.cloud.tencent.com/cgi/api"

export const OAUTH_BASE = "https://orcaterm.com"
// OAuth 的 origin 与换票接口分开导出：`refresh` 要用它（2 小时到期，续期就是再调一次这个接口）
export const OAUTH_ORIGIN = "https://orcaterm.com"
export const OAUTH_ISSUE_URL = "https://orcaterm.com/cgi/api?action=OAuthIssueAccessToken"

// 插件图标：只在 package.json 的 magpie.icon 存一份，「已安装列表」和 provider 卡片共用。
const PKG = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
export const ICON = PKG.magpie.icon

// 官方模型表标的默认模型，也是最便宜的收费档；空 model 必须落到它，
// 绝不能把空字符串发给上游（会回 `LLM() is not loaded`）。
export const DEFAULT_MODEL = "Hunyuan3/hy4-flash"

/** 能看图的模型，以官方模型表的 supportImg 为准（scripts/sync-models.mjs 会核对）。 */
export const VISION_MODEL_IDS = Object.freeze(
  new Set([
    "TokenPlan/deepseek-v4.1-flash",
    "TokenPlan/glm-5.4",
    "TokenPlan/glm-5.3-flash",
    "TokenPlan/kimi-k3.1-pro",
    "TokenPlan/kimi-k3",
    "TokenPlan/minimax-m4",
    "Hunyuan3/hy4-flash",
  ]),
)

// 上游硬上限：超过就夹紧，不发上游（SPEC §3）
export const MAX_TOKENS_CAP = 8096

/**
 * 声明的上下文窗口（token）。默认用官方公布的数字，来源见下面的 SPECS。
 *
 * magpie 会按这个值判断一段对话还能不能发给该模型，所以不能随手写小。
 * 想让客户端更早压缩对话（省积分），可以自己设小一点：
 *   ORCATERM_CONTEXT_TOKENS=200000  → 所有模型统一声成 20 万 token
 */
export const CONTEXT_OVERRIDE = (() => {
  const n = Number(String(process.env.ORCATERM_CONTEXT_TOKENS ?? "").trim())
  return Number.isFinite(n) && n >= 8_000 ? Math.floor(n) : 0
})()

/** 声明给宿主看的上下文（token）：有覆盖用覆盖，否则用官方值（纯函数，便于测试） */
export function declaredContext(spec, override = CONTEXT_OVERRIDE) {
  return override || spec?.context || 0
}

/** 按字符数提前裁剪历史：ORCATERM_TRIM_CHARS=200000。不设就按模型的官方最大输入来裁 */
export const TRIM_OVERRIDE = (() => {
  const n = Number(String(process.env.ORCATERM_TRIM_CHARS ?? "").trim())
  return Number.isFinite(n) && n >= 20_000 ? Math.floor(n) : 0
})()

/** 该模型的官方最大输入（token）；不认识的模型返回 0 = 不裁，交给上游判断 */
export function maxInputTokens(model) {
  const id = canonicalModelId(model)
  return SPECS.find((spec) => spec.id === id)?.maxInput ?? 0
}

// 限流：10 次/分钟/账号 → 同账号相邻两次请求最小间隔 6000ms
export const MIN_REQUEST_INTERVAL_MS = 6000

/**
 * 请求是否显式开启思考。只有开了才允许把 reasoning_content 回传给客户端；
 * 普通请求即使上游返回了思考，也必须丢弃。
 */
export function requestWantsThinking(body) {
  if (!body || typeof body !== "object") return false
  const effort = String(body.reasoning_effort ?? "").trim().toLowerCase()
  if (effort && !["none", "off", "false", "disabled", "minimal"].includes(effort)) return true
  if (body.thinking === true || body.enable_thinking === true || body.enableThinking === true) return true
  if (body.reasoning && typeof body.reasoning === "object" && body.reasoning.enabled === true) return true
  return false
}

/**
 * 模型表：**只有这 11 个能对外暴露**。
 *
 * 为什么 id 一定带命名空间：桌面客户端自己的表里 `newModelId`（发给上游）和
 * `modelName`（界面显示）是两个字段，wire id 形如 `TokenPlan/glm-5.3`、`Hunyuan3/hy3`。
 * 裸 id 发给上游会被判 `LLM(glm-5.3) is not loaded`。
 *
 * 为什么旧 id（`qwen3` / `deepseek-reasoner` / `kimi-latest` / `hunyuan-turbos`）不进表：
 * 它们在端点上有应答，但在 OrcaTerm 自己的选择器里选不到 —— 调用它们等于绕过产品界面，
 * 有判定异常风险。故意不做成别名，让它们原样透传、由上游明确拒绝。
 */
const rateLabel = (rate) => (rate === 0 ? "免费" : Number.isFinite(rate) ? `x${rate}` : "倍率未公开")
const withRate = (name, rate, note = "") => `${name} · ${rateLabel(rate)}${note ? ` · ${note}` : ""}`

// 2026-12-30 起官方把第三方模型的编号从 TokenHub/… 换成 TokenPlan/…，旧编号权重归零；
// 旧编号按最后一段名字归一到新编号，所以老配置不用改。thinkingOff = 官方是否提供「关闭思考」。
//
// context / maxInput 抄自腾讯云官方模型列表（2026-12-29 版），npm run sync-models 会核对：
//   https://cloud.tencent.com/document/product/1823/130051
// OrcaTerm 自己的模型表只给 DeepSeek 两个和 Kimi-K3 写了 1M，与这份列表一致。
const SPECS = Object.freeze([
  { id: "TokenPlan/deepseek-v4-pro", name: "Deepseek-V4-Pro", displayName: withRate("Deepseek-V4-Pro", 2.4), rate: 2.4, thinking: true, thinkingOff: true, context: 1_000_000, maxInput: 1_000_000, aliases: ["deepseek-v4-pro", "deepseek"] },
  { id: "TokenPlan/deepseek-v4.1-flash", name: "DeepSeek-V4.1-Flash", displayName: withRate("DeepSeek-V4.1-Flash", 0.2), rate: 0.2, thinking: true, thinkingOff: true, context: 1_000_000, maxInput: 1_000_000, aliases: ["deepseek-v4.1-flash", "deepseek-v4.1-flash-1017", "deepseek-flash"] },
  { id: "TokenPlan/glm-5.4", name: "GLM-5.4", displayName: withRate("GLM-5.4", 1.6), rate: 1.6, thinking: true, thinkingOff: false, context: 1_000_000, maxInput: 1_000_000, aliases: ["glm-5.4"] },
  { id: "TokenPlan/glm-5.3", name: "GLM-5.3", displayName: withRate("GLM-5.3", 1.6), rate: 1.6, thinking: true, thinkingOff: false, context: 1_000_000, maxInput: 1_000_000, aliases: ["glm-5.3", "glm"] },
  { id: "TokenPlan/glm-5.3-flash", name: "GLM-5.3-Flash", displayName: withRate("GLM-5.3-Flash", 0.16), rate: 0.16, thinking: true, thinkingOff: false, context: 1_000_000, maxInput: 1_000_000, aliases: ["glm-5.3-flash"] },
  { id: "TokenPlan/kimi-k3.1-pro", name: "Kimi-K3.1-Pro", displayName: withRate("Kimi-K3.1-Pro", 2.6), rate: 2.6, thinking: true, thinkingOff: false, context: 1_000_000, maxInput: 1_000_000, aliases: ["kimi-k3.1-pro", "kimi-k3.1"] },
  { id: "TokenPlan/kimi-k3", name: "Kimi-K3", displayName: withRate("Kimi-K3", 4), rate: 4, thinking: true, thinkingOff: false, context: 1_000_000, maxInput: 1_000_000, aliases: ["kimi-k3", "kimi", "moonshot"] },
  { id: "TokenPlan/minimax-m4", name: "Minimax-M4", displayName: withRate("Minimax-M4", 1), rate: 1, thinking: true, thinkingOff: false, context: 1_000_000, maxInput: 1_000_000, aliases: ["minimax-m4", "minimax"] },
  { id: "Hunyuan3/hy4", name: "Hy4", displayName: withRate("Hy4", 0.6), rate: 0.6, thinking: true, thinkingOff: true, context: 1_000_000, maxInput: 960_000, aliases: ["hy4"] },
  { id: "Hunyuan3/hy4-flash", name: "Hy4.1-flash", displayName: withRate("Hy4.1-flash", 0.1), rate: 0.1, thinking: true, thinkingOff: true, context: 1_000_000, maxInput: 960_000, aliases: ["hy4.1-flash", "hy4-flash"] },
  { id: "Hunyuan3/hy3", name: "Hy3", displayName: withRate("Hy3", 0, "即将下线"), rate: 0, thinking: true, thinkingOff: true, context: 256_000, maxInput: 192_000, aliases: ["hy3", "hunyuan"] },
])

/**
 * 别名 → wire id。键一律小写。
 *
 * 建表时就查重：两个条目抢同一个别名（比如同时写 `glm`）会静默把其中一个变成不可达，
 * 这种错在运行期看只会像「某个模型忽然换了脑子」，所以在这里直接炸。
 */
const ALIAS_TO_ID = (() => {
  const map = new Map()
  for (const spec of SPECS) {
    for (const key of [spec.id, spec.name, spec.displayName, ...spec.aliases]) {
      const k = String(key).trim().toLowerCase()
      if (!k) continue
      const prev = map.get(k)
      if (prev && prev !== spec.id) {
        throw new Error(`[orcaterm] 模型别名冲突：${key} 同时指向 ${prev} 与 ${spec.id}`)
      }
      map.set(k, spec.id)
    }
  }
  return map
})()

const NAME_BY_ID = new Map(SPECS.map((s) => [s.id, s.displayName]))

/** 稳定的模型键：倍率变化时保持同一个键，避免宿主把用户选择当成新模型。 */
export function stableModelKey(value) {
  const id = canonicalModelId(value)
  return SPECS.find((spec) => spec.id === id)?.name ?? asText(value)
}

/** 模型表（只读快照）。返回浅拷贝 + 别名数组拷贝，调用方改它不影响这里的真表。 */
export function modelSpecs() {
  return SPECS.map((s) => ({
    id: s.id,
    name: s.name,
    displayName: s.displayName,
    rate: s.rate,
    deprecated: Boolean(s.deprecated),
    thinking: s.thinking,
    thinkingOff: s.thinkingOff,
    context: s.context,
    maxInput: s.maxInput,
    aliases: [...s.aliases],
  }))
}

function asText(v) {
  if (typeof v === "string") return v
  if (v == null) return ""
  return String(v)
}

/**
 * 别名 / 展示名 / 裸 id / wire id → wire id；未知原样返回。
 *
 * 认这些写法：`TokenHub/glm-5.3`（wire）、`glm-5.3`（裸 id）、`GLM-5.3`（展示名）、
 * `glm`（厂商别名）、`orcaterm-bridge/TokenHub/glm-5.3`（带 provider 前缀，magpie 路由里会这么写）。
 *
 * 空值 → DEFAULT_MODEL：空 model 发上游必回 `LLM() is not loaded`，宁可给它个能跑的。
 */
export function canonicalModelId(v) {
  const raw = asText(v)
  // 展示名里带着倍率（「GLM-5.3 · x1.6」），官方一改价名字就变；去掉后缀再认，老的选择才不会失效
  const key = raw.split(" · ")[0].trim()
  if (!key) return DEFAULT_MODEL
  const hit = ALIAS_TO_ID.get(key.toLowerCase())
  if (hit) return hit
  // 带 provider 前缀时只剩最后一段：wire id 的具名空间段（TokenHub/Hunyuan3）必须保留，
  // 而这里比对的「最后一段」都是唯一的裸 id，所以不会串到别的模型上。
  const slash = key.lastIndexOf("/")
  if (slash >= 0) {
    const tail = key.slice(slash + 1).trim()
    const tailHit = tail ? ALIAS_TO_ID.get(tail.toLowerCase()) : undefined
    if (tailHit) return tailHit
  }
  // 未知：原样返回，让上游给出它自己的 `LLM(x) is not loaded`，而不是我们悄悄换一个模型跑
  return raw
}

/** wire id → 展示名；未知原样返回（先归一，所以传别名也能反查到展示名）。 */
export function displayModelId(v) {
  const raw = asText(v)
  const id = canonicalModelId(raw)
  return NAME_BY_ID.get(id) ?? raw
}

/**
 * config 钩子用的静态模型表 —— **没人登录时也必须有内容**（铁律 1）。
 *
 * 形状要点（OpenCode `#quick`）：
 *   · 能力写在 `modalities` 里，`input` / `output` 是**数组**
 *   · 工具能力叫 `tool_call`（有下划线）
 *   · 收图能力是模型级 `attachment: boolean`
 *   · `apiId` = 真正的 wire id；`id` / 键名 = 展示名（卡片上看到的就是它在跑什么）
 */
export function staticModels() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const spec of SPECS) {
    const vision = VISION_MODEL_IDS.has(spec.id)
    out[spec.displayName] = {
      id: spec.displayName,
      apiId: spec.id,
      name: spec.displayName,
      rate: spec.rate,
      deprecated: Boolean(spec.deprecated),
      attachment: vision,
      modalities: { input: vision ? ["text", "image"] : ["text"], output: ["text"] },
      tool_call: false,
      reasoning: spec.thinking,
      // output 用上游硬上限：声明 32000 会让客户端以为可以要更多，实际会被夹到 8096
      limit: { context: declaredContext(spec), output: MAX_TOKENS_CAP },
    }
  }
  return out
}

/**
 * provider.models 钩子返回的形状 —— **OpenCode `Model` 形状**，和 staticModels() 不是一套：
 *   · 工具能力叫 `toolcall`（没下划线）
 *   · `capabilities.input` / `output` 是**对象**，五个模态键必须写全布尔值
 *     （只写 `text: true` = 对图片/音频/视频「没表态」，magpie 会去 models.dev 投票）
 *   · `api.id` 必须是 wire id：漏了它 magpie 会把展示名当下标当模型 id 发上游
 *
 * 本 provider 全部 `toolcall: false`：上游**不执行**客户端工具，只回 `action:"review"`。
 * 插件不提供工具桥；声明 true 会让客户端把工具调用发出去然后等不到结果。
 */
export function providerModels() {
  /** @type {Record<string, object>} */
  const out = {}
  for (const spec of SPECS) {
    const vision = VISION_MODEL_IDS.has(spec.id)
    out[spec.displayName] = {
      id: spec.displayName,
      name: spec.displayName,
      rate: spec.rate,
      deprecated: Boolean(spec.deprecated),
      api: {
        id: spec.id,
        url: BASE_V1,
        ...(SDK ? { npm: SDK } : {}),
      },
      status: "active",
      capabilities: {
        reasoning: spec.thinking,
        attachment: vision,
        toolcall: false,
        input: { text: true, image: vision, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
      },
      limit: { context: declaredContext(spec), output: MAX_TOKENS_CAP },
      // 倍率来自 OrcaTerm 官方 rainbow 内置模型表（2026-12-30 版本）。
      // 展示名已带倍率；rate 字段保留给未来宿主读取。
    }
  }
  return out
}

/**
 * 新的会话 id（上游要求 `cid-<uuid>-orcaterm` 这个形状）。
 *
 * 每次请求一个新 cid 是**有意**的：会话不靠 id 串（历史写成 transcript），
 * 复用 cid 反而会让上游把两段无关的对话接到同一串上下文里。
 */
export function newConversationId() {
  return `cid-${randomUUID()}-orcaterm`
}
