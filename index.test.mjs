import test from "node:test"
import assert from "node:assert/strict"
import { DlNewAuthPlugin } from "./index.mjs"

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

test("config declares the minimal OpenAI-compatible provider", async () => {
  const plugin = await DlNewAuthPlugin({ fetchImpl: async () => { throw new Error("network is forbidden in this test") } })
  const config = {}
  await plugin.config(config)
  assert.deepEqual(config.provider["dl-new"], {
    name: "dl.new",
    npm: "@ai-sdk/openai-compatible",
    api: "https://api.dl.new/v1",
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
