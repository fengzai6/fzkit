# HTTP Client SSE Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 `createHttpClient` 增加支持 GET/POST、会话鉴权恢复与基础重连的 Phase 1 SSE 订阅能力。

**Architecture:** SSE 是挂载在 Axios 实例上的并行 Fetch 传输，不经过 Axios adapter、interceptor 或 retry 链路。`eventsource-parser` 只负责协议帧解析；SSE 侧负责 Fetch 生命周期、受控重连与 Headers 拼装，复用已有 token 工具、URL 级 skip-refresh 判定和 `createSessionRecovery` 的 transport-neutral 结果。

**Tech Stack:** TypeScript、Axios、Fetch/Web Streams、`eventsource-parser`、Vitest、tsdown、Yarn 4。

## Global Constraints

- 仅新增一个 runtime dependency：固定兼容 major 的 `eventsource-parser`；`axios` 保持 peer dependency。
- Phase 1 仅支持 `GET` / `POST`、回调式 `onMessage`、受控 Fetch 字段与可重放 body。
- SSE 不继承 Axios adapter、interceptor、transform、timeout、params、paramsSerializer、retry、dedupe 或 `onBusinessResponse`。
- Headers 只共享鉴权决策，不统一 `AxiosHeaders` 和 Fetch `Headers` 的写入实现。
- 显式 auth / `skipRefreshUrls` 不进入主会话 refresh 或 `onAuthFailure`。
- `ReadableStream` request body 在自动重连开启时必须拒绝；不实现 `bodyFactory`。
- 不实现 `onEvent`、`onComment`、async iterator、公开连接 state、idle timeout 或 SSE `retry:` 指令。
- 运行完整测试、类型检查、构建和 package 检查后再宣称完成。

---

## 计划文件结构

- 修改 `packages/fzkit/src/http-client/utils/refresh.ts`：将 URL 路径匹配抽为 transport-neutral 函数，Axios wrapper 保持兼容。
- 修改 `packages/fzkit/src/http-client/constants.ts`、`create-session-recovery.ts`、`create-http-client.ts`：为 SSE 暴露可判别的 recovery 结果，并保持 Axios 现有副作用。
- 新增 `packages/fzkit/src/http-client/sse/types.ts`：SSE 公共/内部类型。
- 新增 `packages/fzkit/src/http-client/sse/utils.ts`：URL、Fetch header 合并、可重放 body、重连延迟和 SSE 错误工具。
- 新增 `packages/fzkit/src/http-client/sse/create-sse-client.ts`：单订阅连接、解析、认证恢复、重连和关闭生命周期。
- 修改 `packages/fzkit/src/http-client/types/http-client-options.ts`、`create-http-client.ts`、`index.ts`：挂载 `http.sse()` 并导出类型。
- 新增 `packages/fzkit/tests/test-utils/sse-test-utils.ts`：可控 mock fetch、Response/SSE stream helpers。
- 新增 `packages/fzkit/tests/unit/sse-utils.test.ts`、`session-recovery.test.ts`，以及 `packages/fzkit/tests/integration/sse.test.ts`：按纯函数、recovery、公开能力分层覆盖。
- 修改 `packages/fzkit/package.json`、`yarn.lock`、`packages/fzkit/README.md`：依赖、锁文件和用户说明。

### Task 1: 抽取 transport-neutral 会话判定并显式化恢复失败

**Files:**

- Modify: `packages/fzkit/src/http-client/constants.ts`
- Modify: `packages/fzkit/src/http-client/utils/refresh.ts`
- Modify: `packages/fzkit/src/http-client/create-session-recovery.ts`
- Modify: `packages/fzkit/src/http-client/create-http-client.ts`
- Create: `packages/fzkit/tests/unit/session-recovery.test.ts`
- Modify: `packages/fzkit/tests/unit/refresh.test.ts`
- Modify: `packages/fzkit/tests/integration/auth-refresh.test.ts`

**Interfaces:**

- Produces `shouldSkipRefreshUrl(skipRefreshUrls: string[], requestUrl?: string): boolean`。
- Produces `SessionRecoveryResult`：`retry`、`reject`、`login-expired`、`auth-failure`、`transient-failure` 五种判别结果。
- `recoverUnauthorized(state)` 不再要求 Fetch 调用方通过捕获 Error 猜测 refresh 失败类别。

- [ ] **Step 1: 写失败测试，锁定 URL 级 skip-refresh 语义**

```ts
it('绝对 URL、相对 URL 与 query/hash 都按 exact/prefix 匹配', () => {
  expect(shouldSkipRefreshUrl(['/auth'], 'https://api.test/auth/login?next=/')).toBe(true);
  expect(shouldSkipRefreshUrl(['/auth'], '/authorization')).toBe(false);
});
```

- [ ] **Step 2: 运行失败测试**

Run: `yarn workspace fzkit test tests/unit/refresh.test.ts`

Expected: FAIL，`shouldSkipRefreshUrl` 尚未导出。

- [ ] **Step 3: 抽取纯 URL 匹配函数，并让现有 `shouldSkipRefresh` 委托给它**

```ts
export const shouldSkipRefreshUrl = (skipRefreshUrls: string[], requestUrl?: string) => {
  if (!requestUrl) return false;
  const requestPath = normalizeRequestPath(requestUrl);
  return skipRefreshUrls.some((skipUrl) => matchesSkipPath(requestPath, skipUrl));
};

export const shouldSkipRefresh = (
  skipRefreshUrls: string[],
  config?: InternalAxiosRequestConfig & InternalAxiosRequestState
) => shouldSkipRefreshUrl(skipRefreshUrls, config?.url);
```

- [ ] **Step 4: 为 auth/transient refresh failure 写失败测试**

测试 `recoverUnauthorized()`：`isRefreshFailure` 为真或 refresh 返回空 token 得到 `auth-failure`；网络/5xx 型 refresh 错误得到 `transient-failure`；当前 Axios 路径继续仅调用既有 `onAuthFailure` / `onError` 一次。

- [ ] **Step 5: 最小化调整 `createSessionRecovery` 的内部契约**

将 refresh 任务的结果改为携带失败分类的内部判别值；仅在 Axios 调用点将 `auth-failure` / `transient-failure` 按当前行为转换回 `handleAuthFailure`、`invokeOnError` 和 rejection。不要把 Axios 错误对象、Headers 或 config 传进 recovery 模块。

- [ ] **Step 6: 运行相关单测与 auth 集成测试**

Run: `yarn workspace fzkit test tests/unit/refresh.test.ts tests/unit/session-recovery.test.ts tests/integration/auth-refresh.test.ts`

Expected: PASS。

- [ ] **Step 7: 提交会话判定交付物**

```bash
git add packages/fzkit/src/http-client/constants.ts packages/fzkit/src/http-client/utils/refresh.ts packages/fzkit/src/http-client/create-session-recovery.ts packages/fzkit/src/http-client/create-http-client.ts packages/fzkit/tests/unit/refresh.test.ts packages/fzkit/tests/unit/session-recovery.test.ts packages/fzkit/tests/integration/auth-refresh.test.ts
git commit -m "refactor: expose transport-neutral session recovery results"
```

### Task 2: 建立 SSE 类型、纯工具与测试基座

**Files:**

- Create: `packages/fzkit/src/http-client/sse/types.ts`
- Create: `packages/fzkit/src/http-client/sse/utils.ts`
- Create: `packages/fzkit/tests/test-utils/sse-test-utils.ts`
- Create: `packages/fzkit/tests/unit/sse-utils.test.ts`
- Modify: `packages/fzkit/package.json`
- Modify: `yarn.lock`

**Interfaces:**

- Produces `SseOptions`、`SseEvent`、`SseSubscription`、`SseError`、`SseCloseReason` 和 `SseFetch`。
- Produces纯工具：`resolveSseUrl`、`createSseHeaders`、`isReplayableBody`、`getReconnectDelay`、`createSseError`。
- `SseOptions` 仅列出批准的 Fetch 字段，不 `extends RequestInit`。

- [ ] **Step 1: 添加 `eventsource-parser` 并确认锁文件更新**

Run: `yarn workspace fzkit add eventsource-parser@^3.0.0`

Expected: `packages/fzkit/package.json` 仅新增该 runtime dependency，`yarn.lock` 同步更新。

- [ ] **Step 2: 写失败测试，覆盖 URL、headers、body 和退避纯规则**

```ts
it('调用方 Last-Event-ID 不得覆盖内部事件游标', () => {
  const headers = createSseHeaders({
    defaultHeaders: { 'x-default': '1' },
    optionHeaders: { 'Last-Event-ID': 'caller' },
    lastEventId: 'received',
  });
  expect(headers.get('last-event-id')).toBe('received');
});

it('开启重连时拒绝 ReadableStream body', () => {
  expect(() => assertReplayableBody(new ReadableStream(), true)).toThrow('replayable');
});
```

- [ ] **Step 3: 实现最小类型与纯工具**

`createSseHeaders` 只处理 Fetch `Headers`；输入由调用方提供默认 headers、options headers、已净化 provider headers 和鉴权值。默认补 `Accept: text/event-stream`，最后覆盖 `Last-Event-ID`。退避为 `min(1000 * 2 ** retryCount, 30000)`。

- [ ] **Step 4: 创建 fetch/stream 测试辅助**

提供可观察每次 `fetch(input, init)` 的 mock、`createSseResponse(chunks)`、延迟 chunk、网络 rejection 和可等待微任务推进的 helper；测试 helper 不实现任何生产鉴权或重连逻辑。

- [ ] **Step 5: 运行纯工具测试和类型检查**

Run: `yarn workspace fzkit test tests/unit/sse-utils.test.ts && yarn workspace fzkit type-check`

Expected: PASS。

- [ ] **Step 6: 提交 SSE 基础交付物**

```bash
git add packages/fzkit/package.json yarn.lock packages/fzkit/src/http-client/sse/types.ts packages/fzkit/src/http-client/sse/utils.ts packages/fzkit/tests/test-utils/sse-test-utils.ts packages/fzkit/tests/unit/sse-utils.test.ts
git commit -m "feat: add SSE transport primitives"
```

### Task 3: 实现单订阅 SSE 生命周期

**Files:**

- Create: `packages/fzkit/src/http-client/sse/create-sse-client.ts`
- Modify: `packages/fzkit/tests/test-utils/sse-test-utils.ts`
- Create: `packages/fzkit/tests/integration/sse.test.ts`

**Interfaces:**

- Consumes已解析 options、`SessionRecovery`、`handleAuthFailure`、当前 Axios defaults 与 Task 2 工具。
- Produces `createSseClient(dependencies): (url: string, options?: SseOptions) => SseSubscription`。
- 订阅内部维护 `lastEventId`、连续传输失败计数、认证恢复标记、active AbortController 与单次 close guard。

- [ ] **Step 1: 写失败测试，覆盖成功事件与关闭**

```ts
it('解析默认 message event，并在 close 后只调用一次 onClose', async () => {
  const fetch = createFetchSequence([createSseResponse(['data: hello\n\n'])]);
  const onMessage = vi.fn();
  const onClose = vi.fn();
  const subscription = createTestHttp({ fetch }).sse('/events', { onMessage, onClose });
  await waitFor(() => expect(onMessage).toHaveBeenCalledWith({ event: 'message', data: 'hello' }));
  subscription.close();
  subscription.close();
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
});
```

- [ ] **Step 2: 实现单次建连、parser 消费与终态关闭**

每次建连创建新的 controller 和 `Headers`。用 `eventsource-parser` 读取 `response.body`；收到 `id` 更新游标，调用同步 `onMessage`。`onOpen` 只可检查 status/headers，不能读取 body。同步 handler throw 转为 fatal handler 错误；返回 Promise 时追加 `.catch()` 消费 rejection。

- [ ] **Step 3: 写失败测试，覆盖传输重连和协议/HTTP 终态**

覆盖 EOF 与网络失败重连、429/5xx 重连、其他 4xx/错误 content type/空 body 不重连、收到事件后重置失败计数，以及 `reconnect: false` 禁止传输重连。

- [ ] **Step 4: 实现受控重连**

只允许网络异常、EOF、429、5xx 进入 timer；timer 取消、manual close 与 signal abort 都必须阻止后续 fetch。`Last-Event-ID` 只由已收到 event id 写入。使用注入的 delay/scheduler seam 让测试不依赖真实秒级等待。

- [ ] **Step 5: 写失败测试，覆盖 POST 与不可重放 body**

断言 POST 的 `body` 与受控 Fetch 字段传递给 fetch；`ReadableStream` + 默认重连在第一次 fetch 前失败；相同 body 在 POST 自动重连时被再次传入。

- [ ] **Step 6: 实现受控 Fetch 参数和 body 校验**

仅将批准字段复制进 `RequestInit`；禁止 Axios 字段泄漏。相对 URL 按调用时 `instance.defaults.baseURL` 解析，`withCredentials` 映射仅在 options 未指定 `credentials` 时发生。

- [ ] **Step 7: 运行 SSE 集成测试**

Run: `yarn workspace fzkit test tests/integration/sse.test.ts`

Expected: PASS。

- [ ] **Step 8: 提交生命周期交付物**

```bash
git add packages/fzkit/src/http-client/sse/create-sse-client.ts packages/fzkit/tests/test-utils/sse-test-utils.ts packages/fzkit/tests/integration/sse.test.ts
git commit -m "feat: add SSE fetch subscription lifecycle"
```

### Task 4: 接入 HttpClient 会话、公开 API 与回归验证

**Files:**

- Modify: `packages/fzkit/src/http-client/create-http-client.ts`
- Modify: `packages/fzkit/src/http-client/index.ts`
- Modify: `packages/fzkit/src/http-client/types/http-client-options.ts`
- Modify: `packages/fzkit/src/index.ts`
- Modify: `packages/fzkit/tests/integration/sse.test.ts`
- Modify: `packages/fzkit/tests/public-entry.test.ts`
- Modify: `packages/fzkit/README.md`

**Interfaces:**

- Produces `HttpClientInstance extends AxiosInstance`，带 `sse()`。
- `createHttpClient()` 在保持 Axios 调用签名、`defaults` 与 `interceptors` 的同时返回该扩展实例。
- SSE 可使用 factory 闭包内已解析 options、refresh manager、recovery、`handleAuthFailure`。

- [ ] **Step 1: 写失败测试，覆盖 headers 与主动刷新**

测试当前 `instance.defaults`、`options.headers`、`headersProvider`、显式 auth 与 SSE protocol header 的优先级；测试 token 临近过期时先 await refresh，再读取 store，fetch 只收到新 token。

- [ ] **Step 2: 在 factory 注入会话依赖并挂载 `instance.sse`**

构造 `createSseClient` 时仅传入 resolved options、`sessionRecovery`、`handleAuthFailure`、`instance.defaults` 的延迟读取器和 Axios defaults header snapshot helper。返回值通过局部 `HttpClientInstance` 类型扩展，不修改全局 Axios 声明。

- [ ] **Step 3: 写失败测试，覆盖 401 会话恢复矩阵**

覆盖：未启用 refresh 的主会话 401 调用 `onAuthFailure`；store 最新 token 直试；refresh 成功立即重连且不消耗传输预算；auth-failure/空 token 关闭；transient failure 按传输策略重连；显式 auth、skip URL、最新 token 仍 401 均关闭且不登出。

- [ ] **Step 4: 实现 SSE 侧 401 决策消费**

使用 Task 1 的 `SessionRecoveryResult`，而非捕获 message。认证恢复重连只允许一次并更新订阅内 `usedToken`、`retriedWithStoreToken`、`retriedAfterRefresh`。Axios 既有 401 路径保持测试通过。

- [ ] **Step 5: 导出类型、补 README 与 public entry 测试**

从 `fzkit/http-client` 导出 `HttpClientInstance`、`SseOptions`、`SseSubscription`、`SseEvent`、`SseError` 与 `SseCloseReason`；根入口仍只导出 `createHttpClient`。README 明确 SSE 不进入 Axios retry/dedupe、显式 auth 隔离、POST 重放限制与浏览器/Node Fetch 前提。

- [ ] **Step 6: 运行定向回归和完整验证**

Run:

```bash
yarn workspace fzkit test
yarn workspace fzkit type-check
yarn workspace fzkit build
yarn workspace fzkit check:package
```

Expected: 所有命令退出码为 0；构建产物包含根入口与 `http-client` 子路径类型。

- [ ] **Step 7: 提交公开能力交付物**

```bash
git add packages/fzkit/src/http-client/create-http-client.ts packages/fzkit/src/http-client/index.ts packages/fzkit/src/http-client/types/http-client-options.ts packages/fzkit/src/index.ts packages/fzkit/tests/integration/sse.test.ts packages/fzkit/tests/public-entry.test.ts packages/fzkit/README.md
git commit -m "feat: expose session-aware SSE subscriptions"
```

## 计划自审

- Spec coverage：Task 1 覆盖 transport-neutral session recovery；Task 2 覆盖类型、解析依赖与纯边界；Task 3 覆盖 Fetch、POST、解析、重连、关闭；Task 4 覆盖会话注入、公开导出、README 和全量验证。
- Placeholder scan：无 `TBD`、`TODO` 或未定义的“适当处理”步骤；每个任务都有精确文件、接口和命令。
- Type consistency：`SseOptions`、`SseSubscription`、`SseEvent`、`SessionRecoveryResult` 与 `createSseClient` 在任务之间保持同名；Task 4 仅消费前序任务明确产物。
