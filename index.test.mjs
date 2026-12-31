import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import {
  applyManagedKey,
  callMcpTool,
  credentialSources,
  discoverMcpTools,
  DlNewAuthPlugin,
  initializeMcp,
  listManagedKeys,
  manageRemoteKey,
  maskApiKey,
  maskedCredentialSources,
  mcpRequest,
  selectApiKeyFromMcp,
  testMcpConnection,
} from "./index.mjs"

const TEST_KEY = "dl_sk_test_only"

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  })
}

function fakeFetch(routes, calls = []) {
  return async (input, init = {}) => {
    const url = new URL(String(input))
    const method = init.method ?? "GET"
    calls.push({ method, url: url.toString(), auth: new Headers(init.headers).get("authorization") })
    const route = routes[`${method} ${url.pathname}${url.search}`] ?? routes[`${method} ${url.pathname}`]
    if (route instanceof Error) throw route
    if (!route) throw new Error(`unexpected mock request ${method} ${url.pathname}${url.search}`)
    return typeof route === "function" ? route(input, init) : jsonResponse(route.status ?? 200, route.body)
  }
}

function mcpResponse(body, { status = 200, sse = false, session = "mcp-session-mock" } = {}) {
  const headers = { "content-type": sse ? "text/event-stream" : "application/json" }
  if (session) headers["mcp-session-id"] = session
  const payload = sse ? `event: message\ndata: ${JSON.stringify(body)}\n\n` : JSON.stringify(body)
  return new Response(payload, { status, headers })
}

function fakeMcpFetch({ tools = [], callResult = { content: [{ type: "text", text: "read-only mock" }] }, calls = [], sseList = false } = {}) {
  return async (_input, init = {}) => {
    const headers = new Headers(init.headers)
    const body = JSON.parse(init.body)
    const method = body.method
    calls.push({
      method,
      auth: headers.get("authorization"),
      accept: headers.get("accept"),
      contentType: headers.get("content-type"),
      protocolVersion: headers.get("mcp-protocol-version"),
      session: headers.get("mcp-session-id"),
      params: body.params,
    })
    if (method === "initialize") return mcpResponse({ jsonrpc: "2.0", id: body.id, result: {
      protocolVersion: "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "offline-mock", version: "0" },
    } })
    if (method === "notifications/initialized") return new Response(null, { status: 202 })
    if (method === "tools/list") return mcpResponse({ jsonrpc: "2.0", id: body.id, result: { tools } }, { sse: sseList })
    if (method === "tools/call") return mcpResponse({ jsonrpc: "2.0", id: body.id, result: callResult })
    throw new Error("unexpected MCP method")
  }
}

const READ_ONLY_TOOL = {
  name: "list_keys",
  description: "List key metadata without returning secret values",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true },
}

const KEY_MANAGEMENT_TOOLS = [
  READ_ONLY_TOOL,
  { name: "create_key", inputSchema: { type: "object", properties: { name: { type: "string" }, weeklyLimit: { type: "number" } }, required: ["name"] } },
  { name: "revoke_key", inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
]

test("config declares the minimal OpenAI-compatible provider", async () => {
  const plugin = await DlNewAuthPlugin({ fetchImpl: async () => { throw new Error("network is forbidden in this test") } })
  const config = {}
  await plugin.config(config)
  assert.deepEqual(config.provider["dl-new"], {
    name: "dl.new",
    description: "OpenAI-compatible models and Streamable HTTP MCP tools for coding agents.",
    npm: "@ai-sdk/openai-compatible",
    api: "https://api.dl.new/v1",
    website: "https://dl.new",
    keysUrl: "https://dl.new/keys",
    models: {},
  })
})

test("model discovery reads the authenticated OpenAI model list", async () => {
  const calls = []
  const fetchImpl = fakeFetch({
    "GET /v1/models": { body: { object: "list", data: [
      { id: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek V4.1 Flash" },
      { id: "moonshotai/kimi-k3.1-pro" },
    ] } },
  }, calls)
  const plugin = await DlNewAuthPlugin({ fetchImpl })
  const models = await plugin.provider.models({ models: { old: { name: "old" } } }, { auth: { type: "api", key: TEST_KEY } })
  assert.deepEqual(Object.keys(models), ["deepseek/deepseek-v4.1-flash-1214", "moonshotai/kimi-k3.1-pro"])
  assert.equal(models["deepseek/deepseek-v4.1-flash-1214"].name, "DeepSeek V4.1 Flash")
  assert.equal(models["moonshotai/kimi-k3.1-pro"].name, "moonshotai/kimi-k3.1-pro")
  assert.deepEqual(models["moonshotai/kimi-k3.1-pro"].api, {
    id: "moonshotai/kimi-k3.1-pro",
    url: "https://api.dl.new/v1",
    npm: "@ai-sdk/openai-compatible",
  })
  assert.equal(calls[0].auth, `Bearer ${TEST_KEY}`)
})

test("loader forwards requests with Bearer authentication without calling a model", async () => {
  const calls = []
  const fetchImpl = fakeFetch({
    "POST /v1/chat/completions": { body: { id: "mock-response" } },
  }, calls)
  const plugin = await DlNewAuthPlugin({ fetchImpl })
  const loaded = await plugin.auth.loader(async () => ({ type: "api", key: TEST_KEY }))
  assert.equal(loaded.baseURL, "https://api.dl.new/v1")
  assert.equal(loaded.apiKey, TEST_KEY)
  const response = await loaded.fetch("https://api.dl.new/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "mock-model", messages: [{ role: "user", content: "offline test" }] }),
  })
  assert.equal(response.status, 200)
  assert.equal(calls[0].auth, `Bearer ${TEST_KEY}`)
  assert.equal(calls[0].method, "POST")
})

test("model discovery preserves the prior list on a non-auth HTTP error", async () => {
  const fetchImpl = fakeFetch({ "GET /v1/models": { status: 503, body: { error: "offline" } } })
  const plugin = await DlNewAuthPlugin({ fetchImpl })
  const previous = { known: { id: "known", name: "Known" } }
  const models = await plugin.provider.models({ models: previous }, { auth: { type: "api", key: TEST_KEY } })
  assert.deepEqual(models, previous)
})

test("model discovery marks a rejected key as expired", async () => {
  const fetchImpl = fakeFetch({ "GET /v1/models": { status: 401, body: { error: { code: "invalid_token" } } } })
  const plugin = await DlNewAuthPlugin({ fetchImpl })
  await assert.rejects(
    plugin.provider.models({ models: {} }, { auth: { type: "api", key: TEST_KEY } }),
    (error) => error?.signIn === "expired" && error.message.includes("HTTP 401"),
  )
})

test("free weekly plan quota and request log statistics remain separate", async () => {
  const calls = []
  const fetchImpl = fakeFetch({
    "GET /v1/me?week=1": { body: {
      login: "mock-user",
      plan: "free",
      week: {
        tokensPerWeek: 10_000_000,
        usedAtMix: 3_200_000,
        leftAtMix: 6_800_000,
        resetsAt: "2027-01-04T00:00:00.000Z",
      },
    } },
    "GET /v1/usage": { body: {
      plan: "free",
      totals: { requests: 7, realTokens: 3_300_000, countedTokens: 1_100_000 },
      models: [{ model: "deepseek/deepseek-v4.1-flash-1214", requests: 7 }],
    } },
  }, calls)
  const plugin = await DlNewAuthPlugin({ fetchImpl })
  const result = await plugin.auth.usage(async () => ({ type: "api", key: TEST_KEY }))
  const quota = result.windows.find((window) => window.name === "Weekly plan allowance")
  const stats = result.windows.find((window) => window.name === "Requests this week")
  assert.equal(result.plan, "Free")
  assert.deepEqual(quota, {
    name: "Weekly plan allowance",
    amount: 3_200_000,
    limit: 10_000_000,
    unit: "real tokens",
    used: 32,
    resetsAt: "2027-01-04T00:00:00.000Z",
  })
  assert.equal(stats.aside, true)
  assert.match(stats.display, /7 requests this week/)
  assert.match(stats.display, /3,300,000 real tokens/)
  assert.equal(calls.length, 2)
  assert.ok(calls.every((call) => call.auth === `Bearer ${TEST_KEY}`))
})

test("paid shared weekly budget is the routing quota and model bars are informational", async () => {
  const fetchImpl = fakeFetch({
    "GET /v1/me?week=1": { status: 403, body: { error: { code: "not_invited" } } },
    "GET /v1/usage": { body: {
      plan: "plus",
      resetsAt: "2027-01-04T00:00:00.000Z",
      budget: { usedUnits: 9, limitUnits: 20, left: 11, sharePct: 45 },
      budgetRates: { "deepseek/deepseek-v4.1-flash-1214": "1x" },
      models: [
        { model: "deepseek/deepseek-v4.1-flash-1214", name: "DeepSeek", realLimit: 300, usedAtPlanMix: 270 },
        { model: "moonshotai/kimi-k3.1-pro", name: "Kimi", realLimit: 100, usedAtPlanMix: 20 },
      ],
      totals: { requests: 2 },
    } },
  })
  const plugin = await DlNewAuthPlugin({ fetchImpl })
  const result = await plugin.auth.usage(async () => ({ type: "api", key: TEST_KEY }))
  assert.equal(result.plan, "Plus")
  const budget = result.windows.find((window) => window.name === "Weekly plan budget")
  assert.equal(budget.used, 45)
  assert.equal(budget.amount, 9)
  assert.equal(budget.limit, 20)
  assert.equal(budget.aside, undefined)
  const deepseek = result.windows.find((window) => window.model === "deepseek/deepseek-v4.1-flash-1214")
  assert.equal(deepseek.aside, true)
  const kimi = result.windows.find((window) => window.model === "moonshotai/kimi-k3.1-pro")
  assert.equal(kimi.aside, undefined)
  assert.equal(result.windows.find((window) => window.name === "Requests this week").aside, true)
  assert.equal(result.error, undefined)
})

test("usage reports unreachable, invalid, and rejected credentials distinctly", async (t) => {
  await t.test("network failure", async () => {
    const network = new Error("offline mock")
    const plugin = await DlNewAuthPlugin({ fetchImpl: fakeFetch({
      "GET /v1/me?week=1": network,
      "GET /v1/usage": network,
    }) })
    const result = await plugin.auth.usage(async () => ({ type: "api", key: TEST_KEY }))
    assert.equal(result.error, "Unable to reach dl.new usage endpoints")
    assert.deepEqual(result.windows, [])
  })

  await t.test("rejected key", async () => {
    const plugin = await DlNewAuthPlugin({ fetchImpl: fakeFetch({
      "GET /v1/me?week=1": { status: 401, body: { error: { code: "invalid_token" } } },
      "GET /v1/usage": { status: 401, body: { error: { code: "invalid_token" } } },
    }) })
    const result = await plugin.auth.usage(async () => ({ type: "api", key: TEST_KEY }))
    assert.equal(result.signIn, "expired")
    assert.match(result.error, /HTTP 401/)
  })

  await t.test("malformed successful response", async () => {
    const plugin = await DlNewAuthPlugin({ fetchImpl: fakeFetch({
      "GET /v1/me?week=1": { body: { plan: "free" } },
      "GET /v1/usage": { body: { plan: "free", totals: { requests: 1 } } },
    }) })
    const result = await plugin.auth.usage(async () => ({ type: "api", key: TEST_KEY }))
    assert.match(result.error, /request statistics but no weekly quota/)
    assert.equal(result.windows[0].aside, true)
  })
})

test("quota parsing does not invent a used value from a left value", async () => {
  const plugin = await DlNewAuthPlugin({ fetchImpl: fakeFetch({
    "GET /v1/me?week=1": { body: { plan: "free", week: { tokensPerWeek: 10, leftAtMix: 4 } } },
    "GET /v1/usage": { status: 404, body: { error: { code: "not_found" } } },
  }) })
  const result = await plugin.auth.usage(async () => ({ type: "api", key: TEST_KEY }))
  const quota = result.windows.find((window) => window.name === "Weekly plan allowance")
  assert.equal(quota.used, undefined)
  assert.equal(quota.amount, undefined)
  assert.equal(quota.display, "4 real tokens left this week")
})

test("MCP uses Streamable HTTP POST initialize, initialized notification, and tools/list", async () => {
  const calls = []
  const discovery = await discoverMcpTools({
    fetchImpl: fakeMcpFetch({ tools: KEY_MANAGEMENT_TOOLS, calls, sseList: true }),
    endpoint: "https://mock.invalid/mcp",
    key: "mcp_test_management",
  })
  assert.equal(discovery.protocolVersion, "2025-06-18")
  assert.equal(discovery.sessionId, "mcp-session-mock")
  assert.deepEqual(discovery.tools.map((tool) => tool.name), ["list_keys", "create_key", "revoke_key"])
  assert.deepEqual(calls.map((call) => call.method), ["initialize", "notifications/initialized", "tools/list"])
  assert.ok(calls.every((call) => call.auth === "Bearer mcp_test_management"))
  assert.ok(calls.every((call) => call.accept.includes("application/json") && call.accept.includes("text/event-stream")))
  assert.equal(calls[0].contentType, "application/json")
  assert.equal(calls[0].protocolVersion, "2025-06-18")
  assert.equal(calls[2].session, "mcp-session-mock")
  assert.equal(discovery.tools[0].inputSchema.additionalProperties, false)
})

test("MCP read-only inventory calls only the verified list_keys tool", async () => {
  const calls = []
  const result = await listManagedKeys({
    fetchImpl: fakeMcpFetch({
      tools: KEY_MANAGEMENT_TOOLS,
      calls,
      callResult: { structuredContent: { keys: [{ id: "key-1", label: "test" }] } },
    }),
    endpoint: "https://mock.invalid/mcp",
    key: "mcp_test_management",
  })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map((call) => call.method), ["initialize", "notifications/initialized", "tools/list", "tools/call"])
  assert.equal(calls.at(-1).params.name, "list_keys")
  assert.deepEqual(calls.at(-1).params.arguments, {})
})

test("remote key management refuses unadvertised names and does not mutate", async () => {
  const calls = []
  const result = await manageRemoteKey({
    operation: "create",
    toolName: "createKey",
    fetchImpl: fakeMcpFetch({ tools: [READ_ONLY_TOOL], calls }),
    endpoint: "https://mock.invalid/mcp",
    key: "mcp_test_management",
  })
  assert.equal(result.ok, false)
  assert.equal(result.code, "unsupported")
  assert.match(result.message, /does not advertise/)
  assert.deepEqual(calls.map((call) => call.method), ["initialize", "notifications/initialized", "tools/list"])
  assert.doesNotMatch(JSON.stringify(result), /mcp_test_management/)
})

test("M key and API key source precedence is explicit and masked", () => {
  const apiKey = "dl_sk_test_api_priority"
  const mcpKey = "mcp_test_management_priority"
  const apiOnly = credentialSources({ type: "api", key: apiKey })
  const mcpOnly = credentialSources({ type: "api", key: mcpKey, metadata: { credentialKind: "mcp-management" } })
  const both = credentialSources({ type: "api", key: apiKey, metadata: { mcpKey } })
  assert.equal(apiOnly.selected, "api")
  assert.equal(mcpOnly.selected, "mcp")
  assert.equal(both.selected, "api")
  assert.equal(both.apiKey, apiKey)
  assert.equal(both.mcpKey, mcpKey)
  assert.deepEqual(maskedCredentialSources({ type: "api", key: apiKey, metadata: { mcpKey } }), {
    selected: "api",
    apiKey: "dl_s…rity",
    mcpKey: "mcp_…rity",
  })
  assert.equal(maskApiKey("short"), "••••")
  assert.doesNotMatch(JSON.stringify(maskedCredentialSources({ type: "api", key: apiKey, metadata: { mcpKey } })), /dl_sk_test_api_priority|mcp_test_management_priority/)
})

test("M-only model listing uses read-only MCP inventory and API priority skips it", async () => {
  const mcpCalls = []
  const apiCalls = []
  const mcpFetch = fakeMcpFetch({ tools: [READ_ONLY_TOOL], calls: mcpCalls, callResult: { structuredContent: { keys: [] } } })
  const plugin = await DlNewAuthPlugin({ fetchImpl: async (input, init) => {
    const url = new URL(String(input))
    if (url.pathname === "/mcp") return mcpFetch(input, init)
    apiCalls.push({ method: init.method, path: url.pathname, auth: new Headers(init.headers).get("authorization") })
    return jsonResponse(200, { data: [{ id: "deepseek/deepseek-v4.1-flash-1214" }] })
  }, mcpEndpoint: "https://mock.invalid/mcp" })
  const previous = { old: { id: "old", name: "Old" } }
  const mcpOnlyModels = await plugin.provider.models({ models: previous }, { auth: { type: "api", key: "mcp_test_management", metadata: { credentialKind: "mcp-management" } } })
  assert.deepEqual(mcpOnlyModels, previous)
  assert.equal(mcpCalls.at(-1).params.name, "list_keys")
  const bothModels = await plugin.provider.models({ models: {} }, { auth: { type: "api", key: "dl_sk_test_api_priority", metadata: { mcpKey: "mcp_test_management" } } })
  assert.deepEqual(Object.keys(bothModels), ["deepseek/deepseek-v4.1-flash-1214"])
  assert.equal(mcpCalls.length, 4)
  assert.equal(apiCalls[0].auth, "Bearer dl_sk_test_api_priority")
})

test("M-key sign-in validates MCP without putting its value in the result error", async () => {
  const calls = []
  const plugin = await DlNewAuthPlugin({
    fetchImpl: fakeMcpFetch({ tools: [READ_ONLY_TOOL], calls }),
    mcpEndpoint: "https://mock.invalid/mcp",
  })
  const method = plugin.auth.methods.find((item) => item.keyless)
  assert.equal(method.prompts[0].type, "password")
  const result = await method.authorize({ mcpKey: "mcp_test_management" })
  assert.equal(result.type, "success")
  assert.equal(result.metadata.credentialKind, "mcp-management")
  assert.equal(calls.at(-1).method, "tools/list")
})

test("MCP selection and replacement keep local state unchanged on save failure", async () => {
  const mcpFetch = fakeMcpFetch({
    tools: [READ_ONLY_TOOL],
    callResult: { structuredContent: { keys: [{ id: "key-1", label: "test" }] } },
  })
  const failed = await selectApiKeyFromMcp({
    auth: { type: "api", key: "mcp_test_management", metadata: { credentialKind: "mcp-management" } },
    fetchImpl: mcpFetch,
    endpoint: "https://mock.invalid/mcp",
    select: (inventory) => inventory.structuredContent.keys[0].id,
    save: async () => { throw new Error("local mock failure") },
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, "local-save-failed")
  assert.equal(failed.localChanged, false)
  assert.doesNotMatch(JSON.stringify(failed), /mcp_test_management|dl_sk_test/)

  const managed = await applyManagedKey({
    operation: "rotate",
    toolName: "list_keys",
    fetchImpl: mcpFetch,
    endpoint: "https://mock.invalid/mcp",
    key: "mcp_test_management",
    extractKey: () => "dl_sk_test_next",
    save: async () => { throw new Error("local mock failure") },
  })
  assert.equal(managed.ok, false)
  assert.equal(managed.remoteChanged, true)
  assert.equal(managed.localChanged, false)
  assert.doesNotMatch(JSON.stringify(managed), /mcp_test_next|mcp_test_management/)
})

test("MCP connectivity errors are sanitized and never include a credential", async () => {
  const key = "mcp_test_secret_value"
  const fetchImpl = async () => new Response(JSON.stringify({ error: "denied" }), {
    status: 401,
    headers: { "content-type": "application/json" },
  })
  const result = await testMcpConnection({ fetchImpl, endpoint: "https://mock.invalid/mcp", key })
  assert.equal(result.ok, false)
  assert.match(result.error, /HTTP 401/)
  assert.doesNotMatch(JSON.stringify(result), /mcp_test_secret_value/)
})

test("MCP retries one transient HTTP failure and never retries unauthorized", async () => {
  let transientCalls = 0
  const transient = await mcpRequest({
    fetchImpl: async () => {
      transientCalls++
      if (transientCalls === 1) return new Response("busy", { status: 503 })
      return mcpResponse({ jsonrpc: "2.0", id: 1, result: { ok: true } })
    },
    endpoint: "https://mock.invalid/mcp",
    key: "mcp_test_management",
    method: "initialize",
    id: 1,
    timeoutMs: 100,
  })
  assert.equal(transient.result.ok, true)
  assert.equal(transientCalls, 2)

  let unauthorizedCalls = 0
  await assert.rejects(mcpRequest({
    fetchImpl: async () => {
      unauthorizedCalls++
      return new Response("denied", { status: 401 })
    },
    endpoint: "https://mock.invalid/mcp",
    key: "mcp_test_management",
    method: "initialize",
    id: 1,
    timeoutMs: 100,
  }), (error) => error?.code === "unauthorized")
  assert.equal(unauthorizedCalls, 1)
})

test("package metadata includes the original non-official vector icon", () => {
  const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"))
  const icon = readFileSync(new URL("./assets/dl-new-icon.svg", import.meta.url), "utf8")
  assert.equal(pkg.version, "0.2.0")
  assert.match(pkg.magpie.icon, /^data:image\/svg\+xml;base64,/)
  assert.match(icon, /<svg/)
  assert.match(icon, /stroke=/)
  assert.equal(Buffer.from(pkg.magpie.icon.split(",")[1], "base64").toString("utf8"), icon.trim())
})
