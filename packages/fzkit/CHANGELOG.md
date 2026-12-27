# Changelog

本文件记录面向用户的变更。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.5.0] - 2026-12-27

### Breaking Changes

- 根入口 `fzkit` 改为零 Axios 依赖核心门面，聚合导出 `fzkit/session` 与 `fzkit/sse`。`createHttpClient` 请改从 `fzkit/http-client` 导入。
- `fzkit/session` 彻底移除内部 `Symbol.for` 隐藏属性；`Credential` 公开只读属性 `active` 与 `assertActive()` 方法，并导出 `CredentialError`（`code: 'cleared' | 'recursive' | 'foreign-snapshot' | 'expired' | 'refresh-failed'`，原始错误挂在 `.cause`）与 `isCredentialError`。刷新、映射与存储写入异常统一包装为 `CredentialError`，`store.read()` 异常原样抛出。
- `createHttpClient` 重构为单一传输协调层，所有鉴权重放（含未配置 `authReplayPolicy` 的安全读请求）和通用重试均不再重入用户 request/response 拦截器与 `transformRequest`；并默认启用与 `attachAxiosSession` 一致的同源凭据保护。
- SSE（`http.sse()` 与独立 `createSseClient`）与 HTTP 对齐同源凭据边界（共享零 Axios 依赖的 `matchesServiceOrigin`），跨域或无 `baseURL` 的绝对地址不再注入主会话 token 或触发恢复。
- 移除 0.3.x 残留的运行时 legacy 选项报错守卫（`LEGACY_HTTP_CLIENT_OPTIONS`、`getToken/setToken/clearToken`、`createAuthSession/getUsedToken`）以及未使用的 `SsePreparedRequest.terminalError`。
- `packages/fzkit/package.json` 声明 `engines: { "node": ">=20" }`。

### Added

- `attachAxiosSession` 导出 `AttachAxiosSessionOptions`，补齐 `accessTokenHeaderName`、`accessTokenPrefix`、`unauthorizedStatusCode`、`skipRefreshUrls`、`authReplayPolicy` 与 `shouldRefreshByResponse`。
- 导出 `Session<T>` 接口（`fzkit` 与 `fzkit/session`），并在 `fzkit` 与 `fzkit/sse` 补齐 `SseFetch`、`SseBodyInit`、`SseHeadersInit`、`SseCredentials`、`SseRequestCache`、`SseRequestRedirect`、`SseRequestMode`、`SseReferrerPolicy` 辅助类型导出。
- 新增 `oxlint` 检查、`yarn format:check`、Node 20/24 CI 矩阵以及独立消费者最低版本兼容验证（`check:compat`：`axios@1.7.0` + `typescript@5.9.3`）；`publish-npm.yml` 同步补齐 `format:check` 与 `lint`。
- `createHttpClient` 和 `attachAxiosSession` 支持客户端顶层 `authReplayPolicy`。用 `methods: 'all'` 或方法列表允许可重发的写请求在鉴权恢复后重放一次，按需用 `shouldReplay` 排除特定接口。默认仍仅重放无请求体的 GET、HEAD、OPTIONS，不支持请求级覆盖。

### Changed

- `createHttpClient` 移除影子 `new Axios()` 实例、`isShallowCopy`、`WeakMap`、`REQUEST_ID` 与请求配置上的 6 个 `__*` 私有字段；`createDedupeAdapter` 回归纯职责 in-flight GET 合并（移除 `captureGuard` / `onInvalidReplay` / `replayGuard` 反向钩子）。
- `create-sse-client.ts` 拆分为 `prepare-request.ts`、`stream-consumer.ts` 与 `create-sse-client.ts` 三个模块，保持零 Axios 依赖与原有语义。

### Fixed

- 修复 `retryDelay` 等待期间无法被 `AbortSignal` / `CancelToken` 立即中断的问题，并在取消时立即释放监听器避免共享信号残留；通用重试同样拒绝不可重用请求体（如一次性流）。
- 修复 `shouldRefreshByResponse` 与 `retryPolicy.shouldRetry` 在原始 JSON 字符串响应下可能读到未解析数据的问题，由协调层执行单次 `transformResponse` 并屏蔽 Axios 二次转换。
- 修复 `paramsSerializer` 在不可安全快照场景下意外触发 getter 的问题，并在 `prepareHeaders` 抛错前保留已解析的 SSE `SseError.url`。
- HTTP 鉴权恢复前释放不再返回给调用方的流式响应。工厂识别 URL 中的显式身份，在等待动态请求头期间清理内置凭据后不再重放；挂载模式兼容将请求头转换为普通对象的适配器。

## [0.4.0] - 2026-12-17

### Breaking Changes

- `createCredential<T>` 使用 `store.read`、可选的 `store.write` 和 `refresh` 读写同一种业务对象。移除 `getToken`、`setToken`、`clearToken`；用 `resolve` 提取 token 和过期时间。主动清理及确认失效时调用 `store.write(null)`，纯 Cookie 改用 `clear` 回调。
- `createHttpClient` 移除内置 token 管理、冷却配置及 `TokenRefreshManager` 导出。需要自动续期的服务共享 `Credential` 实例；没有凭据时不自动恢复。只有无请求体的 GET、HEAD、OPTIONS 会在鉴权失败后自动重放一次。
- 独立 SSE 移除 `createAuthSession` 和 `getUsedToken`，统一通过 `credential` 恢复 GET 建连。续期失败仅通知订阅并关闭，不再触发 `transient` 重连。详见 [0.2.x / 0.3.x 迁移指南](https://github.com/fengzai6/fzkit/blob/v0.4.0/packages/fzkit/README.md#从-02x--03x-迁移)。

### Added

- `createCredential` 支持 `refreshBufferMs`，默认 `0`。读取进入窗口的凭据时等待续期完成，同一实例上的并发请求共享结果。

### Fixed

- `createHttpClient` 在发送前等待凭据续期失败时，按请求调用一次 `onError`，来源为 `refresh`，与 401 后恢复失败一致。初次读取存储失败仍归为 `request`。
- `headersProvider` 不能通过字段名首尾空白覆盖请求的显式鉴权头。`http.sse()` 命中自定义鉴权失败状态时，不再按传输错误重发请求。
- `createHttpClient` 支持配置类的凭据和策略 getter，兼容浅复制请求配置的 Axios 适配器。共享续期失败时保留取消标记、错误类型和 `cause`。

## [0.3.1] - 2026-12-15

### Changed

- `createHttpClient({ credential })` 在类型和运行时拒绝混用旧鉴权配置。迁移时请将 `onAuthFailure` 的失效处理移至凭据的 `onExpired`。

### Fixed

- 不可重放的业务响应保留原状态和业务处理流程；旧模式冷却期内已额外刷新后，不再重发刚被拒绝的同一 token。
- 凭据清理不再传播已作废的写入错误，空字符串初始 token 统一为 `null`。SSE 刷新失败保留原始原因，不再附加建连的 401。
- 兼容大写读请求方法和普通对象请求头，Axios 适配器的取消错误附带请求配置。

## [0.3.0] - 2026-12-15

### Added

- 新增独立的 `fzkit/session`，按凭据实例合并刷新，支持多服务、Cookie 会话、退出隔离及 WebSocket 自定义鉴权。
- 新增 `fzkit/axios` 的 `attachAxiosSession`，现有 HTTP Client 和 SSE 支持接入共享凭据。

### Changed

- Axios 改为可选 peer dependency。使用根入口、`fzkit/http-client` 或 `fzkit/axios` 的项目请显式安装 Axios。
- HTTP Client 在冷却期内收到 401 时，旧请求优先复用存储中的新 token。若被拒绝的 token 仍是存储中最近一次刷新得到的 token，允许额外刷新一次。成功后重新计时，冷却期内不再绕过限制。
- 并发请求共享进行中的刷新。加入其他客户端刷新的请求仅在共享存储中的 token 已更新时重试。

## [0.2.1] - 2026-08-17

### Changed

- 移除 `declare module "axios"` 全局类型扩展：请求级 `dedupePolicy` 改由 `createHttpClient` 实例专属配置类型 `FzkitAxiosRequestConfig` 提供（请求方法 + 函数式调用形态的类型交叉，request 拦截器品牌化且不暴露内部 `__*` 状态），普通 axios 实例不再接受该字段（类型层 breaking，运行时行为不变）

### Fixed

- `http.sse()` 把 axios 默认 headers 里的 `Content-Type: undefined` 强转成字符串 `"undefined"` 发出，并阻止 `json` 选项默认补 `application/json`（消费者端到端验证发现）
- `fzkit/sse` 类型依赖 DOM lib：纯 Node（`@types/node`）消费者不再需要开启 `lib: ["dom"]`。fetch 透传字段（`body` / `headers` / `credentials` / `cache` / `redirect` / `mode` / `referrerPolicy`）改为从 `typeof fetch` 的 `RequestInit` 结构化提取类型，随消费者环境解析

## [0.2.0] - 2026-08-16

### Added

- `http.sse()`：会话感知 SSE 订阅——每次连接重读主会话 token 与 `headersProvider`，401 经 refresh 自动恢复后重连；支持断点续传（`lastEventId` / `Last-Event-ID`）、指数退避重连、建连与空闲超时
- 新 `fzkit/sse` 子路径：零 axios 依赖的独立传输层（`createSseClient` 与装配类型）
- SSE 选项：`params`（axios 序列化语义）、`json`（请求体快捷序列化）、`sequentialMessages`（串行消费 + 背压）、`retryDelay`、`connectTimeoutMs`、`idleTimeoutMs`、`maxRetries`、`reconnect`、`signal`
- `SseError` 运行时导出（携带 `status` 与最终请求 `url`）；`fzkit/http-client` 入口同步导出 SSE 类型
- `SseSubscription.state`（connecting / open / retrying / closed）与 `lastEventId` 游标
- 文档：SSE 完整用法示例、断点续传、独立传输层、OpenAI 兼容对话流

### Changed

- SSE 回调错误契约统一：`onOpen` 失败终态关闭；`onMessage` 出错仅上报不中断流；通知型回调异常忽略
- 鉴权终态错误单次上报，且与 HTTP 路径一致走客户端级 `onError`
- 服务端 `retry:` 提示仅约束 eof / idle 重连；error / transient 重连使用指数退避
- `http.sse()` 与 `http.get()` 采用同一 URL 拼接与 params 序列化语义
- HTTP 与 SSE 共享 token 获取 / 主动刷新装配逻辑（行为不变）

### Fixed

- `onRetry` 内调用 `close()` 后订阅"复活"继续重连
- 流中断（非订阅来源的 AbortError）导致订阅静默挂死
- URL 解析失败（非法 baseURL / resolveUrl 抛错）被当作网络错误无限重连
- `close()` 不释放订阅级 abort 监听，共享 signal 场景监听器累积
- `retryDelay` 与 `onRetry` 失败计数索引不一致（统一为 1-based attempt）
- `maxRetries` 耗尽时终态 `onError` 丢失 HTTP status

## [0.1.1] - 2026-08-04

### Changed

- 鉴权恢复边界加固：显式鉴权隔离、refresh 边界硬化、并发刷新合并
- 提取会话恢复与鉴权纯函数（行为不变）

## [0.1.0] - 2026-07-20

### Added

- 首个 npm 发布：`createHttpClient`（token 注入、401 自动刷新、通用重试、in-flight GET 请求合并），ESM / CJS / TypeScript 声明，`fzkit/http-client` 子路径
