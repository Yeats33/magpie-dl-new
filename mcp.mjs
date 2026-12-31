// Offline-testable Streamable HTTP MCP client for dl.new.
//
// The endpoint is deliberately accessed with POST only.  The client uses the
// handshake transport from MCP 2025-06-18 because that is the protocol
// version negotiated by the isolated dl.new endpoint check.
// No key is ever included in a URL, an error, or a log message.

export const MCP_ENDPOINT = "https://api.dl.new/mcp"
export const MCP_PROTOCOL_VERSION = "2025-06-18"
export const MCP_CLIENT_NAME = "opencode-dl-new-auth"
export const MCP_REQUEST_TIMEOUT_MS = 10_000
export const MCP_MAX_RETRIES = 1
// Verified by the isolated tools/list check on 2026-12-31.  The client still
// checks tools/list before every call and refuses if this exact name is absent.
export const MCP_READ_ONLY_KEY_TOOL = "list_keys"
const MCP_MAX_PAGES = 16

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const nonEmptyString = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

export class McpError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = "McpError"
    this.code = code
    if (details.status !== undefined) this.status = details.status
    if (details.rpcCode !== undefined) this.rpcCode = details.rpcCode
    if (details.retryable !== undefined) this.retryable = details.retryable
  }
}

function safeAbortError(signal) {
  if (signal?.aborted) return new McpError("aborted", "dl.new MCP request was cancelled")
  return new McpError("timeout", "dl.new MCP request timed out", { retryable: true })
}

function requestSignal(parent, timeoutMs) {
  const controller = new AbortController()
  let timer
  const abort = () => controller.abort()
  if (parent) {
    if (parent.aborted) controller.abort()
    else parent.addEventListener("abort", abort, { once: true })
  }
  timer = setTimeout(() => controller.abort(), timeoutMs)
  return {
    signal: controller.signal,
    clear() {
      clearTimeout(timer)
      parent?.removeEventListener?.("abort", abort)
    },
  }
}

function retryableStatus(status) {
  return status === 408 || status === 425 || status === 429 || status >= 500
}

function retryDelay(attempt, signal) {
  const delay = 50 * (attempt + 1)
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(safeAbortError(signal))
      return
    }
    const timer = setTimeout(resolve, delay)
    signal?.addEventListener?.("abort", () => {
      clearTimeout(timer)
      reject(safeAbortError(signal))
    }, { once: true })
  })
}

function jsonRpcRequest(method, params, id) {
  const request = { jsonrpc: "2.0", method }
  if (id !== undefined) request.id = id
  if (params !== undefined) request.params = params
  return request
}

function authorizationHeaders(key, sessionId, protocolVersion) {
  const headers = {
    accept: "application/json, text/event-stream",
    "content-type": "application/json",
    authorization: `Bearer ${key}`,
    "mcp-protocol-version": protocolVersion,
  }
  if (sessionId) headers["mcp-session-id"] = sessionId
  return headers
}

function parseSse(text) {
  const messages = []
  let data = []
  const flush = () => {
    if (!data.length) return
    const payload = data.join("\n")
    data = []
    try {
      messages.push(JSON.parse(payload))
    } catch {
      // Ignore non-JSON SSE events.  MCP replies are JSON-RPC messages.
    }
  }
  for (const line of String(text).split(/\r?\n/)) {
    if (line === "") flush()
    else if (line.startsWith("data:")) data.push(line.slice(5).trimStart())
  }
  flush()
  return messages
}

async function responseMessage(response, expectedId) {
  if (response.status === 202 || response.status === 204) return undefined
  let text
  try {
    text = await response.text()
  } catch {
    throw new McpError("invalid-response", "dl.new MCP returned an unreadable response")
  }
  if (!text.trim()) return undefined
  const contentType = response.headers?.get?.("content-type")?.toLowerCase() ?? ""
  let messages
  if (contentType.includes("text/event-stream")) messages = parseSse(text)
  else {
    try {
      messages = [JSON.parse(text)]
    } catch {
      throw new McpError("invalid-response", "dl.new MCP returned invalid JSON")
    }
  }
  const message = messages.find((item) => expectedId === undefined || item?.id === expectedId) ?? messages.at(-1)
  if (!isRecord(message)) throw new McpError("invalid-response", "dl.new MCP returned no JSON-RPC message")
  return message
}

function classifyNetworkError(error, signal) {
  if (signal?.aborted) return safeAbortError(signal)
  return new McpError("network", "Unable to reach dl.new MCP", { retryable: true })
}

function statusError(status) {
  if (status === 401) return new McpError("unauthorized", "dl.new MCP rejected the API key (HTTP 401)", { status })
  if (status === 403) return new McpError("forbidden", "dl.new MCP denied this operation (HTTP 403)", { status })
  return new McpError("http", `dl.new MCP returned HTTP ${status}`, { status, retryable: retryableStatus(status) })
}

/**
 * Send one JSON-RPC message over Streamable HTTP.
 * The caller supplies fetchImpl in tests.  Production defaults to fetch.
 */
export async function mcpRequest({
  fetchImpl = globalThis.fetch,
  endpoint = MCP_ENDPOINT,
  key,
  method,
  params,
  id,
  sessionId,
  protocolVersion = MCP_PROTOCOL_VERSION,
  timeoutMs = MCP_REQUEST_TIMEOUT_MS,
  retries = MCP_MAX_RETRIES,
  signal,
} = {}) {
  if (typeof fetchImpl !== "function") throw new McpError("configuration", "No fetch implementation is available")
  if (!nonEmptyString(key)) throw new McpError("missing-key", "A dl.new API key is required")
  if (!nonEmptyString(endpoint)) throw new McpError("configuration", "The MCP endpoint is not configured")
  if (!nonEmptyString(method)) throw new McpError("configuration", "The MCP method is not configured")
  const payload = jsonRpcRequest(method, params, id)
  const maxRetries = Number.isInteger(retries) && retries >= 0 ? Math.min(retries, 1) : MCP_MAX_RETRIES

  for (let attempt = 0; ; attempt++) {
    const timed = requestSignal(signal, timeoutMs)
    let response
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: authorizationHeaders(key, sessionId, protocolVersion),
        body: JSON.stringify(payload),
        redirect: "error",
        signal: timed.signal,
      })
    } catch (error) {
      timed.clear()
      const classified = timed.signal.aborted && !signal?.aborted
        ? new McpError("timeout", "dl.new MCP request timed out", { retryable: true })
        : classifyNetworkError(error, signal)
      if (classified.retryable && attempt < maxRetries) {
        await retryDelay(attempt, signal)
        continue
      }
      throw classified
    }
    timed.clear()
    if (!response || typeof response.ok !== "boolean")
      throw new McpError("invalid-response", "dl.new MCP returned an invalid HTTP response")
    if (!response.ok) {
      const error = statusError(response.status)
      if (error.retryable && attempt < maxRetries) {
        await retryDelay(attempt, signal)
        continue
      }
      throw error
    }
    const message = await responseMessage(response, id)
    if (message?.error) {
      const rpcCode = typeof message.error.code === "number" ? message.error.code : undefined
      throw new McpError("rpc", "dl.new MCP returned a JSON-RPC error", { rpcCode })
    }
    return {
      message,
      result: message?.result,
      sessionId: response.headers?.get?.("mcp-session-id") ?? sessionId,
      response,
    }
  }
}

/** Complete the MCP handshake without making any model request. */
export async function initializeMcp(options = {}) {
  const init = await mcpRequest({
    ...options,
    method: "initialize",
    id: options.id ?? 1,
    params: {
      protocolVersion: options.protocolVersion ?? MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: options.clientName ?? MCP_CLIENT_NAME,
        version: options.clientVersion ?? "0.2.0",
      },
    },
    sessionId: undefined,
  })
  if (!isRecord(init.result)) throw new McpError("protocol", "dl.new MCP returned an invalid initialize result")
  const protocolVersion = nonEmptyString(init.result.protocolVersion)
  if (!protocolVersion) throw new McpError("protocol", "dl.new MCP did not negotiate a protocol version")
  await mcpRequest({
    ...options,
    method: "notifications/initialized",
    params: {},
    id: undefined,
    sessionId: init.sessionId,
    protocolVersion,
  })
  return {
    protocolVersion,
    capabilities: isRecord(init.result.capabilities) ? init.result.capabilities : {},
    serverInfo: isRecord(init.result.serverInfo) ? init.result.serverInfo : undefined,
    sessionId: init.sessionId,
  }
}

function validateToolDescriptor(value) {
  if (!isRecord(value)) return undefined
  const name = nonEmptyString(value.name)
  if (!name) return undefined
  return value
}

/** Discover all tools advertised by the server, following tools/list cursors. */
export async function discoverMcpTools(options = {}) {
  const initialized = await initializeMcp(options)
  const tools = []
  const seenCursors = new Set()
  let cursor
  for (let page = 0; page < MCP_MAX_PAGES; page++) {
    const listed = await mcpRequest({
      ...options,
      method: "tools/list",
      id: 2 + page,
      params: cursor ? { cursor } : {},
      sessionId: initialized.sessionId,
      protocolVersion: initialized.protocolVersion,
    })
    if (!isRecord(listed.result) || !Array.isArray(listed.result.tools))
      throw new McpError("protocol", "dl.new MCP returned an invalid tools/list result")
    for (const raw of listed.result.tools) {
      const tool = validateToolDescriptor(raw)
      if (tool && !tools.some((item) => item.name === tool.name)) tools.push(tool)
    }
    const next = nonEmptyString(listed.result.nextCursor)
    if (!next) return { ...initialized, tools }
    if (seenCursors.has(next)) throw new McpError("protocol", "dl.new MCP returned a repeated tools/list cursor")
    seenCursors.add(next)
    cursor = next
  }
  throw new McpError("protocol", "dl.new MCP returned too many tools/list pages")
}

/**
 * Call a tool only after its exact name was advertised by tools/list.
 * The module never maps guessed names such as create, rotate, or revoke.
 */
export async function callMcpTool({ discovery, toolName, arguments: toolArguments = {}, ...options } = {}) {
  const name = nonEmptyString(toolName)
  const advertised = discovery?.tools?.find?.((tool) => tool?.name === name)
  if (!advertised) throw new McpError("unsupported", "The requested dl.new MCP tool was not advertised")
  const called = await mcpRequest({
    ...options,
    method: "tools/call",
    id: options.id ?? 100,
    params: { name, arguments: isRecord(toolArguments) ? toolArguments : {} },
    sessionId: discovery.sessionId,
    protocolVersion: discovery.protocolVersion,
  })
  return called.result
}

/** Call the verified read-only key inventory tool, if the server advertises it. */
export async function listManagedKeys(options = {}) {
  let discovery
  try {
    discovery = await discoverMcpTools(options)
  } catch (error) {
    return { ok: false, code: error?.code ?? "mcp-error", message: safeMcpMessage(error) }
  }
  if (!discovery.tools.some((tool) => tool.name === MCP_READ_ONLY_KEY_TOOL)) {
    return {
      ok: false,
      code: "unsupported",
      message: "dl.new MCP does not advertise the verified read-only key inventory tool",
      tools: discovery.tools.map((tool) => tool.name),
    }
  }
  try {
    const result = await callMcpTool({
      discovery,
      toolName: MCP_READ_ONLY_KEY_TOOL,
      arguments: {},
      ...options,
    })
    return { ok: true, result, tools: discovery.tools.map((tool) => tool.name), protocolVersion: discovery.protocolVersion }
  } catch (error) {
    return { ok: false, code: error?.code ?? "mcp-error", message: safeMcpMessage(error), tools: discovery.tools.map((tool) => tool.name) }
  }
}

/**
 * Generic remote key-management entry point.
 * A caller must provide the exact tool name from tools/list and its arguments.
 * If the server does not advertise the requested operation, no local mutation
 * is attempted and the result is explicitly marked unsupported.
 */
export async function manageRemoteKey({ operation, toolName, arguments: toolArguments = {}, ...options } = {}) {
  const operationName = nonEmptyString(operation) ?? "requested"
  let discovery
  try {
    discovery = await discoverMcpTools(options)
  } catch (error) {
    return { ok: false, code: error?.code ?? "mcp-error", operation: operationName, message: safeMcpMessage(error) }
  }
  const name = nonEmptyString(toolName)
  if (!name || !discovery.tools.some((tool) => tool.name === name)) {
    return {
      ok: false,
      code: "unsupported",
      operation: operationName,
      message: `dl.new MCP does not advertise a tool for ${operationName}`,
      advertisedTools: discovery.tools.map((tool) => tool.name),
    }
  }
  try {
    const result = await callMcpTool({ discovery, toolName: name, arguments: toolArguments, ...options })
    return { ok: true, operation: operationName, tool: name, result }
  } catch (error) {
    return { ok: false, code: error?.code ?? "mcp-error", operation: operationName, tool: name, message: safeMcpMessage(error) }
  }
}

/**
 * Apply a remote key result locally only after the remote operation succeeds.
 * `extractKey` is supplied by the caller because MCP tools are vendor-defined.
 * On local save failure the old value is left untouched.  There is no guessed
 * rollback call because the remote tool contract is unknown.
 */
export async function applyManagedKey({
  currentAuth,
  save,
  extractKey,
  ...request
} = {}) {
  const remote = await manageRemoteKey(request)
  if (!remote.ok) return { ...remote, localChanged: false }
  let nextKey
  try {
    nextKey = typeof extractKey === "function" ? nonEmptyString(extractKey(remote.result)) : undefined
  } catch {
    nextKey = undefined
  }
  if (!nextKey) {
    return {
      ok: false,
      code: "invalid-result",
      operation: remote.operation,
      tool: remote.tool,
      message: "dl.new MCP did not return a usable key for local storage",
      localChanged: false,
      remoteChanged: true,
    }
  }
  if (typeof save !== "function") {
    return { ok: false, code: "local-save-unavailable", operation: remote.operation, tool: remote.tool, message: "Magpie local key storage is unavailable", localChanged: false, remoteChanged: true }
  }
  try {
    await save({ type: "api", key: nextKey })
    return { ok: true, operation: remote.operation, tool: remote.tool, localChanged: true, previous: currentAuth ? "replaced" : "added" }
  } catch {
    return {
      ok: false,
      code: "local-save-failed",
      operation: remote.operation,
      tool: remote.tool,
      message: "Magpie could not save the new key; the previous local key was kept",
      localChanged: false,
      remoteChanged: true,
    }
  }
}

export function safeMcpMessage(error) {
  if (error?.code === "unauthorized") return "dl.new MCP rejected the API key (HTTP 401)"
  if (error?.code === "forbidden") return "dl.new MCP denied the operation (HTTP 403)"
  if (error?.code === "timeout") return "dl.new MCP timed out"
  if (error?.code === "network") return "Unable to reach dl.new MCP"
  if (error?.code === "unsupported") return "The requested dl.new MCP tool is not advertised"
  if (error?.code === "http" && Number.isInteger(error.status)) return `dl.new MCP returned HTTP ${error.status}`
  return "dl.new MCP request failed"
}
