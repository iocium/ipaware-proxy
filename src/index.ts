import { USER_AGENT } from "./version"

const DEFAULT_BASE_URL = "https://api.ipaware.io"

function joinPaths(basePath: string, requestPath: string): string {
  const trimmedBase = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath
  const trimmedRequest = requestPath.startsWith("/") ? requestPath : `/${requestPath}`
  if (trimmedBase === "") {
    return trimmedRequest
  }
  return `${trimmedBase}${trimmedRequest}`
}

function buildTargetUrl(requestUrl: URL, baseUrl: string): URL {
  const target = new URL(baseUrl)
  target.pathname = joinPaths(target.pathname, requestUrl.pathname)
  target.search = requestUrl.search
  return target
}

function requireToken(env: Env): string {
  const token = env.IPAWARE_TOKEN
  if (!token || token.trim() === "") {
    throw new Error("IPAware token is not configured")
  }
  return token
}

function getBaseUrl(env: Env): string {
  const baseUrl = env.IPAWARE_BASE_URL?.trim() || DEFAULT_BASE_URL
  const parsed = new URL(baseUrl)
  if (parsed.protocol !== "https:") {
    throw new Error("IPAware base URL must use https")
  }
  return parsed.toString()
}

function getCacheTtl(env: Env): number | null {
  const rawValue = env.IPAWARE_CACHE_TTL
  const raw = typeof rawValue === "string" ? rawValue.trim() : rawValue == null ? "" : String(rawValue).trim()
  if (!raw) {
    return null
  }
  const ttl = Number.parseInt(raw, 10)
  if (!Number.isFinite(ttl) || ttl <= 0) {
    return null
  }
  return ttl
}

function toBase64(bytes: Uint8Array): string {
  let binary = ""
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index])
  }
  return btoa(binary)
}

function fromBase64(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

type CachedResponse = {
  status: number
  headers: Array<[string, string]>
  body: string
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = ""
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index])
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")
}

async function hashString(value: string): Promise<string> {
  const data = new TextEncoder().encode(value)
  const digest = await crypto.subtle.digest("SHA-256", data)
  return toBase64Url(new Uint8Array(digest))
}

async function buildCacheKey(targetUrl: URL, method: string, bodyHash?: string): Promise<string> {
  const base = `${method}:${targetUrl.toString()}`
  const composite = bodyHash ? `${base}:body:${bodyHash}` : base
  const keyHash = await hashString(composite)
  return `ipaware:${keyHash}`
}

async function hashBody(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer)
  const bytes = new Uint8Array(digest)
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
}

async function readCachedResponse(env: Env, cacheKey: string): Promise<Response | null> {
  if (!env.KV) {
    return null
  }
  const cached = await env.KV.get(cacheKey, { type: "json" })
  if (!cached) {
    return null
  }
  const data = cached as CachedResponse
  const headers = new Headers(data.headers)
  const body = fromBase64(data.body)
  const buffer = new ArrayBuffer(body.byteLength)
  new Uint8Array(buffer).set(body)
  return new Response(buffer, { status: data.status, headers })
}

async function writeCachedResponse(
  env: Env,
  cacheKey: string,
  response: Response,
  ttl: number
): Promise<void> {
  if (!env.KV) {
    return
  }
  const buffer = await response.clone().arrayBuffer()
  const body = toBase64(new Uint8Array(buffer))
  const headerEntries: Array<[string, string]> = []
  response.headers.forEach((value, key) => {
    headerEntries.push([key, value])
  })
  const payload: CachedResponse = {
    status: response.status,
    headers: headerEntries,
    body
  }
  await env.KV.put(cacheKey, JSON.stringify(payload), { expirationTtl: ttl })
}

function buildUpstreamRequest(request: Request, token: string, targetUrl: URL): Request {
  
  const headers = new Headers(request.headers)
  headers.delete("host")
  headers.delete("content-length")
  headers.set("authorization", `Bearer ${token}`)
  headers.set("user-agent", USER_AGENT)

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: "manual"
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    init.body = request.body
  }

  return new Request(targetUrl.toString(), init)
}

async function handleRequest(request: Request, env: Env): Promise<Response> {
  const token = requireToken(env)
  const baseUrl = getBaseUrl(env)
  const ttl = getCacheTtl(env)
  const requestUrl = new URL(request.url)
  const targetUrl = buildTargetUrl(requestUrl, baseUrl)

  if (request.method === "POST" && requestUrl.pathname === "/v1/ip" && env.KV && ttl) {
    const bodyBuffer = await request.clone().arrayBuffer()
    const bodyHash = await hashBody(bodyBuffer)
    const cacheKey = await buildCacheKey(targetUrl, request.method, bodyHash)
    const cached = await readCachedResponse(env, cacheKey)
    if (cached) {
      return cached
    }
    const upstreamRequest = buildUpstreamRequest(new Request(request, { body: bodyBuffer }), token, targetUrl)
    const upstreamResponse = await fetch(upstreamRequest)
    if (upstreamResponse.ok && !upstreamResponse.headers.has("set-cookie")) {
      await writeCachedResponse(env, cacheKey, upstreamResponse, ttl)
    }
    return upstreamResponse
  }

  const upstreamRequest = buildUpstreamRequest(request, token, targetUrl)
  return fetch(upstreamRequest)
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      return await handleRequest(request, env)
    } catch (error) {
      const message = error instanceof Error ? error.message : "Proxy error"
      return new Response(message, { status: 500 })
    }
  }
}
