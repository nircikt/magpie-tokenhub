// src/images.mjs —— 远程图片 URL → 内联 data URI
//
// 上游只认 `input.files[].bytes`（裸 base64），不认 http(s) URL。旧版对远程图片直接丢弃，
// 模型只看到一个占位，用户以为「识图不准」。这里做一层**有界**的下载：
//   · 只允许 png/jpeg/webp/gif；单张 10MB、最多 10 张、总量 50MB；
//   · 单张 6s、整体 10s 预算；失败就保留原 URL（body 会写明确的未取占位）；
//   · 拒绝 localhost / 私网 / 链路本地地址，避免被当成 SSRF 跳板。
//
// 只对支持视觉的模型调用（loader 先判 supportsImages）。

import { imageUrlOf } from "./body.mjs"
import { httpFetch } from "./net.mjs"
import { lookup as dnsLookup } from "node:dns/promises"

const ALLOWED_MIME = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"])
const MAX_BYTES = 10 * 1024 * 1024
const MAX_TOTAL_BYTES = 50 * 1024 * 1024
const MAX_COUNT = 10
const REQUEST_TIMEOUT_MS = 6000
const TOTAL_BUDGET_MS = 10_000

function isBlockedHost(hostname) {
  const h = String(hostname ?? "").trim().toLowerCase().replace(/^\[|\]$/g, "")
  if (!h) return true
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local")) return true
  if (h === "::1" || h.startsWith("fe80:") || h.startsWith("fc") || h.startsWith("fd")) return true
  const v4 = h.replace(/^::ffff:/, "")
  if (v4 === "0.0.0.0") return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 127 || a === 10 || a === 0) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

async function safeUrl(raw, lookup) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null
  if (url.username || url.password || isBlockedHost(url.hostname)) return null
  try {
    const addrs = await lookup(url.hostname, { all: true })
    if (!Array.isArray(addrs) || !addrs.length) return null
    // DNS rebinding: 主机名看起来正常，但解析到私网地址也要拒绝。
    if (addrs.some((a) => isBlockedHost(a?.address))) return null
  } catch {
    return null
  }
  return url
}

function mimeOf(bytes, header) {
  const declared = String(header ?? "").split(";")[0].trim().toLowerCase()
  if (ALLOWED_MIME.has(declared)) return declared
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return "image/png"
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg"
  if (bytes.toString("ascii", 0, 6) === "GIF87a" || bytes.toString("ascii", 0, 6) === "GIF89a") return "image/gif"
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp"
  return ""
}

function applyDataUri(part, dataUri) {
  if (part.type === "image_url" || part.type === "input_image") {
    if (typeof part.image_url === "string") part.image_url = dataUri
    else part.image_url = { ...(part.image_url ?? {}), url: dataUri }
    return
  }
  if (part.type === "image") {
    part.image_url = { ...(part.image_url ?? {}), url: dataUri }
  }
}

/**
 * 就地替换 messages 里的远程图片 URL。返回同一个 messages 数组（便于调用方少写分支）。
 * 失败/超限/私网地址一律跳过，保留原 URL。
 */
export async function inlineRemoteImages(
  messages,
  { fetchImpl = httpFetch, budgetMs = TOTAL_BUDGET_MS, lookup = dnsLookup } = {},
) {
  const list = Array.isArray(messages) ? messages : []
  const seen = new Set()
  let count = 0
  let total = 0
  const deadline = Date.now() + Math.max(1000, budgetMs)

  for (const message of list) {
    const content = message?.content
    if (!Array.isArray(content)) continue
    for (const part of content) {
      if (count >= MAX_COUNT || total >= MAX_TOTAL_BYTES || Date.now() >= deadline) return list
      const raw = imageUrlOf(part)
      if (!raw || !/^https?:\/\//i.test(raw) || seen.has(raw)) continue
      seen.add(raw)
      const url = await safeUrl(raw, lookup)
      if (!url) continue

      const remaining = Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now())
      if (remaining <= 0) return list
      try {
        let target = url.href
        let res = null
        for (let hop = 0; hop < 4; hop++) {
          res = await fetchImpl(target, {
            method: "GET",
            redirect: "manual",
            signal: AbortSignal.timeout(Math.max(1, Math.min(REQUEST_TIMEOUT_MS, deadline - Date.now()))),
            headers: { accept: "image/png,image/jpeg,image/webp,image/gif;q=0.9,*/*;q=0.1" },
          })
          if (!res || res.status < 300 || res.status >= 400) break
          const location = res.headers?.get?.("location")
          if (!location) break
          const next = await safeUrl(new URL(location, target).href, lookup)
          if (!next) {
            res = null
            break
          }
          target = next.href
        }
        if (!res || res.ok === false) continue
        const declared = Number(res.headers?.get?.("content-length") ?? 0)
        if (declared > MAX_BYTES) continue
        const buf = Buffer.from(await res.arrayBuffer())
        if (!buf.length || buf.length > MAX_BYTES || total + buf.length > MAX_TOTAL_BYTES) continue
        const mime = mimeOf(buf, res.headers?.get?.("content-type"))
        if (!mime) continue
        applyDataUri(part, `data:${mime};base64,${buf.toString("base64")}`)
        count += 1
        total += buf.length
      } catch {
        /* 单张失败不影响其它图片 */
      }
    }
  }
  return list
}
