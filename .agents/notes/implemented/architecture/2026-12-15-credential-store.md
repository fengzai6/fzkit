# Agent Note: 泛型存储与传输快照的边界

Status: implemented

## Problem

应用持久化的业务对象含有效期等字段，仅写回字符串会丢失这些字段。多个协议分别判断过期时间也不能保证发起上传前拿到同一份续期结果。

## Decision

沿用[跨协议凭据与刷新结果的边界](./2026-12-15-session-credentials.md)的实例隔离与协议职责。业务类型仅进入 `store`、`refresh`、`resolve`，传输层只使用不可变快照。`resolve` 先提取 token 和过期时间，完整原值写入成功后才发布新快照。退出时先停用实例，再等待已开始的写入，最后写入 `null`。

`refreshBufferMs` 默认 `0`。读取已进入窗口的初始值时等待续期；新结果本身已进入窗口时，该版本按实际到期时间续期，防止连续读取反复刷新。不同协议按实例合并刷新。HTTP 只重试已经由本客户端准备好的请求，不把独立刷新请求抛出的 Axios 错误交给业务重试策略。

`getCredential()` 既可能读取存储，也可能发起或等待续期。只有凭据层知道当前调用走了哪个分支，因此由它向 HTTP 传递本次续期失败的来源。HTTP 按请求调用一次 `onError`，不按共享的错误对象或错误文案推断来源。

## Alternatives considered

保留 HTTP 冷却机制有利于原客户端迁移，但无法等价表达基于快照身份的恢复。并列两种写回回调改动较小，却无法统一业务类型，清理时还需额外规定优先级。

## Consequences

应用可以直接持久化业务对象，协议适配器不依赖业务字段。原 HTTP 管理器和回调需要按[迁移指南](../../../../packages/fzkit/README.md#从-02x--03x-迁移)替换。等待提前刷新增加窗口内请求的延迟；续期失败会阻止当次发送，临时异常不清理会话。旧版冷却参数会被拒绝，应用不能依靠外部存储变化隐式替换当前快照。

## Testing

`yarn type-check`、`yarn test`（31 个文件、488 项）、`yarn build` 和 `yarn workspace fzkit check:package` 通过。交叉使用 ESM 和 CommonJS 的会话与 HTTP 入口，验证续期返回 503 时每条等待请求只收到一次 `refresh`，不发送业务请求、不触发业务重试。`examples/session-browser` 的 `npm test` 通过 3 个场景，覆盖服务隔离、原生 WebSocket 与 HTTP 合并刷新、报表订阅和 HttpOnly Cookie。Socket.IO 未做真实客户端验证。
