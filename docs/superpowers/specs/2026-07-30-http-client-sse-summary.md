# HTTP Client SSE 分阶段设计

## 1. 目标

为 `createHttpClient` 增加基于 `fetch` 的 SSE 订阅能力。首期重点不是提供通用 SSE 产品，而是让事件流请求复用现有 HTTP client 的主会话语义：token 注入、显式鉴权隔离、动态 headers、401 恢复与 `onAuthFailure`。

SSE 采用两个阶段演进：

- Phase 1：会话感知的 SSE 传输能力。
- Phase 2：根据真实接入需求补充通用 SSE 产品能力。

## 2. 技术路线

采用 `fetch + ReadableStream + eventsource-parser`。

- 不使用 axios adapter：SSE 是挂在同一 client 上的并行传输能力，不进入 axios 请求链路。
- 不包装 `@microsoft/fetch-event-source` 或 `eventsource-client`：两者虽支持 POST 和重连，但其生命周期与重连策略会限制 fzkit 对 401 恢复、headers 优先级和会话语义的控制。
- 使用 `eventsource-parser` 处理 SSE 协议帧；连接、取消、受控重连和会话适配由 fzkit 实现。

## 3. Phase 1 公开契约

```ts
const subscription = http.sse('/events', {
  method: 'POST',
  body: JSON.stringify({ conversationId }),
  headers: { 'content-type': 'application/json' },
  credentials: 'include',
  cache: 'no-store',
  signal,
  reconnect: false,
  onMessage(event) {},
  onOpen(response) {},
  onError(error) {},
  onClose(reason) {},
});

subscription.close();
```

`createHttpClient` 在实现 SSE 的同一版本返回扩展实例：

```ts
interface HttpClientInstance extends AxiosInstance {
  sse(url: string, options?: SseOptions): SseSubscription;
}

interface SseSubscription {
  close(): void;
}

interface SseEvent {
  id?: string;
  event: string;
  data: string;
}
```

- `close()` 必须幂等，取消当前 fetch 与等待中的重连 timer。
- 缺失 `event:` 时，`event` 归一为 `"message"`。
- 事件 `data` 保持原始字符串，JSON 解析由业务侧处理。
- 所有事件都进入 `onMessage`；业务侧按 `event.event` 自行分流。
- `onOpen` 只用于校验响应状态与 headers；调用方不得读取或取消 `response.body`，该 body 由 SSE 读取循环独占。
- `onMessage` 同步调用，不等待回调返回的 Promise，也不把业务处理速度反压到网络读取。若回调返回 Promise，内部必须消费 rejection，避免产生未处理 rejection。
- 任一事件 handler 同步抛错时，以 handler 错误关闭订阅；不允许未处理异常泄漏。

## 4. 请求参数与继承边界

`SseOptions` 选择性支持以下标准 Fetch 字段：

- `method`：仅 `GET` 或 `POST`，默认 `GET`。
- `body`
- `headers`
- `credentials`
- `cache`
- `redirect`
- `mode`
- `referrer`
- `referrerPolicy`
- `integrity`
- `keepalive`
- `signal`
- `fetch`：可选注入自定义 Fetch 实现，服务于 Node.js 兼容或测试。

不支持 `window`、`duplex`、`priority`、undici `dispatcher` 等非目标环境或非标准扩展。Node.js 需要私有 Fetch 能力时，由调用方通过 `fetch` 注入解决。

SSE 不继承 axios 的 adapter、interceptor、transform、timeout、params、paramsSerializer、retry、dedupe 或 `onBusinessResponse`。

相对 URL 使用调用时的 `instance.defaults.baseURL` 解析；绝对 URL 保持原样。`credentials` 未显式指定时，`instance.defaults.withCredentials === true` 映射为 `"include"`，否则保留 Fetch 默认的 `"same-origin"`。

## 5. 会话复用边界

### 5.1 应复用

- `resolveHttpClientOptions`
- `formatAccessToken`、`normalizeTokenResult`、`extractBareAccessToken`
- `resolveExplicitAuthIntent`
- `sanitizeProviderHeaders`
- 纯 URL 形式的 `skipRefreshUrls` 匹配逻辑
- `TokenRefreshManager`
- `createSessionRecovery` 的 401 恢复决策

`shouldSkipRefresh` 当前接收 Axios config。实现 SSE 前，应先将其底层 URL 匹配提取成 transport-neutral 纯函数，Axios wrapper 与 SSE 共用该函数。

### 5.2 不应复用

- Axios interceptor 内部状态：`__headersPrepared`、`__tokenInjected`、`__dedupe*`、`__authRetried` 等。
- `AxiosHeaders`、Axios header builder 或跨 Fetch/Axios 的统一 header 适配器。
- Axios 通用 retry、dedupe、response transform、`onBusinessResponse`。

允许 Axios 与 SSE 各自存在少量相似的 header 拼装代码。共享的是鉴权意图和会话恢复决策，不是 Headers 写入过程。

## 6. 建连与鉴权

每次首次连接、传输重连和认证恢复重连都重新读取 token、重新调用 `headersProvider`，且重新创建 `Headers` 与 `Request`。

headers 优先级从低到高：

1. 当前 `instance.defaults.headers.common` 与当前 method defaults 的可序列化最终值。
2. `options.headers`。
3. `headersProvider()` 返回的非鉴权 headers；使用 `sanitizeProviderHeaders` 剔除鉴权字段。
4. 鉴权：调用方显式 auth header 原样保留；否则写入当前主会话 token。
5. SSE 协议 headers：缺失时补 `Accept: text/event-stream`；重连时由已收到的 event id 写入 `Last-Event-ID`，调用方传入的同名 header 忽略。

显式 auth（空串匿名或非空第三方 token）与命中 `skipRefreshUrls` 的请求：

- 不进入主动刷新。
- 401 时不进入主会话 refresh，也不调用 `onAuthFailure`。

主会话请求在 token 落入 `refreshBufferMs` 窗口时，建连前必须 `await sessionRecovery.refresh()`，随后重新调用 `getAccessToken()`。无可用 token 的鉴权失败不得继续发送旧 token。

响应必须是成功状态、`Content-Type` 包含 `text/event-stream` 且 `body` 存在，否则连接失败。

## 7. 401 与错误结果

401 不按普通传输失败处理：

- 主会话且未启用 refresh：调用 `onAuthFailure` 后关闭。
- `recoverUnauthorized` 返回 `retry`：使用最新 token 立即进行一次认证恢复重连，不消耗传输重连次数。
- 显式 auth、命中 `skipRefreshUrls`，或最新主会话 token 仍 401：直接关闭，不重连。
- refresh 的鉴权失败或空 token：调用 `onAuthFailure` 后关闭。
- refresh 的瞬时失败：作为可重连的传输错误处理。

在实施 SSE 前，`createSessionRecovery` 的内部结果需要区分鉴权失败和瞬时失败。SSE 不得根据普通 `Error` 的 message、Axios 形态或实现细节猜测其类别。调整必须保持现有 Axios 的 `onAuthFailure` 和全局 refresh `onError` 行为。

`onError` 处理连接、读取、HTTP、协议和 handler 错误；它仅用于通知，不控制重连策略，也不替代现有 `HttpClientOptions.onError`。`onClose` 只在订阅最终关闭时调用一次；其自身异常被消费，不改变关闭原因。

## 8. Phase 1 重连与关闭

- 默认启用传输重连；`reconnect: false` 禁用它。
- 默认指数退避：`1s → 2s → 4s`，单次延迟上限 `30s`。
- `maxRetries` 默认不限制；它只计首次连接之后的传输重连次数。
- 网络异常、正常 EOF、429 与 5xx 可以进入传输重连。
- 其他 4xx、非 SSE content type、空 body、协议解析失败与 handler 错误直接关闭。
- 每收到一个业务事件，连续传输失败计数清零；仅“连接建立”不清零。
- `close()` 与订阅级 `signal` 都是永久取消，不调用 `onError`，并且只调用一次 `onClose`。
- SSE `retry:` 指令不影响 Phase 1 重连延迟，留待 Phase 2。

对于 POST：自动重连只允许可重放 body。`ReadableStream` 等一次性 body 在启用自动重连时必须在首次连接前作为配置错误拒绝。Phase 1 不提供 `bodyFactory`。

## 9. Phase 1 明确不做

- `onEvent` 命名事件 map
- `onComment`
- async iterator
- 公开连接 state
- `idleTimeoutMs`
- server `retry:` 指令
- `bodyFactory` 与一次性 request body 的重连
- 全量 `RequestInit` 或运行时私有扩展透传
- 通用 Headers builder

## 10. Phase 2 演进方向

根据真实使用需求逐项评估：命名事件订阅、comment、async iterator、连接状态、idle timeout、server `retry:`、更细化的错误与重连策略、动态 body 生成与高级重放。Phase 2 不得改变 Phase 1 的会话隔离和 Fetch/Axios 边界。

## 11. 验证重点

Phase 1 测试至少覆盖：

1. GET 与 POST、受控 Fetch 参数透传和自定义 `fetch` 注入。
2. defaults、请求 headers、headersProvider、显式 auth 与 SSE 协议 headers 的优先级。
3. 显式 auth / skip refresh 的隔离语义。
4. 建连前主动刷新后重新读 token，不发送旧 token。
5. 401 store 直试、刷新成功、刷新鉴权失败、刷新瞬时失败及最新 token 仍 401。
6. `Last-Event-ID`、默认 `message` event、事件顺序与回调异常。
7. EOF、网络错误、429、5xx、其他 4xx、非法 content type 与空 body 的重连或关闭规则。
8. 指数退避、失败计数重置、`reconnect: false` 与认证恢复重连的边界。
9. manual close、signal 取消与 `onClose` 单次语义。
10. POST 不可重放 body 的拒绝规则。

## 12. 发布与运行环境

- 新增唯一 runtime dependency：`eventsource-parser`，实施时固定兼容 major version。
- `axios` 继续是 peer dependency。
- 根入口仍只导出 `createHttpClient`；完整 SSE 类型从 `fzkit/http-client` 导出。
- 首期运行环境为现代浏览器。Node.js 由调用方提供满足 Fetch/Web Streams 的实现，不内置 polyfill。
