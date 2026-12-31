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
  if (!isRecord(auth) || auth.type !== "api") return undefined
  const key = nonEmptyString(auth.key)
  return key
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
  return {
    ...old,
    id,
    name: modelName({ ...remote, id }) ?? id,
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

function createPlugin({ fetchImpl = globalThis.fetch, magpie } = {}) {
  const send = (input, init) => fetchImpl(input, init)
  return {
    config: async (config) => {
      config.provider ??= {}
      config.provider[PROVIDER] ??= {
        name: PROVIDER_NAME,
        npm: OPENAI_COMPATIBLE,
        api: BASE,
        models: {},
      }
    },

    auth: {
      provider: PROVIDER,
      methods: [{ type: "api", label: "dl.new API key", placeholder: "dl_sk_…" }],

      async loader(getAuth) {
        const key = authKey(await getAuth())
        if (!key) return {}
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
        const key = authKey(await getAuth())
        if (!key) return { error: "Sign in to dl.new to read usage", windows: [] }
        const [meResult, usageResult] = await Promise.all([
          getJson(send, "/me?week=1", key),
          getJson(send, "/usage", key),
        ])
        return buildUsageResult({ meResult, usageResponse: usageResult })
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const key = authKey(auth)
        const previous = isRecord(provider?.models) ? provider.models : {}
        if (!key) return previous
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
  createPlugin({ fetchImpl: input.fetchImpl ?? globalThis.fetch, magpie: input.magpie })
