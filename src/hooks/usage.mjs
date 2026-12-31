// ⑤ auth.usage —— 账号卡片上的 AI 积分
//
// 上游：`POST https://lightai.cloud.tencent.com/quota/getQuota`，body `{"agentId":["orcaterm"]}`。
// 这是 OrcaTerm 官网自己显示积分用的接口（2026-12-31 对照官网前端 orcaterm_app.js）：
//   已用 = usedInput + usedOutput，总数 = limitTotal，成功时 code 为 0 或 200。
//   本期结束 = cycleEndTime，形如 "2027-01-10 23:59:59"，北京时间，不带时区。
// 和对话接口同一个域名、同一套鉴权（微信扫码用 Bearer，控制台登录用 cookie）。
//
// ⚠ 不要换回 DescribeUserBillingStatus：那是套餐账单，里面的 quotaUsed 不随 AI 对话变化，
//   0.1.1 及以前读的就是它，卡片因此一直显示「已用 0、重置时间已过」。
//
// 查询失败只影响卡片数字：8s 超时、不重试、任何异常都回退成文字说明。

import { authHeaders, credentialOf } from "../credential.mjs"
import { httpFetch } from "../net.mjs"
import { keepAliveTick, noteKeepAlive } from "./refresh.mjs"

export const QUOTA_URL = "https://lightai.cloud.tencent.com/quota/getQuota"

/** 额度窗口的展示名（SPEC §4 定死这个字符串） */
const QUOTA_NAME = "AI 问答"

const UPSTREAM_ORIGIN = "https://orcaterm.cloud.tencent.com"
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

const round2 = (n) => Math.round(n * 100) / 100

/**
 * getQuota 响应 → magpie 的额度窗口；读不出总数就返回 null（宁可空，也不显示编出来的数）。
 *
 * ⚠ magpie 的 `used` 是**已用百分比**，积分数量放 `amount`。把积分数填进 `used`，
 *   用到 100 积分就会被当成 100% 用完而停用账号（0.1.3 及以前就是这样）。
 *
 * @returns {{name: string, used: number, amount: number, limit: number, unit: string, display: string, resetsAt?: string} | null}
 */
export function parseQuota(payload) {
  if (!payload || payload.error || ![0, 200].includes(Number(payload.code ?? NaN))) return null
  const data = Array.isArray(payload.data) ? payload.data[0] : payload.data
  if (typeof data?.limitTotal !== "number" || !Number.isFinite(data.limitTotal)) return null
  const amount = round2((Number(data.usedInput) || 0) + (Number(data.usedOutput) || 0))
  const limit = round2(data.limitTotal)
  const resetAt = Date.parse(`${String(data.cycleEndTime ?? "").replace(" ", "T")}+08:00`)
  return {
    name: QUOTA_NAME,
    used: limit > 0 ? Math.min(100, (amount / limit) * 100) : 100,
    amount,
    limit,
    unit: "积分",
    display: `${amount.toLocaleString("en-US")} / ${limit.toLocaleString("en-US")}`,
    ...(Number.isFinite(resetAt) ? { resetsAt: new Date(resetAt).toISOString() } : {}),
  }
}

/** 钩子的入参可能是 creds 本身，也可能是 `getAuth()`（两种调用方式都见过） */
async function resolveAuth(input) {
  if (typeof input === "function") {
    try {
      return await input()
    } catch {
      return null
    }
  }
  if (input && typeof input === "object") return input.auth ?? input.creds ?? input
  return null
}

function parseJson(text) {
  const t = String(text ?? "").trim()
  if (!t) return null
  try {
    return JSON.parse(t)
  } catch {
    return null
  }
}

/** 卡片上显示的文字（窗口的 display） */
export const QUOTA_DISPLAY = "积分：免费版 1,000/月 · 专业版 3,000/月；不结转；模型名后已标倍率"

/**
 * 额度窗口：静态积分说明。
 *
 * 不发网络、不读凭据 —— 未登录也返回同一个窗口（它是产品事实，不是账号状态）。
 * 唯一的硬约束是限流（10 次/分钟/账号），写进 display 让用户知道边界在哪。
 *
 * ⚠ 返回形状是 **{ windows: [...] }**，不是裸数组：magpie 只认包了 windows 键的
 *   对象（chatbox-bulk 的 unknownUsage() 同款；裸数组会被当成「没配额度」→「未知」）。
 *   aside: true = 纯文字窗格，不参与限流路由。
 */
function fallbackUsage() {
  return {
    windows: [
      {
        name: QUOTA_NAME,
        display: QUOTA_DISPLAY,
        aside: true,
      },
    ],
  }
}

const USAGE_CACHE = new Map()

/** 成功聊天后主动失效，避免卡片在 60s 内继续显示旧积分。 */
export function invalidateUsage(accountKey) {
  if (accountKey) USAGE_CACHE.delete(accountKey)
  else USAGE_CACHE.clear()
}

export function usageHook() {
  return async (input) => {
    try {
      const auth = await resolveAuth(input)
      // 宿主每隔几分钟就问一次额度 —— 这是插件唯一稳定拿到的「心跳」。
      // 顺手把凭据续住（0.8.3）：凭据临期时这里会真的去续，其余时候光速返回。
      noteKeepAlive(auth)
      void keepAliveTick(auth).catch(() => {})
      const cred = credentialOf(auth)
      if (!cred) return fallbackUsage()
      const cached = USAGE_CACHE.get(cred.key)
      if (cached && Date.now() - cached.at < 60_000) return cached.value
      const res = await httpFetch(QUOTA_URL, {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          origin: UPSTREAM_ORIGIN,
          referer: `${UPSTREAM_ORIGIN}/terminal`,
          "user-agent": USER_AGENT,
          "x-product": "orcaterm",
          ...authHeaders(cred),
        },
        body: JSON.stringify({ agentId: ["orcaterm"] }),
        timeoutMs: 8_000,
        retry: false,
      })
      if (!res?.ok || typeof res.text !== "function") return fallbackUsage()
      const window = parseQuota(parseJson(await res.text()))
      if (!window) return fallbackUsage()
      const value = { windows: [{ ...window, aside: false }] }
      USAGE_CACHE.set(cred.key, { at: Date.now(), value })
      return value
    } catch {
      return fallbackUsage()
    }
  }
}
