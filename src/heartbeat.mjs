// src/heartbeat.mjs —— 慢回答的心跳：插件要等上游答完才能交出结果，等待期间不能一个字节都不发
//
// 写长文件、长思考时上游常要一两分钟。客户端和网关等不到首字节就会超时断开，上游那次就白答了。
// 做法：先等 waitMs，快的回答和报错照旧返回（状态码、登录失效头都在，宿主靠它们换账号）；
// 过了还没好就先打开 SSE，每 everyMs 发一个空增量，答完再把真正的内容接上去。
// 用空增量而不是 SSE 注释：不少客户端按「收到的数据块」计时，注释会被 SDK 丢掉。

import { randomUUID } from "node:crypto"

const encoder = new TextEncoder()

/**
 * @param {(signal: AbortSignal) => Promise<Response>} run 真正的请求，约定不抛错（错误也是 Response）
 * @param {{ signal?: AbortSignal, model?: string, waitMs?: number, everyMs?: number }} [opts]
 * @returns {Promise<Response>}
 */
export async function withHeartbeat(run, { signal, model = "", waitMs = 10_000, everyMs = 10_000 } = {}) {
  // 流打开以后客户端断开只会走 cancel()，所以要自己的 controller 才能把上游也停掉
  const own = new AbortController()
  const task = run(signal ? AbortSignal.any([signal, own.signal]) : own.signal)

  let timer
  const slow = new Promise((resolve) => (timer = setTimeout(resolve, waitMs)))
  const early = await Promise.race([task, slow]).finally(() => clearTimeout(timer))
  if (early) return early

  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const beat = `data: ${JSON.stringify({
    id,
    object: "chat.completion.chunk",
    created,
    model,
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null, logprobs: null }],
  })}\n\n`

  let ticker
  const stream = new ReadableStream({
    start(controller) {
      let open = true
      const push = (text) => {
        if (!open) return
        try {
          controller.enqueue(encoder.encode(text))
        } catch {
          open = false // 客户端已经断开
        }
      }
      push(beat)
      ticker = setInterval(() => push(beat), everyMs)
      task
        .then(async (res) => {
          const text = await res.text()
          if (/^text\/event-stream/i.test(res.headers.get("content-type") ?? "")) {
            // 整条流只能有一个 id，跟已经发出去的心跳保持一致
            const inner = text.match(/"id":"(chatcmpl-[^"]+)"/)?.[1]
            push(inner ? text.replaceAll(`"id":"${inner}"`, `"id":"${id}"`) : text)
          } else {
            // 状态码已经发出去了，错误只能放进流里
            push(`data: ${text}\n\ndata: [DONE]\n\n`)
          }
        })
        .catch((err) => push(`data: ${JSON.stringify({ error: { message: String(err?.message ?? err), code: "upstream_error" } })}\n\ndata: [DONE]\n\n`))
        .finally(() => {
          clearInterval(ticker)
          try {
            controller.close()
          } catch {
            /* 流已被取消 */
          }
        })
    },
    cancel() {
      clearInterval(ticker)
      own.abort()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" },
  })
}
