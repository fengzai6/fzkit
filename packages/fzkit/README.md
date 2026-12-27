# fzkit

为 HTTP、WebSocket 和 SSE 共享登录凭据。可以保留现有客户端，只引入 `fzkit/session`。

## 快速开始

本文以当前源码（`[Unreleased]`）为准。运行环境要求 **Node.js >= 20**（或现代浏览器）。正在使用 `0.3.x` / `0.4.x` 版本的项目请先查看[迁移指南](#从-02x--03x-迁移)。

包提供 5 个入口：

| 入口                | 内容                                                                                   | Axios 依赖           |
| ------------------- | -------------------------------------------------------------------------------------- | -------------------- |
| `fzkit`             | 聚合导出 `fzkit/session` + `fzkit/sse`（会话协调与独立 SSE）                           | 无                   |
| `fzkit/session`     | `createCredential`、`createSession`、`CredentialError`、`isCredentialError` 与全部类型 | 无                   |
| `fzkit/sse`         | `createSseClient`、`SseError` 与全部类型                                               | 无                   |
| `fzkit/axios`       | `attachAxiosSession`、`AttachAxiosSessionOptions`、`AuthReplayPolicy`                  | `peer: axios@^1.7.0` |
| `fzkit/http-client` | `createHttpClient`、全部 HTTP 配置/实例类型与 `SseError`                               | `peer: axios@^1.7.0` |

只用 `fzkit`、`fzkit/session` 或 `fzkit/sse` 时无需安装 `axios`；使用 `fzkit/axios` 或 `fzkit/http-client` 时请另装 `axios@^1.7.0`。

```ts
import { createCredential, createSession } from 'fzkit/session';
import { createHttpClient } from 'fzkit/http-client';

interface ILogin {
  accessToken: string;
  expiresAt: number;
}

function startSession(initial: ILogin) {
  let stored: ILogin | null = initial;
  const platform = createCredential<ILogin>({
    store: {
      read: () => stored,
      write(value) {
        stored = value;
      },
    },
    async refresh() {
      const response = await fetch('/auth/refresh', { method: 'POST' });
      if (response.status === 401) return null;
      if (!response.ok) throw new Error(`续期失败：${response.status}`);
      const value: ILogin = await response.json();
      if (!value.accessToken || !Number.isFinite(value.expiresAt)) {
        throw new Error('续期响应格式错误');
      }
      return value;
    },
    resolve: (value) => ({ token: value.accessToken, expiresAt: value.expiresAt }),
    refreshBufferMs: 60_000,
  });
  const session = createSession({ credentials: { platform } });
  const http = createHttpClient({ axiosConfig: { baseURL: '/api' }, credential: platform });
  return { session, platform, http };
}
```

示例假定服务端用 HttpOnly Cookie 续期，且**续期接口**返回 401 表示登录确实失效。请按服务端契约判断，普通业务请求的 401 不代表用户已退出。刷新请求使用独立客户端，不要通过绑定了同一凭据的客户端发起，否则可能等待自身。

### 接入已有存储

`store.read`、`refresh` 和可选的 `store.write` 共用同一个业务类型 `T | null`，均支持异步。应用可以把示例的内存存储替换成已有状态管理接口。以 Zustand 为例，假设 `login` 和 `setLogin` 都使用 `ILogin | null`：

```ts
import type { CredentialStore } from 'fzkit/session';

const store: CredentialStore<ILogin> = {
  read: () => authStore.getState().login,
  write: (value) => authStore.getState().setLogin(value),
};
```

- `store.read()` 在首次需要凭据时读取，之后复用内存快照。初始值 `null` 表示没有 token，不会立即触发刷新。先完成登录或存储恢复，再创建实例。
- `refresh()` 回调只返回新值，不直接写入登录状态。库先调用同步的 `resolve`，再把完整原值交给 `store.write`，写入成功才发布新快照。省略 `write` 时只更新内存，应用自行清理外部存储。
- 字符串或 `{ token: string, expiresAt?: number | Date | string }` 可省略 `resolve`。自定义对象必须提供映射。快照只含 `token`、`version`，不包含业务对象。
- `refresh` 返回 `null` 或空 token 表示确认失效。抛出的错误默认透传为 `CredentialError`（`code: 'refresh-failed'`，原始错误挂在 `.cause`）；仅在 `isExpired(error)` 返回 `true` 时清理并通知 `onExpired()` 一次（`code: 'expired'`）。主动退出不通知。映射和写入异常不交给 `isExpired`，同样以 `CredentialError('refresh-failed')` 抛出。
- `Credential` 公开只读状态 `active` 与断言方法 `assertActive()`（清理或递归刷新时分别抛出 `CredentialError('cleared' | 'recursive')`）。所有内置协议适配器只依赖公开契约，不包含内部 `Symbol.for` 通道；使用装饰器或 `Proxy` 包装 `Credential` 时行为 100% 一致。可使用 `isCredentialError(error, code?)` 判定结构化错误。
- `store.read()` 失败原样抛出，不包装为 `CredentialError`，在 `createHttpClient` 中归类为 `onError(..., { type: 'request' })`。

### 何时续期

`getCredential()` 按需读取。`expiresAt` 支持毫秒时间戳、日期对象或可解析日期字符串。未提供时尝试读取 JWT 的 `exp`，只作时间提示，不校验身份。过期时间未知时不自动按时间续期。

`refreshBufferMs` 默认 `0`，负数和非有限值按 `0` 处理。剩余时间小于或等于窗口时，当前读取**等待**续期完成。没有后台计时器。若新值刚写入就已进入窗口，该版本改为到期再续；若其过期时间已经落后于本机时钟，则改为收到服务端拒绝后再恢复，避免每次读取都触发刷新。请检查设备的系统时钟。提前刷新失败会阻止本次请求发出，不保证长时间上传期间凭据始终有效。

调用 `platform.refresh()` 可主动续期。收到明确的鉴权拒绝时，传入实际发送时的原始快照 `platform.recover(used)`：当前快照被拒绝才触发刷新，迟到的拒绝可以复用更新的快照。即使 token 内容相同，成功刷新也会递增版本。同一实例的并发调用共享一次刷新。

### 纯 Cookie 与退出

纯 Cookie 使用 `createCredential({ cookie: true, refresh: renewCookie })`。续期成功无需返回 token，`null` 也表示成功；失败时抛错，并按需提供 `isExpired`。浏览器和服务端管理 Cookie，不能配置 `store`、`resolve` 或提前刷新窗口。可通过 `clear` 回调执行清理。跨域 Cookie 配置和服务端注销由应用负责。

同一登录下可为不同服务创建不同凭据，`createSession({ credentials })` 只聚合退出，不合并不同实例的刷新。退出或切换账号时先停止重连、关闭订阅并取消在途请求，再 `await session.logout()`，之后为新账号重建实例。`clear()` 立即停用凭据，等待已开始的写入并调用 `store.write(null)`，不等待网络请求。迟到的刷新结果不会再写回。多实例共享会轮换的续期凭据时，应用需协调续期顺序。

### 在自己的 WebSocket 中使用

```ts
// 建连或重新鉴权时记录实际使用的快照。authenticate 由应用实现，等待服务端确认。
let used = await platform.getCredential();
await authenticate(used.token);

// 只在当前连接明确要求重新鉴权时执行。
async function onAuthRequired() {
  const next = await platform.recover(used);
  await authenticate(next.token);
  used = next;
}
```

仅握手鉴权的连接保持原状，下次握手取新快照。服务端仅提示过期时不必重连。保留原始快照，不要复制、序列化或打印；忽略已被替换的连接事件。退出时停止重连、关闭连接并 `await session.logout()`，切换用户后创建新实例。

## 从 0.4.x 迁移到下一主版本（`[Unreleased]`）

以下为本次架构重构的破坏性变更：

| 原接口或行为                                 | 迁移方式                                                                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `import { createHttpClient } from 'fzkit'`   | 根入口现为零 Axios 依赖（导出 `session` + `sse`），请改从 `fzkit/http-client` 导入 `createHttpClient`                                                                                                  |
| `Credential` 仅含 4 个方法，刷新异常原样抛出 | 新增必选 `readonly active: boolean` 与 `assertActive(): void`（自定义实现/包装器需同步补齐）；刷新、映射与写入失败统一包装为 `CredentialError`（原始异常位于 `.cause`，可用 `isCredentialError` 判定） |
| 默认安全读请求 401 重放会重入用户拦截器      | 所有鉴权重放与通用重试均在单一传输协调层内完成，用户 request/response 拦截器与 `transformRequest` 严格只执行一次                                                                                       |
| `createHttpClient` 不限制跨域绝对 URL 注入   | HTTP 与 SSE 默认启用与 `attachAxiosSession` 一致的同源保护；跨域后端请在 `baseURL` 显式配置服务源                                                                                                      |
| 0.3.x 运行时 legacy 守卫与 Node 18 支持      | 移除已废弃的 legacy 选项报错守卫与 `SsePreparedRequest.terminalError`；运行环境要求 Node.js `>=20`                                                                                                     |

## 从 0.2.x / 0.3.x 迁移

这是一次破坏性变更。按凭据来源创建实例，把需要共享刷新结果的 HTTP、SSE 和 Socket.IO 客户端接入同一个实例。不要同时保留旧刷新拦截器。

| 原接口或行为                                                                                 | 迁移方式                                                                                                               |
| -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `getToken` / `getAccessToken`                                                                | 移到 `store.read`。沿用原 `Credential` 的首次加载和快照复用语义，传统 HTTP 用户不再每次请求回读存储                    |
| `setToken` / `clearToken`                                                                    | 用 `store.write(value)` 保存完整值，`value === null` 时清理。纯 Cookie 的清理回调用 `clear`                            |
| `refreshAccessToken`                                                                         | 移到 `createCredential({ refresh })`，移除刷新函数的存储副作用                                                         |
| `TokenRefreshManager`、`refreshManager`、`refreshScopeKey`                                   | 移除导入和配置，以共享的 `Credential` 实例划分刷新范围                                                                 |
| `runRefresh()`                                                                               | 主动续期使用 `credential.refresh()`；Socket.IO 等收到鉴权拒绝时用 `credential.recover(used)`，不要把每次拒绝都当成强刷 |
| `refreshCooldownMs`                                                                          | 不再按时间冷却。旧快照被拒绝时复用最新结果，新请求使用当前快照被拒绝时可以再次续期                                     |
| HTTP `refreshBufferMs`                                                                       | 移到 `createCredential`。旧 HTTP 旁路续期不阻塞请求，新版等待续期成功后发送                                            |
| `refreshFailureCodes` / `isRefreshFailure`                                                   | 在 `refresh` 或 `isExpired` 按服务契约判断。库不自动将刷新异常分类为登录失效                                           |
| `onAuthFailure` / `errorMessages`                                                            | `onExpired` 只处理确认失效，错误提示交给应用。HTTP 的 `onError` 按请求调用                                             |
| `AccessTokenDetail` / `AccessTokenResult` / `ErrorMessages`                                  | 删除旧类型导入。业务对象直接用 `T`，标准映射结果可用 `fzkit/session` 的 `CredentialToken`，空值另加 `null`             |
| 独立 SSE 的 `createAuthSession`、`getUsedToken`、`SseAuthSession`、`SseUnauthorizedDecision` | 改传 `credential`，`prepareHeaders` 不再接收第 4 个参数；续期异常关闭订阅，不再产生 `transient` 重连原因               |

旧版 HTTP 配置不能混用（运行时 legacy 选项报错守卫已移除，现由 TypeScript 类型定义与本迁移文档约束）。没有自动续期需求时可直接使用 `createHttpClient({ axiosConfig })`，通过默认或请求级 headers 提供静态鉴权。不要为静态 token 构造一个总是返回 `null` 的续期函数。

旧版 HTTP 的 `getAccessToken` 把 `expiresAt: 0` 视为未提供过期时间。`createCredential` 把 `0` 当作毫秒时间戳，表示已经过期。如果业务用 `0` 表示未知，请在 `resolve` 中转换，例如 `expiresAt: value.expiresAt === 0 ? undefined : value.expiresAt`。省略过期时间时，库仍会尝试读取 JWT 的 `exp`。

## HTTP 与 Axios

`createHttpClient` 从 `fzkit/http-client` 导入（根入口 `fzkit` 为零 Axios 依赖，仅导出 `session` 与 `sse`）。返回 Axios 实例和 `http.sse()`；已有 Axios 实例也可以通过 `fzkit/axios` 直接挂载凭据：

```ts
import axios from 'axios';
import { attachAxiosSession, type AttachAxiosSessionOptions } from 'fzkit/axios';

const instance = axios.create({ baseURL: '/api' });
const options: AttachAxiosSessionOptions = {
  accessTokenHeaderName: 'Authorization',
  accessTokenPrefix: 'Bearer',
  unauthorizedStatusCode: 401,
  skipRefreshUrls: ['/auth'],
  authReplayPolicy: { methods: ['GET', 'HEAD', 'OPTIONS'] },
  // 可选：通过业务成功响应判定是否需要刷新凭据
  shouldRefreshByResponse: (response) => (response.data as { code?: number })?.code === 40101,
};
const detach = attachAxiosSession(instance, platform, options);
```

停用时调用 `detach()`。只绑定可信服务专用实例。由于 Axios 默认按 LIFO 顺序执行 request 拦截器，若未禁用 `legacyInterceptorReqResOrdering`，请在注册业务 request 拦截器之前调用 `attachAxiosSession`，以确保协调层在业务拦截器之后、底层 adapter 之前运行。`createHttpClient` 与 `attachAxiosSession` 共享同一套传输协调核心：

- **统一管线**：鉴权注入、动态头刷新、鉴权重放与通用重试均位于用户 request 拦截器与 `transformRequest` 之后、纯 `dedupe` 与底层 adapter 之前。无论是否配置 `authReplayPolicy`，用户 request/response 拦截器（如 `res => res.data`）与 `transformRequest` 均严格只执行一次。
- **统一同源边界**：两个 HTTP 入口默认只对与实例 `baseURL` 同源（无页面环境仅允许相对路径）且不含 `user:pass@` 的请求注入主会话凭据。
- **自定义 adapter 边界**：请在 `axiosConfig.adapter` 或单次请求配置中传入自定义 `adapter`，不要在晚于协调层执行的 request 拦截器中覆写 `config.adapter`（例如禁用 `legacyInterceptorReqResOrdering` 后再注册的用户拦截器），否则会绕过传输协调层。
- **单次响应转换**：配置 `shouldRefreshByResponse` 或 `retryPolicy`（或候选鉴权拒绝响应进入重放判定）时，协调层执行单次 `transformResponse` 并屏蔽 Axios 二次转换，保证业务回调拿到已解析数据。
- **可取消退避与不可重放体保护**：`retryDelay` 等待期间响应 `signal` / `cancelToken` 立即中断；通用重试与鉴权重放均拒绝重放不可重用请求体（如一次性流）。单条请求内鉴权恢复最多 1 次，独立于 `retryPolicy.maxRetries` 计数。

### 鉴权失败后重放 HTTP 请求

两个 HTTP 入口默认只对**无请求体的 GET、HEAD、OPTIONS** 恢复凭据并重放，最多一次。再次收到 401 不会令整个凭据失效。显式鉴权头（含空串）和 Axios `auth` 不由凭据接管。

如果服务端保证先鉴权再执行业务，或接口允许重复提交，可以在客户端顶层设置 `authReplayPolicy: { methods: 'all' }`，允许写请求参与重放。**不提供请求级覆盖**。若只有部分接口满足条件，在顶层集中筛选即可：

```ts
import type { AuthReplayPolicy } from 'fzkit/http-client';

const authReplayPolicy: AuthReplayPolicy = {
  methods: ['GET', 'HEAD', 'OPTIONS', 'POST'],
  shouldReplay: ({ method, url }) => method?.toUpperCase() !== 'POST' || url === '/orders/search',
};

const http = createHttpClient({ credential: platform, authReplayPolicy });
await http.post('/orders/search', query);
await http.post('/payment', payment);
```

已有 Axios 实例改用 `attachAxiosSession(instance, platform, { authReplayPolicy })` 挂载，原两参数调用保持默认行为。上例中只有查询 POST 可以重放，支付 POST 保留原结果。

- `methods` 列表**替换**默认范围，不区分大小写；`[]` 禁用鉴权重放。显式列表与 `'all'` 均允许所选方法携带可重发的请求体。
- `shouldReplay` 只在候选请求遇到鉴权拒绝时同步调用一次，只能缩小范围。配置后必须明确返回 `true` 才恢复。返回 `false` 不调用 `recover`，保留原响应或错误，工厂继续处理业务响应。抛错会停止恢复并向调用方传播，工厂的 `onError` 按 `request` 通知一次。
- 按 Axios 转换后的请求体判断：字符串（含已序列化 JSON）、ArrayBuffer 及其视图、Blob/File 和标准 FormData 可以重发。一次性流、流式 multipart 和未知类型不重发。库不复制整个上传内容，**请求完成前不要修改表单、缓冲区或查询参数**。
- 鉴权恢复重放和通用重试都不重复执行用户 request/response 拦截器和 `transformRequest`。两个入口会复用首次发送时 `paramsSerializer.serialize` 生成的查询串。若发现查询参数在响应返回前被改写，保留原结果；恢复期间发现变化则取消重放。
- URL 自带用户名或密码、或与实例 `baseURL` 非同源时，不使用主会话注入或恢复。对于 `responseType: 'stream'`，决定恢复后会释放首次拒绝响应的流；策略否决时仍由调用方处理原响应流。
- 两个入口均支持 `accessTokenHeaderName`、`accessTokenPrefix`、`unauthorizedStatusCode`、`skipRefreshUrls`、`authReplayPolicy` 与 `shouldRefreshByResponse`。鉴权拒绝不转交通用 `retryPolicy`。本策略不影响发送前续期、网络或 5xx 重试、SSE 和 WebSocket。

**固定业务身份，单独更新追踪头。** 工厂重放时会再次调用 `headersProvider`。不要在其中根据当前页面状态生成租户标识或重新生成幂等键，否则同一笔操作可能落到其他租户或失去去重保障。把这些值固定在首次请求中，动态头不要覆盖同名字段：

```ts
const orders = createHttpClient({
  credential: platform,
  authReplayPolicy: { methods: ['POST'] },
  headersProvider: () => ({ 'X-Trace-ID': crypto.randomUUID() }),
});
await orders.post('/orders', order, {
  headers: { 'X-Tenant-ID': tenantId, 'Idempotency-Key': orderKey },
});
```

示例假定服务端按租户和幂等键去重。退出或切换租户时仍应主动取消在途请求，不能依赖重放策略撤回已经发出的操作。

### 工厂配置

以下为 `createHttpClient` 配置，不适用于挂载到已有实例的适配器：

| 字段                                          | 默认                       | 说明                                                                                                              |
| --------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `axiosConfig`                                 | 超时 `15_000` 毫秒         | 传给 `axios.create`                                                                                               |
| `credential`                                  | 无                         | HTTP 与 `http.sse()` 共用的凭据                                                                                   |
| `accessTokenHeaderName` / `accessTokenPrefix` | `Authorization` / `Bearer` | 自定义鉴权头，前缀为空时使用裸 token                                                                              |
| `headersProvider`                             | 无                         | 每次请求、重放和建连重新获取动态头，忽略同名鉴权头                                                                |
| `unauthorizedStatusCode`                      | `401`                      | 触发鉴权恢复的响应状态，也适用于 `http.sse()`                                                                     |
| `shouldRefreshByResponse`                     | 不触发                     | 对可恢复的 HTTP 成功响应识别业务失效信号，重放后交给业务钩子                                                      |
| `skipRefreshUrls`                             | `[]`                       | 按完整路径或路径前缀跳过响应恢复。`/auth` 匹配 `/auth/login`，不匹配 `/authorization`。不跳过首次注入或按时间续期 |

### 重试与请求合并

```ts
const http = createHttpClient({
  axiosConfig: { baseURL: '/api' },
  credential: platform,
  retryPolicy: {
    maxRetries: 2,
    // shouldRetry / retryDelay 可自定义
  },
  dedupePolicy: {
    enabled: true,
    // generateKey 可自定义
  },
});
```

| 字段                       | 默认                                                   | 说明                                                        |
| -------------------------- | ------------------------------------------------------ | ----------------------------------------------------------- |
| `retryPolicy.maxRetries`   | `0`                                                    | 最大重试次数（不含首次；向下取整；硬上限 10）               |
| `retryPolicy.shouldRetry`  | 网络错误或 5xx（取消不重试）                           | 是否重试                                                    |
| `retryPolicy.retryDelay`   | 指数退避，上限 30s                                     | 重试延迟；非有限/负数按 0ms；回调抛错停止重试并走 `onError` |
| `dedupePolicy.enabled`     | `false`                                                | 是否启用 in-flight GET 合并                                 |
| `dedupePolicy.generateKey` | 方法、地址和解析选项、响应类型、查询、请求头和鉴权指纹 | 合并 key                                                    |

补充：

- 鉴权失败（`unauthorizedStatusCode`）优先于通用 `retryPolicy`。通用重试独立生效，开启前需确认网络失败或 5xx 后重复发送的业务风险。
- dedupe 仅对 GET 生效。带请求体、使用 `responseType: 'stream'` 或自定义参数序列化器的 GET 独立发送；不同响应类型或 URL 解析选项不会共用同一个默认合并键。
- 请求级可用 `{ dedupePolicy: { enabled: false } }` 覆盖客户端级开关
- 鉴权重放与通用重试要求查询能可靠核对；带 getter 等无法安全快照的参数不阻止首次请求，但不会透明重放或重试。
- 请求级只能覆盖 `enabled`，不能改 `generateKey`
- dedupe 在 adapter 层生效，覆盖 `http(url)` / `http.get` / `http.request` 等入口
- 内部 refresh / retry 在失败后 pending 已清理，可正常重放，不会自死锁

#### dedupe 语义边界

- **合并粒度**：仅 in-flight；请求结束后相同 key 会重新发起
- **默认 key**：`method + baseURL + url + allowAbsoluteUrls + responseType + responseEncoding + stableParams + headersProvider 快照 + 鉴权指纹`
  - `headersProvider` 快照：只纳入 provider 返回值（已剔除鉴权 header），不含调用方 `config.headers`
  - 鉴权指纹区分主会话版本、显式身份和空鉴权头。使用 Axios `auth` 时不合并。
  - 未配置 `headersProvider` 时 provider 段为空
  - 自定义 `generateKey` 若不隔离身份，不同 token 的同 URL GET 可能被合并
- **取消**：
  - 每个消费者的 `signal` / `cancelToken` 只取消自己
  - 使用引用计数；全部消费者都离开后，才 abort 底层 shared 请求
  - 已取消的请求不会创建 shared，避免孤儿请求
- **超时**：
  - 每个消费者按自己的 `timeout` 做本地超时
  - shared 物理超时取当前参与者中的 `max(timeout)`
  - 任一参与者 `timeout === 0`（显式关闭）时，shared 不强制超时
  - 客户端默认 `timeout: 15_000`，未单独配置时会按该值参与 max 计算
- **响应隔离**：
  - 成功响应深拷贝 `data`
  - 失败时 `error.response.data` 也会深拷贝隔离
  - `onBusinessResponse` 返回完整响应替换时，也会深拷贝 `data`
  - HTTP 鉴权恢复失败时，每个请求分别收到错误
  - `headers/status/request` **不保证**引用共享（axios 管线可能重建）；仅保证 `data` 隔离
- **params 序列化**：默认 key 稳定支持 plain object / array / `URLSearchParams` / `Date` / `Map` / `Set`；循环引用会抛出可控错误
- **网络侧 config**：底层请求以首个创建 shared 的 leader config 为准（除 cancel/timeout 外）

### 业务钩子

| 字段                 | 说明                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `onBusinessResponse` | 成功响应拦截：`void` 继续，`Error` / throw 失败，完整 `AxiosResponse` 替换响应 |
| `onError`            | 请求失败 / 刷新失败钩子，可替换错误；`return Error` 与 `throw` 都会进入该钩子  |

使用 `createCredential` 时，请求发送前等待续期失败和收到 401 后恢复失败都会以 `CredentialError`（`code: 'refresh-failed' | 'expired'`，原始异常在 `.cause`）抛出，并以 `context.type === 'refresh'` 通知 `onError`。多条请求共享一次失败的续期时，每条请求各通知一次。首次读取 `store.read()` 失败和业务请求本身失败则归为 `'request'`。

共享续期失败时，HTTP 为每条请求单独复制错误（含 `CredentialError.cause` 中的 `AxiosError` 及其 `response.data`），保留取消标记、原型和标准错误属性。JavaScript 类的 `#` 私有字段无法复制；如需在 `onError` 中读取业务错误码，请使用公开数据属性，不要依赖访问私有字段的方法。

```ts
const http = createHttpClient({
  axiosConfig: { baseURL: '/api' },
  credential: platform,
  onBusinessResponse: (response) => {
    const data = response.data as { code?: number; message?: string };
    if (data.code !== 0) {
      return new Error(data.message ?? 'business error');
    }
  },
  onError: (error, context) => {
    console.error(`[${context.type}]`, error.message);
  },
});
```

### 请求级如何临时关闭 dedupe？

```ts
await http.get('/profile', {
  dedupePolicy: { enabled: false },
});
```

### 如何跳过凭据注入？

可以继续用同一个 `createHttpClient`：

```ts
// 不注入主会话 token，不影响浏览器的 Cookie 策略
await http.get('/public/config', {
  headers: { Authorization: '' },
});

// 会话无关（可带主会话 token，但 401 不登出）
// 配置 skipRefreshUrls: ["/auth/login"]
await http.post('/auth/login', body);
```

### 请求级 `dedupePolicy` 的类型从哪来？

请求级 `dedupePolicy` 只存在于 `createHttpClient` 返回实例的请求配置类型
（`FzkitAxiosRequestConfig`，从 `fzkit/http-client` 导出）中：实例方法经类型交叉
提供该字段，不再通过 `declare module "axios"` 全局扩展，因此普通
`axios.create()` 实例的请求配置不接受它。该字段只对 `createHttpClient`
创建的实例有运行时效果。

## SSE

`createHttpClient()` 返回的实例提供 `http.sse()`。它使用 Fetch 与 ReadableStream，不经过 Axios 的 adapter、interceptor、retry、dedupe 或响应转换链路。

### 最常用：会话感知的流式请求

```ts
const http = createHttpClient({
  axiosConfig: { baseURL: 'https://api.example.com/v1' },
  credential: platform,
  headersProvider: () => ({ 'x-device-id': deviceId }),
});

const sub = http.sse('/events', {
  params: { conversationId }, // → /events?conversationId=…（axios 序列化语义）

  lastEventId: savedCursor, // 断点续传：每次（重）连都带 Last-Event-ID
  connectTimeoutMs: 10_000, // 建连超时 → 可恢复重连
  idleTimeoutMs: 60_000, // open 后 60s 无字节 → 判定断线重连
  maxRetries: 10, // 收到消息会归零重试计数

  onOpen: (response) => {
    console.log(response.status, sub.state); // sub.state === 'open'
  },
  onMessage({ event, data }) {
    if (event === 'delta') render(data);
    else if (event === 'done') sub.close();
  },
  onRetry({ attempt, delayMs, reason }) {
    console.log(`${reason}，${delayMs}ms 后第 ${attempt} 次重连`);
    if (attempt > 5) sub.close(); // 在 onRetry 内调用 close() 可中止本次重连
  },
  onError(error) {
    console.error(error.message, error.status, error.url); // SseError 带 url/status
  },
  onClose(reason) {
    if (reason === 'error') showToast('流已断开');
  },
});

sub.state; // 'connecting' | 'open' | 'retrying' | 'closed'（连接状态指示）
sub.lastEventId; // 最新确认游标，可持久化
sub.close(); // 手动关闭：onClose 收到 'manual'，只触发一次
```

- 支持 `GET`、`POST`、`params`（axios 序列化语义）和受控的 Fetch 字段；现代浏览器和 Node.js 20+ 内置 fetch 可直接使用，更早运行环境需注入兼容的 `fetch`。
- `body` 走 fetch 原生语义（字符串 / Blob 等，不经过 axios 转换链）；对象用 `json` 快捷选项自动序列化，显式 `body` 与 `content-type` 优先。
- 订阅对象提供 `state`，可用于连接状态指示；在 `onRetry` 回调内调用 `close()` 可中止本次重连。
- 每次建连从凭据实例获取快照，`http.sse()` 重新调用 `headersProvider`。与 HTTP 一致，SSE 默认启用同源凭据保护：跨域或无 `baseURL` 的绝对地址（无页面来源环境）不注入主会话 token，也不触发恢复。仅 GET 可在建连鉴权失败时恢复一次；建流成功后复位。绑定凭据的 POST 默认不开启传输重连。
- 鉴权拒绝优先于传输重连。即使 `unauthorizedStatusCode` 设为 429 或某个 5xx，无法恢复鉴权时也会通知订阅并关闭，不会自动重发 POST。
- 默认在网络异常、EOF、429、5xx 后指数退避重连（1s ~ 30s）；`reconnect: false` 关闭传输重连，`maxRetries` 限制重试次数，`retryDelay` 可完全定制延迟（抛错视为终态失败）。
- 服务端 `retry:` 提示约束 EOF 与空闲超时后的重连时机（缺失时退回指数退避）；网络错误类重连不受提示抬升延迟。
- `connectTimeoutMs` 限制"发起请求到收到响应头"的时长，`idleTimeoutMs` 限制 open 后无字节到达的时长；两者超时都按可恢复错误触发重连。
- POST 自动重连只支持可重放 body；`ReadableStream` body 必须设置 `reconnect: false`。
- `onMessage` 接收所有事件；未声明 `event:` 时事件名为 `message`，data 保留原始字符串。默认异步处理器不保证按序完成；`sequentialMessages: true` 可串行处理并暂停读取形成背压。
- `onOpen` / `onMessage` 处理器出错（同步 throw 或异步 rejection）会通过 `onError` 上报；`onOpen` 失败会终态关闭订阅，`onMessage` 失败不会中断流。`onRetry` / `onError` / `onClose` 为通知型回调，内部异常被忽略。
- `credential` 模式（包括 `http.sse()` 和独立 SSE）：`recover()` 失败只通知订阅级 `onError`，随后 `onClose('error')`，即使是临时网络错误也不会自动重连。`SseError.cause` 保留原始异常，`status` 不沿用触发刷新的 401。应用可按实际原因重新订阅；订阅关闭本身不代表登录失效。
- `SseError` 携带 `status` 与最终请求 `url`，便于多订阅场景排障。

### 断点续传

```ts
const subscription = http.sse('/events', {
  lastEventId: savedCursor, // 从持久化游标恢复
  onMessage(event) {
    if (event.id) saveCursor(event.id); // 或直接读 subscription.lastEventId
    console.log(event.event, event.data);
  },
});

subscription.lastEventId; // 当前已确认的事件 id（服务端 id 或播种值）
```

每次（重）连都会带上 `Last-Event-ID`，服务端按游标续传。

### AI 对话流（OpenAI 兼容）

`http.sse` 天然匹配 OpenAI Chat Completions 的流式形态（POST + `text/event-stream` + 逐条 `data: <JSON>`）：

```ts
const openai = createHttpClient({
  axiosConfig: { baseURL: 'https://api.openai.com/v1' },
});

function streamChat(messages: Array<{ role: string; content: string }>): Promise<string> {
  return new Promise((resolve, reject) => {
    let full = '';
    const sub = openai.sse('/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      json: {
        model: 'gpt-4o',
        messages,
        stream: true,
        stream_options: { include_usage: true },
      },
      // LLM 流重放成本高（重复计费 + 重复输出）：关闭自动重连，由调用方决定何时重试
      reconnect: false,
      idleTimeoutMs: 60_000,
      onOpen(response) {
        console.log(response.headers.get('x-request-id')); // 排障用
      },
      onMessage({ data }) {
        if (data === '[DONE]') return sub.close(); // 流结束哨兵
        const chunk = JSON.parse(data); // data 是原始 JSON 字符串
        const delta = chunk.choices?.[0]?.delta?.content;
        if (delta) full += delta;
        if (chunk.choices?.[0]?.finish_reason === 'stop') sub.close();
        // include_usage 时结尾还有一条 choices 为空的 usage chunk，可选读 chunk.usage
      },
      onError(error) {
        reject(error);
      },
      onClose(reason) {
        resolve(full); // 可结合 reason 判断流是否完整结束（manual/stop 为正常）
      },
    });
  });
}
```

- 静态 key 仅在可信服务端使用。自建网关可绑定 `credential`；POST 遇到 401 不会自动重发。
- 同形态的 OpenAI 兼容服务（DeepSeek / Ollama / LM Studio 等）复用同一段代码，换 `baseURL` 与 `model` 即可。
- `data` 保持原始字符串、`JSON.parse` 由调用方完成：不同服务的 chunk 形状不同，自动解析容易误导；需要时自己包 3 行即可。

### 独立使用（零 axios 依赖）

无需 Axios 即可使用 `fzkit/sse`。不需要鉴权时省略 `credential`：

```ts
import { createSseClient } from 'fzkit/sse';

const sse = createSseClient({ credential: platform });
const subscription = sse('/events', { onMessage(event) {} });
```

`prepareHeaders` 可自定义请求头；`resolveUrl` 可注入自定义 URL 解析（含 params 处理）。独立路径下 `params` 不会被自动序列化。

## 测试

```bash
yarn workspace fzkit test
```

测试分层与覆盖说明见 [`tests/README.md`](./tests/README.md)。

## License

MIT
