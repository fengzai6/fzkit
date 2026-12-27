# Agent Note: 跨协议凭据与刷新结果的边界

Status: implemented

## Problem

一个用户可能同时访问独立服务，也可能通过 HTTP、WebSocket 和 SSE 使用同一凭据。仅按客户端合并会重复刷新；按用户全局合并则会把不同服务的凭据混用。

## Decision

同一 Credential 实例共享刷新和快照，Session 只聚合退出。各适配器保留实际发送时的快照，旧会话不可复用。协议层判断服务端信号和重放安全性，已有长连接不因 HTTP 刷新而主动断开。刷新走独立客户端，避免刷新请求等待自身。

业务对象的读写、提前刷新和快照发布顺序见[泛型存储与传输快照的边界](./2026-12-15-credential-store.md)。

会话入口不引入 Axios，发布包校验从独立目录验证无 Axios 的 ESM、CJS 和类型解析。HTTP 工厂与已有 Axios 实例默认只自动恢复无请求体的 GET、HEAD、OPTIONS。

两个 HTTP 入口只从客户端读取 `authReplayPolicy`。`methods` 选定范围，`shouldReplay` 在鉴权拒绝后进一步筛选。服务端能否保证业务未执行由应用判断，库只对可重复发送的请求体使用原快照恢复一次，不重复转换已处理的写请求体。SSE 不继承此策略。

在 Axios 完成请求转换后核对实际身份、方法、地址、查询参数和请求体引用。两个 HTTP 入口共用同一传输协调层，所有鉴权重放（含未配置策略的安全读请求）与通用重试均不重复执行用户拦截器或 `transformRequest`。确认丢弃拒绝响应时，在等待续期前释放响应流；保留原结果时由调用方消费。

传输协调层、公开 `Credential` 契约及根门面分工详见[统一 HTTP 传输协调层与公开会话契约](./2026-12-27-http-pipeline-and-session-contract.md)。

两个 HTTP 入口用属性描述符核对 `paramsSerializer` 的实例字段和原型方法，遇到无法安全读取的访问器时保留首次结果。自定义 `serialize` 复用首次生成的查询串，原配置和适配器收到的临时配置都参与校验。收到响应时发现改动则保留原结果，等待续期时发现改动则取消重放。

查询快照和默认合并键通过原生方法识别跨 realm 的 `Date`、`URLSearchParams`、`Map` 和 `Set`。重放按原顺序检查条目和嵌套值，避免改变请求含义。默认合并键按查询参数名、Map 键或 Set 元素稳定排序，同名查询参数保留相对顺序。

HTTP 工厂和 `http.sse()` 用实发地址的路径匹配 `skipRefreshUrls`，忽略查询串和片段。同源且路径以完整的 `baseURL` 路径段开头时，也匹配去掉该前缀的路径。HTTP 由 Axios 拼接地址，空地址或省略地址时使用完整的 `baseURL`。SSE 保留传入的绝对地址，普通重连重新解析动态地址，鉴权恢复复用本次被拒的目标。

SSE 默认头按 `common`、当前方法、顶层头的顺序覆盖。方法分组只用于选取请求头，`false` 和 `null` 会清除低优先级的同名头。鉴权头显式设为 `false` 时跳过凭据注入。

重放时重新获取动态追踪头，并在等待结束后通过公开的 `credential.assertActive()` 检查会话是否仍有效。租户、幂等键等业务标识应由应用在首次请求时固定，不从可变化的全局状态重新生成。为避免复制整个上传缓冲区，调用方在请求完成前不得修改可变请求体。

## Testing

在仓库根目录运行 `yarn workspace fzkit test tests/unit/refresh.test.ts tests/unit/replay-query.test.ts tests/integration/auth-replay-boundaries.test.ts tests/integration/credential-transport.test.ts tests/integration/sse.test.ts`，覆盖路径边界、跨 realm 查询与合并、两入口序列化器变化、默认头和重连地址。

## Alternatives considered

默认允许全部方法能减少接入配置，但会让现有项目在升级后重发写操作。逐请求覆盖便于声明例外，却使同一服务的规则分散在调用点。客户端统一筛选可以让共享凭据的不同服务各自决定是否重放。

凭据模式下 SSE 续期失败时，自动重连能减少短时断网的影响，但 `Credential` 不区分可恢复失败与已清理状态。由订阅的 `onError` 接收原始原因并关闭该订阅，应用按业务决定是否重试，避免误用建连 401、重复上报或持续重试失效凭据。

保留单一 HTTP 工厂可以少配置，但已有客户端和 WebSocket 不能独立复用。让凭据变更自动触发所有连接重建可以简化部分服务的鉴权，却会打断只校验握手的服务并丢失订阅。

## Consequences

应用负责按服务建立可信边界，退出后新建凭据，并自行处理协议级重连和跨标签页协调。独立凭据若共享轮换的刷新令牌，必须由应用的续期接口协调，不能直接互用刷新结果。

历史核对：此前没有同主题决策笔记。原 SSE 分阶段设计保留为背景，其第一阶段传输与会话分层仍适用。
