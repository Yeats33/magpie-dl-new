# dl.new Magpie provider plugin

这是一个给 [Magpie](https://github.com/yetone/magpie) 和 OpenCode v1 provider plugin API 使用的 dl.new provider package。它只实现公开的 OpenAI-compatible 路径和只读额度查询，不包含真实模型调用，不会自动领取奖励，也不会安装到生产 Magpie。

## 已核实的接口

实现依据以下公开资料和源码交叉核对。未在这些资料中出现的行为没有写进插件。

- dl.new 的官方 Keys 页面声明 OpenAI-compatible base URL 为 `https://api.dl.new/v1`。
- dl.new Free 页面给出了 Bearer API key 调用 `/v1/chat/completions` 的公开示例。
- dl.new 官方 Zed 页面说明带 key 的 `GET /v1/models` 返回该 key 可以使用的模型列表。
- dl.new 官方 installer 源码的 [usage.ts](https://github.com/directionally-local/installer/blob/main/src/laptop/usage.ts) 说明 `GET /v1/me?week=1` 返回周额度的 `week`，`GET /v1/usage` 返回计划用量快照。installer 的 [app.ts](https://github.com/directionally-local/installer/blob/main/services/free/src/app.ts) 进一步确认 `/v1/usage` 的 `models`、`budget`、`totals` 字段。
- Magpie 的[插件文档](https://usemagpie.ai/docs/plugins)和 [host.js](https://github.com/yetone/magpie/blob/main/internal/plugin/host.js) 定义了 `config`、`auth.methods`、`auth.loader`、`provider.models` 和 Magpie 专用的 `auth.usage`。

## Package 结构和 API

最小 package 由以下文件组成。

- `package.json` 声明 ESM、OpenCode v1 的 `main`、OpenCode 2 的 `exports["."]` 和 `@ai-sdk/openai-compatible` 兼容 provider
- `index.mjs` 实现 provider，`opencode.mjs` 是 OpenCode v1 与 Magpie 的入口，provider id 为 `dl-new`
- `opencode2.mjs` 使用 Magpie 社区公开的 v1-to-v2 adapter，保留 OpenCode 2 的加载兼容性。该 adapter 不增加额度或网页能力
- `index.test.mjs` 只使用离线 mock，不访问 dl.new，不执行模型请求

provider 的默认配置是 `https://api.dl.new/v1` 和空模型表。登录后 `provider.models` 调用 `GET /v1/models`，逐项保留模型 id 和名称。模型请求由 loader 设置 `Authorization: Bearer <key>`，请求体、流式响应和其他 OpenAI-compatible 字段交给上游处理。

## 额度和请求统计

插件按公开返回字段区分三类信息。

1. Free 或能从 `/v1/me?week=1` 读取周额度时，`week.tokensPerWeek`、`week.usedAtMix` 和 `week.resetsAt` 形成 Magpie 的 `Weekly plan allowance` 窗口。
2. 付费计划的 `/v1/usage` 若有 `budget.usedUnits`、`budget.limitUnits` 或 `budget.sharePct`，它们形成真正用于路由的 `Weekly plan budget` 窗口。模型的 `realLimit` 和 `usedAtPlanMix` 作为明细显示。共享预算下的模型明细标为 `aside`，不会被误当成互相独立的可用额度。没有共享 budget 时，模型明细可作为独立额度窗口。
3. `/v1/usage` 的 `totals.requests`、`totals.realTokens`、`totals.countedTokens` 和模型 `requests` 只形成 `aside` 的 `Requests this week` 说明项，不参与路由，也不被当作周计划额度。

插件不会用 `limit - left`、缺失字段或请求数猜测额度。没有可读的额度时会明确返回错误。网络失败、JSON 无效、HTTP 401 和其他 HTTP 错误分别保留不同提示。HTTP 401 会返回 `signIn: "expired"`。当 `/v1/me?week=1` 对付费账户返回 `403 not_invited`，只要 `/v1/usage` 给出了可读额度，插件仍使用后者。

当前插件不读取网页 session、cookie、GitHub OAuth、账单页面或生产配置。使用 API key 只能读到 dl.new 为该 key 暴露的公开 API 结果。OpenCode 2 的 adapter 仅转换相同的 v1 provider hooks，Magpie 专用 `auth.usage` 仍只在 Magpie 中生效。

## 离线验收

需要 Node.js 20 或更高版本。仓库中没有需要安装的运行时依赖。

```sh
npm test
```

测试覆盖模型列表、Bearer 认证、OpenAI-compatible 请求转发、Free 周额度、付费共享周额度、请求日志统计、缺失字段不推导、非 2xx、401、网络失败和非法 JSON。

## 安装和生产安装前验收

本仓库只完成代码和离线验收。不要在开发机上把插件安装到生产 Magpie。生产验收应在隔离的测试 Magpie 配置目录中执行，并使用专门的、可撤销的 dl.new 测试 key。

在测试实例中，安装和登录命令遵循 Magpie 官方插件文档。

```sh
magpie plugin add /path/to/magpie-dl-new
magpie plugin login dl-new
```

验收清单如下。

1. 插件能加载，provider id 为 `dl-new`，并且没有覆盖用户在 `plugins.json` 中已有的 provider 配置。
2. 登录使用测试 key。模型列表只出现 `GET /v1/models` 返回的模型。
3. 使用一个小的、非敏感的测试请求确认上游收到 Bearer key，确认流式和非流式 OpenAI-compatible 响应均能回到 agent。
4. 在 Magpie quota 页面核对 `Weekly plan budget` 或 `Weekly plan allowance` 与 dl.new 页面显示。`Requests this week` 是说明项，不应被当作可路由额度。
5. 验证错误 key 显示 expired，并确认插件没有输出 key。
6. 验收结束后撤销测试 key，并在测试配置中移除插件。

## 从现有 dl-new custom provider 迁移

现有 custom provider 可以继续保留作为回滚路径。该插件使用相同的 provider id `dl-new`、相同的 OpenAI-compatible base URL 和相同的 API key 形状，因此迁移重点是账号和模型选择，而不是改写模型 id。

建议按以下顺序操作。

1. 记录现有 custom provider 的模型选择、路由组、fallback 和是否有额外 headers。
2. 在隔离的 Magpie 配置中安装插件并登录测试 key，不要先删除 custom provider。
3. 对比模型列表和额度窗口。插件只声明公开 API 返回的模型，不复制 custom provider 手工写入的未知模型元数据。
4. 验证通过后，在生产 Magpie 中停用或删除旧 custom provider，再启用插件 provider。保留之前的配置备份，直到一次完整工作日验证完成。

限制如下。插件读取的是 dl.new API key 的公开 API 视图，不能读取 custom provider 可能配置的网页 session、额外 header 或私有额度接口。插件没有实现 Anthropic-compatible `/anthropic` 线路、OAuth 登录、网页操作、自动升级、自动 check-in 或模型成本表。Magpie 当前 API 对 loader 的请求转发和 `auth.usage` 额度卡有明确支持，独立的供应商网页、请求明细图和自定义页面没有必要的 provider hook，因此请求统计只作为 `aside` 说明项呈现。

## 回滚

回滚优先使用 Magpie 的配置备份。停用或移除 `dl-new` 插件后，恢复原 custom provider 的模型和路由选择。若插件 provider 与旧 custom provider 使用同一个 id，先恢复 custom provider，再确认 agent 的模型引用仍指向预期 provider。撤销仅用于验收的 API key，不要在日志、issue 或 README 中粘贴任何真实 key。

## 公开来源

- [Magpie plugin documentation](https://usemagpie.ai/docs/plugins)
- [Magpie plugin host usage contract](https://github.com/yetone/magpie/blob/main/internal/plugin/host.js)
- [dl.new Keys](https://dl.new/keys)
- [dl.new Free API example](https://dl.new/free)
- [dl.new Zed setup](https://dl.new/zed)
- [directionally-local/installer usage parser](https://github.com/directionally-local/installer/blob/main/src/laptop/usage.ts)
- [directionally-local/installer API routes](https://github.com/directionally-local/installer/blob/main/services/free/src/app.ts)
- [Magpie community OpenCode 2 adapter source](https://github.com/magpie-community/plugins/blob/main/scripts/opencode2.mjs)
