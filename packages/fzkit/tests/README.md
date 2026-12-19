# fzkit 测试说明

本目录按 **unit / integration** 分层组织测试。用户文档见上级 [`README.md`](../README.md)。

## 如何运行

```bash
yarn workspace fzkit test
yarn workspace fzkit test:watch
```

## 测试基建原则

- integration 使用**真实 axios 实例**
- 只替换传输层（`adapter`），不伪造 `AxiosInstance` / interceptors
- 错误对象是真实 `AxiosError`
- unit 测试不 mock axios 模块，直接验证纯函数
- SSE 测试例外：SSE 传输层本身不经过 axios，用 `fetch` mock（`test-utils/sse-test-utils.ts`）验证流生命周期与鉴权恢复；鉴权会话装配仍走真实 `createHttpClient`
- 目标是验证真实行为，而不是“假绿”

测试基建入口：[`test-utils/http-test-server.ts`](./test-utils/http-test-server.ts)

## 目录结构

```
tests/
├── unit/                 # 纯函数 / 工具逻辑
│   ├── error.test.ts
│   ├── refresh.test.ts
│   ├── retry-policy.test.ts
│   ├── session-core.test.ts
│   ├── sse-utils.test.ts
│   └── token.test.ts
├── integration/          # createHttpClient 行为编排
│   ├── core.test.ts
│   ├── auth-refresh.test.ts
│   ├── headers-provider.test.ts
│   ├── retry.test.ts
│   ├── dedupe.test.ts
│   ├── hooks.test.ts
│   ├── edge-cases.test.ts
│   ├── credential-transport.test.ts
│   ├── axios-adapter.test.ts
│   ├── proactive-refresh.test.ts
│   └── sse.test.ts       # SSE 订阅生命周期 / 鉴权恢复 / 重连策略（fetch mock）
├── test-utils/
│   ├── http-test-server.ts
│   └── sse-test-utils.ts
└── README.md
```

## 分层约定

| 目录           | 职责                        | 原则                                        |
| -------------- | --------------------------- | ------------------------------------------- |
| `unit/`        | 工具函数与策略纯逻辑        | 不经过完整 axios 拦截器链路；边界矩阵放这里 |
| `integration/` | `createHttpClient` 集成行为 | 使用真实 axios，只 mock 网络响应            |

## 集成测试按主题拆分

| 文件                             | 覆盖主题                                                    |
| -------------------------------- | ----------------------------------------------------------- |
| `core.test.ts`                   | axiosConfig 透传、token 注入、基础错误透传                  |
| `auth-refresh.test.ts`           | 401/业务失效、并发与迟到请求、共享凭据和显式身份隔离        |
| `auth-replay.test.ts`            | 两个 HTTP 入口的鉴权重放策略、请求体复用、取消与回调异常    |
| `auth-replay-boundaries.test.ts` | 重放的业务身份、退出与取消、查询参数、响应流释放            |
| `auth-replay-dedupe.test.ts`     | 共享发送后的重放校验、消费者隔离与合并兼容性                |
| `headers-provider.test.ts`       | 动态 headers 注入与覆盖规则                                 |
| `retry.test.ts`                  | 通用 retryPolicy，以及 401 优先于通用重试                   |
| `dedupe.test.ts`                 | in-flight GET 合并、请求级开关、与 refresh/retry 交互       |
| `hooks.test.ts`                  | `onError` / `onBusinessResponse`                            |
| `edge-cases.test.ts`             | skipRefresh、空 token、refresh 失败语义、回调错误透传等边界 |
| `credential-transport.test.ts`   | 跨协议恢复、Cookie 版本隔离、请求重放范围和旧配置拒绝       |
| `axios-adapter.test.ts`          | 挂载与移除、取消、服务地址和鉴权重放                        |
| `proactive-refresh.test.ts`      | 提前刷新窗口、短期凭据、业务重试隔离与跨协议写回            |
| `sse.test.ts`                    | SSE 建连/重连/超时/鉴权恢复/回调契约/URL 与 params 语义     |

## 单元测试

| 文件                   | 覆盖主题                                                          |
| ---------------------- | ----------------------------------------------------------------- |
| `error.test.ts`        | `normalizeError` / `invokeOnError`                                |
| `refresh.test.ts`      | 请求路径匹配和跳过响应恢复                                        |
| `session-core.test.ts` | 完整对象写回、快照身份、失效通知和退出竞态                        |
| `retry-policy.test.ts` | `defaultShouldRetry` / `defaultRetryDelay` / `resolveRetryPolicy` |
| `sse-utils.test.ts`    | SSE URL 拼接（axios 语义）/ headers 合并 / 重连延迟计算           |
| `token.test.ts`        | 鉴权头格式、动态请求头过滤和合并指纹                              |

## 维护约定

1. **新用例先判断层级**  
   纯函数边界 → `unit/`；拦截器/刷新/重试编排 → `integration/`。

2. **integration 必须走真实 axios**  
   不允许再引入手写 `MockAxiosInstance` 替身。

3. **按主题放文件，不往单文件堆**  
   主流程按 `core / auth-refresh / headers / retry / dedupe / hooks` 拆分。

4. **避免跨文件重复断言**  
   工具函数矩阵不在 integration 再铺一遍。

5. **文档只维护本文件**  
   包根 README 不维护详细测试清单。
