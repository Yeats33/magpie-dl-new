import {
  MCP_ENDPOINT,
  MCP_READ_ONLY_KEY_TOOL,
  discoverMcpTools,
  listManagedKeys,
  safeMcpMessage,
} from "./mcp.mjs"

const PROVIDER = "dl-new"
const PROVIDER_NAME = "dl.new"
const BASE = "https://api.dl.new/v1"
const OPENAI_COMPATIBLE = "@ai-sdk/openai-compatible"
const REQUEST_TIMEOUT_MS = 10000
const SHARED_BUDGET_MODELS = new Set([
  "deepseek/deepseek-v4.1-flash-1017",
  "deepseek/deepseek-v4.1-flash-1214",
  "tencent/hy4-flash",
  "tencent/hy4.1-flash",
  "z-ai/glm-5.3-flash",
])

const isRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value)
const record = (value) => (isRecord(value) ? value : {})
const nonNegativeNumber = (value) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined
const nonEmptyString = (value) => (typeof value === "string" && value.trim() ? value.trim() : undefined)

export const DL_NEW_PROVIDER_ID = PROVIDER
export const DL_NEW_PROVIDER_NAME = PROVIDER_NAME
export const DL_NEW_API_BASE = BASE
export const DL_NEW_MCP_ENDPOINT = MCP_ENDPOINT

/** Return a display-safe key fingerprint. The key itself is never returned. */
export function maskApiKey(value) {
  const key = nonEmptyString(value)
  if (!key) return ""
  if (key.length <= 8) return "••••"
  return `${key.slice(0, 4)}…${key.slice(-4)}`
}

function dateValue(value) {
  if (value === undefined || value === null || value === "") return undefined
  const date = new Date(typeof value === "number" && value < 1e11 ? value * 1000 : value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function percent(used, limit) {
  if (used === undefined || limit === undefined || limit <= 0) return undefined
  return (used / limit) * 100
}

function signInExpired(message) {
  return Object.assign(new Error(message), { signIn: "expired" })
}

function authKey(auth) {
  return credentialSources(auth).apiKey
}

function metadataOf(auth) {
  return isRecord(auth?.metadata) ? auth.metadata : {}
}

/**
 * Resolve the two supported credential slots without exposing their values.
 * v0.1.0's plain `auth.key` remains an explicit API key for migration.
 */
export function credentialSources(auth) {
  if (!isRecord(auth)) return { selected: undefined, apiKey: undefined, mcpKey: undefined, apiKeyMask: "", mcpKeyMask: "" }
  const metadata = metadataOf(auth)
  const kind = nonEmptyString(auth.credentialKind) ?? nonEmptyString(metadata.credentialKind) ??
    nonEmptyString(metadata.kind) ?? (auth.type === "mcp" ? "mcp-management" : undefined)
  const mcpKey = nonEmptyString(auth.mcpKey) ?? nonEmptyString(auth.managementKey) ??
    nonEmptyString(metadata.mcpKey) ?? nonEmptyString(metadata.managementKey) ??
    (kind === "mcp-management" || kind === "mcp" ? nonEmptyString(auth.key) : undefined)
  const apiKey = nonEmptyString(auth.apiKey) ?? nonEmptyString(metadata.apiKey) ??
    (kind === "mcp-management" || kind === "mcp" ? undefined : nonEmptyString(auth.key))
  return {
    selected: apiKey ? "api" : mcpKey ? "mcp" : undefined,
    apiKey,
    mcpKey,
    apiKeyMask: maskApiKey(apiKey),
    mcpKeyMask: maskApiKey(mcpKey),
  }
}

export function maskedCredentialSources(auth) {
  const sources = credentialSources(auth)
  return {
    selected: sources.selected,
    apiKey: sources.apiKeyMask,
    mcpKey: sources.mcpKeyMask,
  }
}

/**
 * Read the verified inventory tool and let the host choose a returned API key.
 * The selector is mandatory because the MCP response schema is vendor-owned.
 * No response field is guessed and no local value changes before save works.
 */
export async function selectApiKeyFromMcp({
  auth,
  fetchImpl = globalThis.fetch,
  endpoint = MCP_ENDPOINT,
  signal,
  timeoutMs,
  select,
  save,
} = {}) {
  const sources = credentialSources(auth)
  if (sources.apiKey) return { ok: true, source: "api", localChanged: false, masked: maskApiKey(sources.apiKey) }
  if (!sources.mcpKey) return { ok: false, code: "missing-key", message: "An MCP management key is required", localChanged: false }
  const inventory = await listManagedKeys({ fetchImpl, endpoint, key: sources.mcpKey, signal, timeoutMs })
  if (!inventory.ok) return { ...inventory, localChanged: false }
  let selected
  try {
    selected = typeof select === "function" ? nonEmptyString(select(inventory.result)) : undefined
  } catch {
    selected = undefined
  }
  if (!selected) return { ok: false, code: "selection-required", message: "Select an API key from the read-only MCP inventory", localChanged: false }
  if (typeof save !== "function") return { ok: false, code: "local-save-unavailable", message: "Magpie local key storage is unavailable", localChanged: false }
  try {
    await save({
      type: "api",
      key: selected,
      metadata: { credentialKind: "api", mcpKey: sources.mcpKey },
    })
    return { ok: true, source: "mcp-inventory", localChanged: true, masked: maskApiKey(selected) }
  } catch {
    return { ok: false, code: "local-save-failed", message: "Magpie could not save the selected API key; the previous local key was kept", localChanged: false }
  }
}

function authHeaders(key, extra = {}) {
  return {
    accept: "application/json",
    ...extra,
    authorization: `Bearer ${key}`,
  }
}

async function getJson(fetcher, path, key) {
  let response
  try {
    response = await fetcher(`${BASE}${path}`, {
      method: "GET",
      headers: authHeaders(key),
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    return { error }
  }

  let body
  try {
    body = await response.json()
  } catch (error) {
    return { response, parseError: error }
  }
  return { response, body }
}

function responseError(result) {
  if (result?.response?.status === 401) return "unauthorized"
  if (result?.response && !result.response.ok) return `http-${result.response.status}`
  if (result?.parseError) return "invalid-json"
  if (result?.error) return "network"
  return undefined
}

function modelName(remote) {
  return nonEmptyString(remote?.name) ?? nonEmptyString(remote?.id)
}

function modelDefinition(id, remote, previous) {
  const old = isRecord(previous?.[id]) ? previous[id] : {}
  const profile = isRecord(remote?.metadata) ? remote.metadata : {}
  const family = nonEmptyString(remote?.family) ?? nonEmptyString(remote?.model_family) ??
    nonEmptyString(profile.family) ?? nonEmptyString(id.split("/")[0]) ?? "dl.new"
  const modalities = isRecord(remote?.modalities)
    ? remote.modalities
    : Array.isArray(remote?.modalities) ? { input: remote.modalities, output: ["text"] } : { input: ["text"], output: ["text"] }
  const remoteLimit = isRecord(remote?.limit) ? remote.limit : {}
  const limit = {}
  const context = nonNegativeNumber(remoteLimit.context) ?? nonNegativeNumber(remote?.context_window) ??
    nonNegativeNumber(remote?.contextWindow)
  const output = nonNegativeNumber(remoteLimit.output) ?? nonNegativeNumber(remote?.max_output_tokens) ??
    nonNegativeNumber(remote?.maxOutputTokens)
  if (context !== undefined) limit.context = context
  if (output !== undefined) limit.output = output
  return {
    ...old,
    id,
    name: modelName({ ...remote, id }) ?? id,
    family,
    reasoning: remote?.reasoning === true,
    tool_call: remote?.tool_call !== false,
    modalities,
    ...(Object.keys(limit).length ? { limit } : {}),
    status: nonEmptyString(remote?.status) ?? "active",
    api: {
      id,
      url: BASE,
      npm: OPENAI_COMPATIBLE,
    },
  }
}

function validModelRows(body) {
  if (!isRecord(body) || !Array.isArray(body.data)) return undefined
  if (body.data.some((model) => !nonEmptyString(model?.id))) return undefined
  return body.data
}

function modelMap(body, previous) {
  const rows = validModelRows(body)
  if (!rows) throw new Error("dl.new returned an invalid model list")
  return Object.fromEntries(rows.map((model) => {
    const id = nonEmptyString(model.id)
    return [id, modelDefinition(id, model, previous)]
  }))
}

function sharedBudgetModel(id, budgetRates) {
  const rates = record(budgetRates)
  if (Object.keys(rates).length > 0) return Object.prototype.hasOwnProperty.call(rates, id)
  return SHARED_BUDGET_MODELS.has(id)
}

function quotaWindow({ name, used, usedPercent, limit, unit, resetsAt, model, pool, aside = false, display }) {
  const window = { name }
  if (used !== undefined) window.amount = used
  if (limit !== undefined) window.limit = limit
  if (unit) window.unit = unit
  const share = usedPercent ?? percent(used, limit)
  if (share !== undefined) window.used = share
  if (resetsAt) window.resetsAt = resetsAt
  if (model) window.model = model
  if (pool) window.pool = pool
  if (aside) window.aside = true
  if (display) window.display = display
  return window
}

function planLabel(value) {
  const label = nonEmptyString(value)
  if (!label) return undefined
  if (label === "none" || label === "free") return "Free"
  if (label === "pro") return "dl Pro"
  return label[0].toUpperCase() + label.slice(1)
}

function formatCount(value) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value)
}

function requestStatsWindow(usage) {
  const totals = record(usage?.totals)
  const rows = Array.isArray(usage?.models) ? usage.models : []
  const hasTotalRequests = Object.prototype.hasOwnProperty.call(totals, "requests")
  const modelRequests = rows
    .map((row) => nonNegativeNumber(record(row).requests))
    .filter((value) => value !== undefined)
  if (!hasTotalRequests && modelRequests.length === 0) return undefined

  const requests = hasTotalRequests ? nonNegativeNumber(totals.requests) : modelRequests.reduce((sum, value) => sum + value, 0)
  if (requests === undefined) return undefined
  const details = [`${formatCount(requests)} request${requests === 1 ? "" : "s"} this week`]
  const realTokens = nonNegativeNumber(totals.realTokens)
  if (realTokens !== undefined) details.push(`${formatCount(realTokens)} real tokens`)
  const countedTokens = nonNegativeNumber(totals.countedTokens)
  if (countedTokens !== undefined) details.push(`${formatCount(countedTokens)} counted tokens`)
  return {
    name: "Requests this week",
    display: details.join(" · "),
    aside: true,
  }
}

function paidQuotaWindows(usage) {
  const rows = Array.isArray(usage?.models) ? usage.models : []
  const resetsAt = dateValue(usage?.resetsAt)
  const budget = record(usage?.budget)
  const budgetUsed = nonNegativeNumber(budget.usedUnits)
  const budgetLimit = nonNegativeNumber(budget.limitUnits)
  const budgetShare = nonNegativeNumber(budget.sharePct) ??
    (nonNegativeNumber(budget.usedShare) === undefined ? undefined : nonNegativeNumber(budget.usedShare) * 100)
  const hasBudget = budgetLimit !== undefined && budgetLimit > 0 && (budgetUsed !== undefined || budgetShare !== undefined)
  const windows = []

  if (hasBudget) {
    windows.push(quotaWindow({
      name: "Weekly plan budget",
      used: budgetUsed,
      usedPercent: budgetUsed === undefined ? budgetShare : undefined,
      limit: budgetLimit,
      unit: "budget units",
      resetsAt,
      pool: "dl.new weekly budget",
      display: nonNegativeNumber(budget.left) === undefined
        ? undefined
        : `${formatCount(budget.left)} budget units left this week`,
    }))
  }

  for (const raw of rows) {
    const row = record(raw)
    const id = nonEmptyString(row.model)
    if (!id) continue
    const realLimit = nonNegativeNumber(row.realLimit)
    const usedAtPlanMix = nonNegativeNumber(row.usedAtPlanMix)
    if (realLimit === undefined && usedAtPlanMix === undefined) continue
    const isShared = sharedBudgetModel(id, usage?.budgetRates)
    windows.push(quotaWindow({
      name: nonEmptyString(row.name) ?? id,
      used: usedAtPlanMix,
      limit: realLimit,
      unit: "real tokens",
      resetsAt,
      model: id,
      pool: isShared && hasBudget ? "dl.new weekly budget" : undefined,
      // A shared budget is the routing signal. Per-model bars are useful detail and do not
      // independently claim a quota that the service says is shared by several models.
      aside: realLimit === undefined || (isShared && hasBudget),
    }))
  }
  return windows
}

function freeQuotaWindow(me) {
  const week = record(me?.week)
  const limit = nonNegativeNumber(week.tokensPerWeek)
  const used = nonNegativeNumber(week.usedAtMix)
  const left = nonNegativeNumber(week.leftAtMix)
  const resetsAt = dateValue(week.resetsAt)
  if (limit === undefined && used === undefined) return undefined
  if (limit === undefined || limit === 0) {
    return quotaWindow({
      name: "Weekly plan allowance",
      unit: "real tokens",
      resetsAt,
      aside: true,
      display: left === undefined ? undefined : `${formatCount(left)} real tokens left this week`,
    })
  }
  return quotaWindow({
    name: "Weekly plan allowance",
    used,
    limit,
    unit: "real tokens",
    resetsAt,
    display: used === undefined && left !== undefined ? `${formatCount(left)} real tokens left this week` : undefined,
  })
}

function usagePlan(usage, me) {
  return planLabel(usage?.plan) ?? planLabel(me?.plan)
}

function buildUsageResult({ meResult, usageResponse }) {
  const me = isRecord(meResult?.body) ? meResult.body : {}
  const usage = isRecord(usageResponse?.body) ? usageResponse.body : {}
  const plan = usagePlan(usage, me)
  const meError = responseError(meResult)
  const usageError = responseError(usageResponse)

  if (meError === "unauthorized" || usageError === "unauthorized") {
    return {
      ...(plan ? { plan } : {}),
      error: "dl.new rejected the API key (HTTP 401)",
      signIn: "expired",
      windows: [],
    }
  }

  const windows = []
  const paidWindows = paidQuotaWindows(usage)
  if (paidWindows.length > 0) windows.push(...paidWindows)
  if (paidWindows.length === 0) {
    const freeWindow = freeQuotaWindow(me)
    if (freeWindow) windows.push(freeWindow)
  }
  const requests = requestStatsWindow(usage)
  if (requests) windows.push(requests)

  const hasQuota = windows.some((window) => window.aside !== true)
  if (hasQuota) return { ...(plan ? { plan } : {}), windows }

  const successfulRead = [meResult, usageResponse].some((result) => result?.response?.ok && isRecord(result.body))
  if (!successfulRead) {
    if (meError === "network" && usageError === "network") {
      return { error: "Unable to reach dl.new usage endpoints", windows: [] }
    }
    if (meError === "invalid-json" || usageError === "invalid-json") {
      return { error: "dl.new returned invalid usage JSON", windows: [] }
    }
    const status = meResult?.response?.status ?? usageResponse?.response?.status
    return {
      error: status ? `dl.new usage unavailable (HTTP ${status})` : "Unable to read dl.new usage",
      windows: [],
    }
  }

  if (windows.length > 0) {
    return {
      ...(plan ? { plan } : {}),
      error: "dl.new returned request statistics but no weekly quota fields",
      windows,
    }
  }

  return {
    ...(plan ? { plan } : {}),
    error: "dl.new did not return a readable weekly quota",
    windows: [],
  }
}

export async function testMcpConnection({ fetchImpl = globalThis.fetch, key, endpoint = MCP_ENDPOINT, signal, timeoutMs } = {}) {
  try {
    const discovery = await discoverMcpTools({ fetchImpl, key, endpoint, signal, timeoutMs })
    return {
      ok: true,
      protocolVersion: discovery.protocolVersion,
      tools: discovery.tools.map((tool) => tool.name),
    }
  } catch (error) {
    return { ok: false, error: safeMcpMessage(error) }
  }
}

function createPlugin({ fetchImpl = globalThis.fetch, magpie, mcpEndpoint = MCP_ENDPOINT, mcpTimeoutMs } = {}) {
  const send = (input, init) => fetchImpl(input, init)
  const mcpTest = (key, signal) => testMcpConnection({
    fetchImpl: send,
    key,
    endpoint: mcpEndpoint,
    signal,
    timeoutMs: mcpTimeoutMs,
  })
  const mcpInventory = (key, signal) => listManagedKeys({
    fetchImpl: send,
    key,
    endpoint: mcpEndpoint,
    signal,
    timeoutMs: mcpTimeoutMs,
  })
  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        description: "OpenAI-compatible models and Streamable HTTP MCP tools for coding agents.",
        npm: OPENAI_COMPATIBLE,
        api: BASE,
        website: "https://dl.new",
        keysUrl: "https://dl.new/keys",
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [
        { type: "api", label: "dl.new API key", placeholder: "dl_sk_…" },
        {
          type: "api",
          keyless: true,
          label: "dl.new MCP management key",
          prompts: [{ type: "password", key: "mcpKey", message: "MCP management key", placeholder: "M key" }],
          async authorize(inputs = {}, { signal } = {}) {
            const mcpKey = nonEmptyString(inputs.mcpKey)
            if (!mcpKey) return { type: "failed", error: "Enter an MCP management key" }
            const result = await mcpTest(mcpKey, signal)
            if (!result.ok) return { type: "failed", error: result.error }
            return {
              type: "success",
              key: mcpKey,
              metadata: { credentialKind: "mcp-management" },
            }
          },
        },
      ],
      keysUrl: "https://dl.new/keys",

      async loader(getAuth) {
        const sources = credentialSources(await getAuth())
        const key = sources.apiKey
        if (!key) {
          if (sources.mcpKey) {
            return {
              baseURL: BASE,
              async fetch() {
                throw new Error("dl.new MCP management key cannot be used for model requests; select an API key")
              },
            }
          }
          return {}
        }
        return {
          baseURL: BASE,
          apiKey: key,
          async fetch(input, init) {
            const headers = new Headers(input?.headers)
            for (const [name, value] of new Headers(init?.headers)) headers.set(name, value)
            headers.set("authorization", `Bearer ${key}`)
            return send(input, { ...init, headers })
          },
        }
      },

      async usage(getAuth) {
        const sources = credentialSources(await getAuth())
        const key = sources.apiKey
        if (!key) {
          if (sources.mcpKey) return { error: "An API key is required for dl.new model usage; the MCP key is management-only", windows: [] }
          return { error: "Sign in to dl.new to read usage", windows: [] }
        }
        const [meResult, usageResult] = await Promise.all([
          getJson(send, "/me?week=1", key),
          getJson(send, "/usage", key),
        ])
        const result = buildUsageResult({ meResult, usageResponse: usageResult })
        if (magpie?.cardActions) {
          result.actions = [{
            id: "test-mcp-connection",
            label: "Test MCP connection",
            labels: { zh: "测试 MCP 连接" },
          }]
        }
        return result
      },

      async action(getAuth, _provider, { id, signal } = {}) {
        if (id !== "test-mcp-connection") return { message: "Unsupported dl.new account action" }
        const sources = credentialSources(await getAuth())
        const key = sources.apiKey ?? sources.mcpKey
        if (!key) return { message: "Sign in to dl.new before testing MCP" }
        const result = await mcpTest(key, signal)
        if (!result.ok) return { message: result.error }
        return { message: `dl.new MCP is reachable (${result.tools.length} tools)` }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const sources = credentialSources(auth)
        const key = sources.apiKey
        const previous = isRecord(provider?.models) ? provider.models : {}
        if (!key) {
          if (!sources.mcpKey) return previous
          const inventory = await mcpInventory(sources.mcpKey)
          if (!inventory.ok && inventory.code === "unauthorized") throw signInExpired("dl.new MCP rejected the management key (HTTP 401)")
          // The verified read-only inventory result is intentionally kept in
          // memory. Its key object schema has not been verified, so no key is
          // guessed, selected, or copied into the provider automatically.
          return previous
        }
        const result = await getJson(send, "/models", key)
        if (result.error) {
          if (result.response?.status === 401) throw signInExpired("dl.new rejected the API key (HTTP 401)")
          return previous
        }
        if (result.response && !result.response.ok) {
          if (result.response.status === 401) throw signInExpired("dl.new rejected the API key (HTTP 401)")
          return previous
        }
        return modelMap(result.body, previous)
      },
    },
  }
}

export const DlNewAuthPlugin = async (input = {}) =>
  createPlugin({
    fetchImpl: input.fetchImpl ?? globalThis.fetch,
    magpie: input.magpie,
    mcpEndpoint: input.mcpEndpoint ?? MCP_ENDPOINT,
    mcpTimeoutMs: input.mcpTimeoutMs,
  })

export {
  McpError,
  MCP_READ_ONLY_KEY_TOOL,
  mcpRequest,
  initializeMcp,
  discoverMcpTools,
  callMcpTool,
  listManagedKeys,
  manageRemoteKey,
  applyManagedKey,
  safeMcpMessage,
} from "./mcp.mjs"
