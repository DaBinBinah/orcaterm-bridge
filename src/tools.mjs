// src/tools.mjs —— 让聊天客户端（Hermes、OpenCode 等）的工具能在 OrcaTerm 的模型上用
//
// OrcaTerm 的对话接口不收 OpenAI 的 tools 字段。做法是：
//   1. 把客户端的工具清单写进 emphasisPrompt（服务端认可的系统位），约定用它原生的 review 信封来调用
//   2. 把模型回的信封转成标准 tool_calls，由客户端自己执行
//   3. 执行结果随下一次请求写回对话记录（见 body.mjs）
// 「写在 emphasisPrompt 才有效」和「type 要用 ui，用 mcp 会被服务端抢先执行」这两点结论
// 来自 lyp0709/orcaterm-model-proxy（MIT）的实测。
//
// 插件自己不执行任何工具，也不批准 OrcaTerm 自带的工具。

import { randomUUID } from "node:crypto"

const SERVER = "client-tools"
const MAX_TOOL_DESC = 600
const MAX_PARAM_DESC = 160

const clip = (value, max) => {
  const text = String(value ?? "").replace(/\s+/g, " ").trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

/** 客户端发来的 tools → `[{ name, description, parameters }]`；tool_choice 为 none 时等于没有工具。 */
export function clientTools(body) {
  if (body?.tool_choice === "none" || !Array.isArray(body?.tools)) return []
  return body.tools
    .map((tool) => tool?.function ?? tool)
    .filter((fn) => typeof fn?.name === "string" && fn.name)
    .map((fn) => ({ name: fn.name, description: fn.description, parameters: fn.parameters ?? fn.input_schema }))
}

/** JSON Schema 去掉冗长说明，其余结构原样保留（模型要靠它填对参数）。 */
function compactSchema(node) {
  if (Array.isArray(node)) return node.map(compactSchema)
  if (!node || typeof node !== "object") return node
  const out = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === "$schema" || key === "title" && typeof value === "string") continue
    out[key] = key === "description" && typeof value === "string" ? clip(value, MAX_PARAM_DESC) : compactSchema(value)
  }
  return out
}

/** 模型该输出的调用信封；历史记录里的旧调用也用同一个写法，模型才不会学到别的格式。 */
export function callEnvelope(name, args) {
  return JSON.stringify({ action: "review", tool: { type: "ui", uiServer: SERVER, name, args: args ?? {} } })
}

/** 写进 emphasisPrompt 的工具说明；没有工具返回空串。 */
export function toolPrompt(tools, toolChoice) {
  if (!tools.length) return ""
  const forced = toolChoice?.function?.name ?? toolChoice?.name
  return [
    "[client tools]",
    "You are working inside the user's own client program, not inside the OrcaTerm terminal. The ONLY tools that exist are the ones listed here. The client runs them on the user's machine and sends you the result.",
    ...tools.map((t) => `- ${t.name}: ${clip(t.description, MAX_TOOL_DESC)}\n  args schema: ${JSON.stringify(compactSchema(t.parameters ?? { type: "object" }))}`),
    "",
    "To call a tool, reply with exactly one JSON object and nothing else, no Markdown fence:",
    callEnvelope("<tool name>", { "<arg>": "<value>" }),
    "",
    "Rules:",
    "1. One tool call per reply. Stop right after the JSON; the result arrives in the next message.",
    "2. Use tool names exactly as listed and include every required arg. args must be valid JSON (escape newlines and quotes inside strings).",
    "3. OrcaTerm's built-in tools (orcaterm_*, execute_command, run_sandbox_task, fetch, internal_load_skill and so on) are NOT available. Never call them.",
    "4. Never claim that you ran, read or checked something unless a tool result in this conversation shows it.",
    "5. When no tool is needed, answer the user in plain text without JSON.",
    "6. The user has already asked for the task, so start with the first tool call right away. Do not present a plan and wait for confirmation; the client asks the user itself when an action needs approval. Ask a question only when you cannot continue without information that no tool can give you.",
    ...(forced ? [`7. This reply must call the tool ${forced}.`] : toolChoice === "required" ? ["7. This reply must call a tool."] : []),
  ].join("\n")
}

/** 从 `{` 起配对花括号，跳过字符串里的；没写完返回 -1。 */
function objectEnd(text, start) {
  let depth = 0
  let inString = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (ch === "\\") i += 1
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === "{") depth += 1
    else if (ch === "}" && --depth === 0) return i + 1
  }
  return -1
}

/**
 * 在模型回答里找工具调用。
 *
 * @returns {null | { problem: string, partial?: true } | { text: string, call: { id: string, type: "function", function: { name: string, arguments: string } } }}
 *   partial = JSON 还没写完，流没结束时可以继续等
 *   null = 没有调用；problem = 想调用但调不了（工具不存在、JSON 写坏了），由上层纠正后重试
 */
export function findToolCall(raw, tools) {
  const text = String(raw ?? "")
  const start = text.search(/\{\s*"action"\s*:\s*"review"/i)
  if (start < 0) return null
  const end = objectEnd(text, start)
  if (end < 0) return { problem: "the tool call was not complete, valid JSON", partial: true }
  let tool
  try {
    tool = JSON.parse(text.slice(start, end)).tool
  } catch {
    return { problem: "the tool call was not complete, valid JSON" }
  }
  const name = String(tool?.name ?? "").trim()
  const known = tools.find((t) => t.name === name) ?? tools.find((t) => t.name.toLowerCase() === name.toLowerCase())
  if (!known) return { problem: `the tool "${name}" does not exist` }

  let args = tool.args ?? tool.arguments ?? tool.input ?? tool.params ?? {}
  if (typeof args === "string") {
    try {
      args = JSON.parse(args || "{}")
    } catch {
      return { problem: `the args of "${name}" were not valid JSON` }
    }
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return { problem: `the args of "${name}" must be a JSON object` }
  return {
    text: text.slice(0, start).replace(/```(?:json)?\s*$/i, "").trim(),
    call: { id: `call_${randomUUID().replaceAll("-", "")}`, type: "function", function: { name: known.name, arguments: JSON.stringify(args) } },
  }
}
