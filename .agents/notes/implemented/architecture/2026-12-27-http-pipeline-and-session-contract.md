# Agent Note: 统一 HTTP 传输协调层与公开会话契约

Status: implemented

## Problem

原 HTTP 实现把 401 恢复与 5xx 重试放在 response 拦截器里递归调用 `instance.request`，并为支持写请求重放叠加了影子 `new Axios()` 实例、`isShallowCopy`、`WeakMap`、`REQUEST_ID`、6 个 `config.__*` 私有字段以及反向侵入 `createDedupeAdapter` 的回调钩子。这导致「未配置 `authReplayPolicy`」与「配置 `authReplayPolicy: {}`」走两套完全不同的执行路径，安全读请求重放和 5xx 重试都会双倍执行用户拦截器（如 `res => res.data` 直接失效）。同时 `fzkit/session` 通过挂载在 `getCredential` 上的隐藏 `Symbol.for` 属性向适配器传递状态与错误分类，外部装饰器或 `Proxy` 会静默丢失能力；根入口 `fzkit` 也强依赖可选 peer `axios` 且缺少配套类型导出。

## Decision

1. **单一传输协调层（`createHttpClient` 与 `attachAxiosSession` 共享）**：鉴权注入、动态头刷新、同源校验（`matchesService` 委托给零 Axios 依赖的 `matchesServiceOrigin`）、鉴权恢复重放（单条请求内最多 1 次，独立于 `retryPolicy.maxRetries`）、可取消退避等待（`waitWithCancel`）以及单次 `transformResponse` 接管统一下沉到用户 request 拦截器与 `transformRequest` 之后、纯 `dedupe` 与底层 adapter 之前。删除影子 `new Axios()`、`isShallowCopy`、`WeakMap`、`REQUEST_ID` 及全部 `__*` 私有字段。SSE（`http.sse()` 与独立 `createSseClient`）复用同一 `matchesServiceOrigin`，确保跨协议同源凭据边界一致。
2. **纯职责 `dedupe`**：移除 `captureGuard`、`onInvalidReplay` 与 `replayGuard`，上下文（`authFingerprint` 与 `providerHeaders` 快照）经参数显式传入 `DedupeDispatch` 与 `DedupeManager.getKey`。
3. **公开一等 `Credential` 契约**：删除 `credential-read.ts` 与全部 `Symbol.for` 属性。`Credential` 公开 `readonly active: boolean` 与 `assertActive(): void`；新增 `CredentialError`（`code: 'cleared' | 'recursive' | 'foreign-snapshot' | 'expired' | 'refresh-failed'`，原始错误置于 `cause`）与 `isCredentialError`。`store.read()` 异常原样抛出以便 `createHttpClient` 归类为 `'request'`；自定义 `Credential` 在 `recover()` 中抛出的非状态类异常经 `onRefreshError` 兜底归类为 `'refresh'`。
4. **`attachAxiosSession` 生产级配置对齐**：导出 `AttachAxiosSessionOptions`，开放 `accessTokenHeaderName`、`accessTokenPrefix`、`unauthorizedStatusCode`、`skipRefreshUrls`、`authReplayPolicy` 与 `shouldRefreshByResponse`。
5. **零 Axios 根门面与工程护栏**：根入口 `fzkit` 聚合导出 `fzkit/session`（含 `Session<T>`）与 `fzkit/sse`（含 `SseFetch`、`SseBodyInit`、`SseHeadersInit`、`SseCredentials` 等辅助类型），`createHttpClient` 统一由 `fzkit/http-client` 提供。声明 `engines: { "node": ">=20" }`，以 `oxlint` 替换重复 `tsc` 的 `lint` 脚本，CI 与 `publish-npm.yml` 覆盖 `format:check`、`lint`、Node 20/24、无 Axios 独立消费及 `axios@1.7.0` + `typescript@5.9.3` 兼容性验证（`check:compat`）。SSE 客户端拆分为 `prepare-request.ts`、`stream-consumer.ts` 与 `create-sse-client.ts`。

跨协议凭据共享与重放安全边界见[跨协议凭据与刷新结果的边界](./2026-12-15-session-credentials.md)，泛型存储与快照发布规则见[泛型存储与传输快照的边界](./2026-12-15-credential-store.md)。

## Testing

在仓库根目录运行 `yarn format:check`、`yarn lint`、`yarn type-check`、`yarn test`、`yarn build`、`yarn workspace fzkit check:package`、`yarn workspace fzkit check:compat`。关键回归用例位于 `packages/fzkit/tests/integration/pipeline-refactor.test.ts` 与 `packages/fzkit/tests/public-entry.test.ts`。

## Alternatives considered

- **保留 response 拦截器递归并仅补丁 `shouldRetry` / `paramsSerializer`**：改动面更小，但无法消除用户拦截器双执行、两条分叉执行路径以及与 `dedupe` 的双向耦合。
- **不包装刷新异常、仅公开 `Credential.active`**：兼容旧错误引用，但自定义装饰器与跨适配器仍缺乏统一的刷新失败分类契约，容易再次依赖内部私有标记。
- **让根入口 `fzkit` 继续导出 `createHttpClient` 并补类型**：避免根入口破坏性调整，但与库以独立 `session` / `sse` 为零依赖核心的定位矛盾，不装 Axios 的消费者无法使用根入口。

## Consequences

- **收益**：用户拦截器与 `transformRequest`/`transformResponse` 在所有重放与重试场景下严格只执行一次；装饰器/自定义 `Credential` 与内置实现行为完全一致；两个 HTTP 入口共享统一同源保护、协调逻辑与测试护栏；根入口零 Axios 依赖且经过 `axios@1.7.0` + `typescript@5.9.3` 独立验证。
- **代价（破坏性变更）**：根入口 `fzkit` 不再导出 `createHttpClient`；安全读请求重放不再重入用户拦截器；`createHttpClient` 默认启用同源凭据保护；刷新/映射/写入失败统一包装为 `CredentialError`（原始错误位于 `.cause`）；移除 0.3.x 运行时 legacy 选项守卫；Node 最低要求提升至 `>=20`。
