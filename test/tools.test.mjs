// test/tools.test.mjs —— 工具转换：清单 → 提示词，模型的信封 → tool_calls，写坏了自动纠正
import { afterEach, test } from "node:test"
import assert from "node:assert/strict"

import { toUpstreamBody } from "../src/body.mjs"
import { loaderHook } from "../src/hooks/loader.mjs"
import { __setHttpFetchForTest } from "../src/net.mjs"
import { callEnvelope, clientTools, findToolCall } from "../src/tools.mjs"
import { collectCompletion } from "../src/wire.mjs"

afterEach(() => __setHttpFetchForTest(null))

const TOOLS = [
  {
    type: "function",
    function: {
      name: "terminal",
      description: "Run a command",
      parameters: {
        type: "object",
        properties: { command: { type: "string", description: "x".repeat(500) }, mode: { enum: ["fast", "safe"] } },
        required: ["command"],
      },
    },
  },
  { type: "function", function: { name: "write_file", parameters: { type: "object" } } },
]
const LIST = clientTools({ tools: TOOLS })
const ASK = { model: "glm", messages: [{ role: "user", content: "看下磁盘" }], tools: TOOLS }

/** 依次用这些文本回答；超出后重复最后一条 */
function reply(...answers) {
  const sent = []
  __setHttpFetchForTest(async (_url, init) => {
    const text = answers[Math.min(sent.length, answers.length - 1)]
    sent.push(JSON.parse(init.body))
    return new Response(`data: ${JSON.stringify({ content: text })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    })
  })
  return sent
}

async function chat(args) {
  const creds = { access: "uin=o1; skey=s1", metadata: { kind: "cookie", uin: "o1", skey: "s1" } }
  const { fetch } = await loaderHook({}, { minIntervalMs: 0 })(async () => creds)
  return fetch("https://placeholder.invalid/v1/chat/completions", { method: "POST", body: JSON.stringify(args) })
}

test("工具清单进 emphasisPrompt：参数结构保留，过长的说明截短，不放进上游的 tools 字段", () => {
  const body = toUpstreamBody({ ...ASK, messages: [{ role: "system", content: "你是 Hermes" }, ...ASK.messages] })
  const prompt = body.input.emphasisPrompt
  assert.ok(prompt.startsWith("你是 Hermes\n\n[client tools]"))
  assert.ok(prompt.includes("- terminal: Run a command"))
  assert.ok(prompt.includes('"required":["command"]') && prompt.includes('"enum":["fast","safe"]'))
  assert.equal(prompt.includes("x".repeat(200)), false)
  assert.deepEqual(body.user.setting.tools, [], "OrcaTerm 自带工具仍然一个都不给")
  assert.deepEqual(body.user.setting.approvedTools, [])
})

test("没有工具、或 tool_choice 为 none 时不加说明；指定工具时写明必须调用", () => {
  const promptOf = (extra) => toUpstreamBody({ ...ASK, ...extra }).input.emphasisPrompt
  assert.equal(promptOf({ tools: undefined }), "")
  assert.equal(promptOf({ tool_choice: "none" }), "")
  assert.ok(promptOf({ tool_choice: "required" }).endsWith("must call a tool."))
  assert.ok(promptOf({ tool_choice: { type: "function", function: { name: "terminal" } } }).endsWith("must call the tool terminal."))
})

test("findToolCall：前面带文字、代码围栏、字符串里有花括号和引号都能取对", () => {
  const args = { path: "a.js", content: 'if (a) { b("}") }\n// "引号" \\ 反斜杠' }
  const found = findToolCall("先写文件\n```json\n" + callEnvelope("write_file", args) + "\n```", LIST)
  assert.equal(found.text, "先写文件")
  assert.equal(found.call.function.name, "write_file")
  assert.deepEqual(JSON.parse(found.call.function.arguments), args)
  assert.match(found.call.id, /^call_\w{32}$/)
})

test("findToolCall：普通回答返回 null；不存在的工具、没写完的 JSON、参数不是对象都报 problem", () => {
  assert.equal(findToolCall('磁盘够用，{"action":"open"} 只是例子', LIST), null)
  assert.match(findToolCall(callEnvelope("orcaterm_list_connections", {}), LIST).problem, /orcaterm_list_connections/)
  assert.ok(findToolCall(callEnvelope("terminal", { command: "ls" }).slice(0, -5), LIST).problem)
  assert.ok(findToolCall(callEnvelope("terminal", [1]), LIST).problem)
  assert.equal(findToolCall(callEnvelope("terminal", '{"command":"ls"}'), LIST).call.function.arguments, '{"command":"ls"}')
})

test("loader：模型的调用变成标准 tool_calls，流式和非流式都对", async () => {
  reply(callEnvelope("terminal", { command: "df -h" }))
  const choice = (await (await chat(ASK)).json()).choices[0]
  assert.equal(choice.finish_reason, "tool_calls")
  assert.equal(choice.message.content, null)
  assert.deepEqual(choice.message.tool_calls[0].function, { name: "terminal", arguments: '{"command":"df -h"}' })

  const sse = await (await chat({ ...ASK, stream: true })).text()
  const frames = sse.split("\n\n").filter((l) => l.startsWith("data: {")).map((l) => JSON.parse(l.slice(6)).choices[0])
  const call = frames.find((f) => f.delta.tool_calls).delta.tool_calls[0]
  assert.equal(call.index, 0)
  assert.equal(call.function.name, "terminal")
  assert.equal(frames.at(-1).finish_reason, "tool_calls")
})

test("loader：模型去找 OrcaTerm 自带工具时，自动纠正并重试一次就好", async () => {
  const sent = reply(callEnvelope("orcaterm_list_connections", {}), callEnvelope("terminal", { command: "df -h" }))
  const choice = (await (await chat(ASK)).json()).choices[0]
  assert.equal(choice.message.tool_calls[0].function.name, "terminal")
  assert.equal(sent.length, 2)
  assert.match(sent[1].input.input, /"orcaterm_list_connections" does not exist/)
  assert.ok(sent[1].input.input.includes("看下磁盘"), "原来的问题不能丢")
})

test("loader：一直纠正不过来时最多重试两次，然后给出文字说明，不会没完没了地扣积分", async () => {
  const sent = reply(callEnvelope("orcaterm_list_connections", {}))
  const choice = (await (await chat(ASK)).json()).choices[0]
  assert.equal(sent.length, 3)
  assert.equal(choice.finish_reason, "stop")
  assert.match(choice.message.content, /orcaterm_list_connections/)
})

test("loader：没带工具的普通聊天不受影响，也不会多发请求", async () => {
  const sent = reply(callEnvelope("orcaterm_list_connections", {}))
  const choice = (await (await chat({ ...ASK, tools: undefined })).json()).choices[0]
  assert.equal(sent.length, 1)
  assert.equal(choice.message.tool_calls, undefined)
})

test("collectCompletion：调用写完整就断开上游，不等它把同一个调用再写一遍", async () => {
  const call = callEnvelope("write_file", { path: "a.js", content: "if (a) { b() }" })
  let cancelled = false
  let sent = 0
  const upstream = new ReadableStream({
    pull(controller) {
      // 每次只吐几个字，写完一遍接着写第二遍，永远不结束
      const at = (sent * 5) % call.length
      sent += 1
      controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ content: call.slice(at, at + 5) })}\n\n`))
    },
    cancel() {
      cancelled = true
    },
  })
  const completion = await collectCompletion(new Response(upstream), { model: "glm", tools: LIST })
  assert.equal(completion.choices[0].finish_reason, "tool_calls")
  assert.equal(JSON.parse(completion.choices[0].message.tool_calls[0].function.arguments).content, "if (a) { b() }")
  assert.equal(cancelled, true)
})
