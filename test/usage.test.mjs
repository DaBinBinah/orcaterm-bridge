// tests/usage.test.mjs —— 额度钩子（纯单元，不联网）
//
// 守三条：
//   1. 有凭据时查真实积分；失败/未登录回退静态说明（8s 超时，不抛到宿主）
//   2. 未登录也返回同一个窗口 —— 它是产品事实，不是账号状态
//   3. 积分口径与 OrcaTerm 官网一致：已用 = usedInput + usedOutput，总数 = limitTotal

import { afterEach, test } from "node:test"
import { __setHttpFetchForTest } from "../src/net.mjs"
import assert from "node:assert/strict"

import { csrfCode } from "../src/credential.mjs"
import { invalidateUsage, parseQuota, usageHook, QUOTA_DISPLAY, QUOTA_URL } from "../src/hooks/usage.mjs"

const realFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = realFetch
  __setHttpFetchForTest(null)
  invalidateUsage()
})

/** 造一份 getQuota 响应 */
const quota = (data, code = 200) => ({ code, message: "ok", data: [data] })

/** 把两层网络都拦住：httpFetch 注入点 + globalThis.fetch，任何一条被调用都算失败 */
function guardNetwork() {
  const hits = { httpFetch: 0, fetch: 0 }
  __setHttpFetchForTest(async () => {
    hits.httpFetch += 1
    return new Response("{}", { status: 200 })
  })
  globalThis.fetch = async () => {
    hits.fetch += 1
    return new Response("{}", { status: 200 })
  }
  return hits
}

const COOKIE_CREDS = {
  type: "success",
  access: "uin=o1234567890; skey=AbCdEf123456",
  refresh: "uin=o1234567890; skey=AbCdEf123456",
  expires: 0,
  accountId: "控制台号",
  uid: "o1234567890",
  metadata: { kind: "cookie", uin: "o1234567890", skey: "AbCdEf123456" },
}

const OAUTH_CREDS = {
  type: "success",
  access: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  refresh: "eyJhbGciOiJIUzI1NiJ9.cGF5bG9hZA.c2ln",
  expires: 0,
  accountId: "扫码号",
  uid: "openid-1",
  metadata: { kind: "oauth", openid: "openid-1" },
}

// ── 钩子契约 ───────────────────────────────────────────────────────────────

test("usageHook：返回 { windows: [...] } 的 text 窗口，display 是积分说明且不编数字", async () => {
  const report = await usageHook()(null)
  assert.deepEqual(Object.keys(report), ["windows"], "必须是 { windows: [...] } 形状（裸数组会被当成没配额度）")
  const windows = report.windows
  assert.equal(windows.length, 1)
  const w = windows[0]
  assert.equal(w.display, QUOTA_DISPLAY)
  assert.match(w.display, /积分/)
  assert.equal(w.name, "AI 问答")
  // aside: true = 纯文字窗格；没有 limit / unit —— 有就会渲染成「x / y」的数字进度条
  assert.equal(w.aside, true)
  assert.equal(w.limit, undefined)
  assert.equal(w.unit, undefined)
})

test("usageHook：未登录 / 空参 / 非对象 → 同一个窗口（产品事实，不依赖账号）", async () => {
  const expected = (await usageHook()(null)).windows
  assert.deepEqual((await usageHook()(null)).windows, expected)
  assert.deepEqual((await usageHook()(undefined)).windows, expected)
  assert.deepEqual((await usageHook()({ type: "success" })).windows, expected)
  assert.deepEqual((await usageHook()("nope")).windows, expected)
})

test("usageHook：两种登录都查官网的积分接口，鉴权跟对话一致；60 秒内不重复查", async () => {
  for (const [creds, header, want] of [
    [OAUTH_CREDS, "authorization", `Bearer ${OAUTH_CREDS.access}`],
    [COOKIE_CREDS, "cookie", COOKIE_CREDS.access],
  ]) {
    const calls = []
    __setHttpFetchForTest(async (url, init) => {
      calls.push({ url: String(url), init })
      return new Response(JSON.stringify(quota({ usedInput: 96.5, usedOutput: 3.25, limitTotal: 3000 })), { status: 200 })
    })
    const out = await usageHook()(creds)
    assert.equal(calls[0].url, QUOTA_URL)
    assert.equal(calls[0].init.headers[header], want)
    assert.deepEqual(JSON.parse(calls[0].init.body), { agentId: ["orcaterm"] })
    assert.equal(out.windows[0].used, 3.325, "used 是百分比，不是积分数")
    assert.equal(out.windows[0].amount, 99.75)
    assert.equal(out.windows[0].limit, 3000)
    assert.equal(out.windows[0].aside, false)
    assert.equal(out.windows[0].display, "99.75 / 3,000")
    assert.equal(out.windows[0].resetsAt, undefined, "接口没给重置日期就不显示")

    await usageHook()(creds)
    assert.equal(calls.length, 1)
  }
})

test("usageHook：断网、登录失效 → 回退文字说明，不显示假的 0", async () => {
  for (const reply of [
    async () => { throw new Error("down") },
    async () => new Response(JSON.stringify({ code: "10050000", message: "Invalid or expired AccessToken", error: {} })),
    async () => new Response(JSON.stringify({ code: 500, message: "VERIFY_SKEY_UIN_FAILED", error: {} })),
  ]) {
    __setHttpFetchForTest(reply)
    const out = await usageHook()(OAUTH_CREDS)
    assert.equal(out.windows[0].display, QUOTA_DISPLAY)
    assert.equal(out.windows[0].used, undefined)
  }
})

test("usageHook：入参是 getAuth() 函数会解析一次；没有凭据回退说明", async () => {
  let called = 0
  const windows = await usageHook()(async () => {
    called += 1
    return null
  })
  assert.equal(called, 1)
  assert.equal(windows.windows[0].display, QUOTA_DISPLAY)
})

test("usageHook：getAuth() 抛错也不影响（凭据来源与钩子解耦）", async () => {
  const report = await usageHook()(async () => {
    throw new Error("not signed in")
  })
  assert.equal(report.windows[0].display, QUOTA_DISPLAY)
})

// ── 积分口径 ───────────────────────────────────────────────────────────────

test("parseQuota：数量 = 输入 + 输出，used 是百分比，用超了封顶 100", () => {
  assert.deepEqual(parseQuota(quota({ usedInput: 0.1, usedOutput: 0.2, limitTotal: 1000 })), {
    name: "AI 问答", used: 0.03, amount: 0.3, limit: 1000, unit: "积分", display: "0.3 / 1,000",
  })
  assert.equal(parseQuota(quota({ limitTotal: 1000 }, 0)).used, 0, "还没用过时没有已用字段")
  assert.equal(parseQuota({ code: 200, data: { usedInput: 13, limitTotal: 10 } }).used, 100, "data 也可能不是数组")
})

test("parseQuota：本期结束时间按北京时间换算成重置时间，格式不对就不显示", () => {
  const at = (cycleEndTime) => parseQuota(quota({ usedInput: 0, usedOutput: 0, limitTotal: 3000, cycleEndTime })).resetsAt
  assert.equal(at("2027-01-10 23:59:59"), "2027-01-10T15:59:59.000Z")
  for (const bad of [undefined, null, "", "soon"]) assert.equal(at(bad), undefined)
})

test("parseQuota：真实账号的数据，3000 积分用掉 150 只算 5%", () => {
  const w = parseQuota(quota({ usedInput: 140, usedOutput: 10, limitTotal: 3000 }))
  assert.equal(w.used, 5, "超过 100 积分也不能被当成用完")
  assert.equal(w.amount, 150)
})

test("parseQuota：没有总数或接口报错 → null，不编数字", () => {
  for (const bad of [null, {}, quota({ usedInput: 1 }), quota({ limitTotal: "abc" }), quota({ limitTotal: 9 }, 500), { code: 200, data: [] }]) {
    assert.equal(parseQuota(bad), null)
  }
})

test("csrfCode：djb2 低 31 位（十进制字符串）", () => {
  assert.equal(csrfCode(""), "")
  assert.match(csrfCode("AbCdEf123456"), /^\d+$/)
  assert.equal(csrfCode("abc"), csrfCode("abc"))
})
