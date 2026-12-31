// 续期的两个回归：睡眠过期后的轮换凭据、session 续期的域名。
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const STATE = mkdtempSync(join(tmpdir(), "orcaterm-renewal-"))
process.env.ORCATERM_STATE_DIR = STATE
after(() => rmSync(STATE, { recursive: true, force: true }))

const { refreshAccount } = await import("../src/hooks/refresh.mjs")

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url")
const JTI = (n) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`
const jwt = (n, exp) => `${b64({ alg: "HS256" })}.${b64({ userId: "u1", jti: JTI(n), exp: Math.floor(exp / 1000) })}.sig`
const rt = (n) => `${JTI(n)}.1.${"a".repeat(43)}`
const reply = (body) => new Response(JSON.stringify(body), { status: 200 })
const account = (n, exp) => ({
  type: "success",
  access: jwt(n, exp),
  refresh: rt(n),
  expires: exp,
  uid: "u1",
  metadata: { kind: "oauth", userId: "u1", refreshToken: rt(n) },
})

/** 轮换型上游：每枚 refreshToken 只能用一次，nextExp 决定新 JWT 的到期时间。 */
function upstream(nextExp) {
  let current = 1
  const seen = []
  const fetchImpl = async (_url, init) => {
    const sent = JSON.parse(init.body).data.refreshToken
    seen.push(sent)
    if (sent !== rt(current)) return reply({ data: { Response: { Error: { Code: "INVALID_REFRESH_TOKEN" } } } })
    current += 1
    return reply({ data: { Response: { AccessToken: jwt(current, nextExp()), RefreshToken: rt(current) } } })
  }
  return { fetchImpl, seen }
}

test("电脑睡眠后：宿主手里是旧凭据、本地记录也已过期，仍用最新的 refreshToken 续期", async () => {
  let exp = Date.now() - 1000 // 第一次换出来的 JWT 到醒来时已经过期
  const up = upstream(() => exp)
  const old = account(1, Date.now() - 7_200_000)
  await refreshAccount(old, { fetchImpl: up.fetchImpl })
  exp = Date.now() + 7_200_000
  const out = await refreshAccount(old, { fetchImpl: up.fetchImpl })
  assert.deepEqual(up.seen, [rt(1), rt(2)])
  assert.equal(out.refresh, rt(3))
})

test("重新登录后：新凭据比本地记录新，不会被旧记录盖掉", async () => {
  const up = upstream(() => Date.now() + 7_200_000)
  const relogin = account(1, Date.now() + 60_000 * 60 * 24)
  const out = await refreshAccount(relogin, { fetchImpl: up.fetchImpl, force: true })
  assert.deepEqual(up.seen, [rt(1)])
  assert.equal(out.refresh, rt(2))
})

test("session 续期和登录时用同一个域名 orcaterm.com", async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(new URL(url).origin)
    return reply({ data: { Response: { AccessToken: jwt(9, Date.now() + 7_200_000) } } })
  }
  const session = `${JTI(5)}.${"b".repeat(43)}`
  const exp = Date.now() + 1000
  await refreshAccount(
    { access: jwt(8, exp), refresh: session, expires: exp, uid: "u2", metadata: { kind: "oauth", userId: "u2", ot_session: session } },
    { fetchImpl },
  )
  assert.deepEqual(urls, ["https://orcaterm.com"])
})
