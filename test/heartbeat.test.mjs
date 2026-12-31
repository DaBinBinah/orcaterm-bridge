// test/heartbeat.test.mjs —— 慢回答先开流发心跳；快回答和报错保持原样
import { test } from "node:test"
import assert from "node:assert/strict"

import { withHeartbeat } from "../src/heartbeat.mjs"
import { completionToSse } from "../src/wire.mjs"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sse = () =>
  new Response(completionToSse({ id: "chatcmpl-inner", model: "m", choices: [{ message: { content: "答案" } }] }), {
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  })
const FAST = { waitMs: 20, everyMs: 15, model: "m" }

test("心跳：很快就答完或报错时，原样返回，状态码和响应头都在", async () => {
  const failed = new Response("{}", { status: 401, headers: { "x-magpie-sign-in": "expired" } })
  const res = await withHeartbeat(async () => failed, FAST)
  assert.equal(res, failed)
})

test("心跳：答得慢时先发空增量，再接上真正的内容，整条流同一个 id", async () => {
  let answer
  const res = await withHeartbeat(() => new Promise((resolve) => (answer = () => resolve(sse()))), FAST)
  assert.equal(res.status, 200)
  // 收到两次心跳才放行答案，不靠掐时间
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let text = ""
  for (let step = await reader.read(); !step.done; step = await reader.read()) {
    text += decoder.decode(step.value, { stream: true })
    if (text.split("\n\n").length > 2) answer()
  }
  const frames = text.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)))
  assert.ok(frames.length >= 5, "至少两次心跳 + 三个正文帧")
  assert.equal(new Set(frames.map((f) => f.id)).size, 1)
  assert.equal(frames.map((f) => f.choices[0].delta.content ?? "").join(""), "答案")
  assert.equal(frames.at(-1).choices[0].finish_reason, "stop")
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("心跳：开流以后才失败，错误放进流里并正常收尾", async () => {
  const fail = async () => (await sleep(200), new Response('{"error":{"message":"限流"}}', { status: 429, headers: { "content-type": "application/json" } }))
  const text = await (await withHeartbeat(fail, FAST)).text()
  assert.ok(text.includes('data: {"error":{"message":"限流"}}'))
  assert.ok(text.endsWith("data: [DONE]\n\n"))
})

test("心跳：客户端中途断开会停掉上游请求，不再白扣积分", async () => {
  let aborted = false
  const run = (signal) =>
    new Promise((resolve) => signal.addEventListener("abort", () => ((aborted = true), resolve(new Response("{}", { status: 499 })))))
  const res = await withHeartbeat(run, FAST)
  const reader = res.body.getReader()
  await reader.read()
  await reader.cancel()
  assert.equal(aborted, true)
})
