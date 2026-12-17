# 统一凭据 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 用一份完整业务值和一套刷新流程服务所有传输协议。

**Architecture:** 泛型限于工厂和存储。传输层通过现有 `Credential` 与快照接口工作，HTTP 不再创建第二个管理器。

**Tech Stack:** TypeScript、Axios、Vitest、tsdown、Yarn。

**Spec:** [跨协议凭据](../specs/2026-12-15-credential-design.md)

## Global Constraints

不新增运行时依赖，不引入全局 Axios 类型扩展，保留无 Axios 的独立会话入口。以下源码路径相对 `packages/fzkit/`。

## Review Focus

- 短有效期刷新结果不能引起连续读取反复刷新。
- 写入失败不能发布新快照，退出不能被迟到结果覆盖。
- 迟到的 401 复用新快照；相同 token 也按版本区分。
- 显式身份、带请求体的请求和 POST 不被鉴权重放。
- 旧配置不可静默降级为匿名请求。

### 1. 泛型读写和时间策略

- [x] 在 `tests/unit/session-core.test.ts`、`tests/integration/proactive-refresh.test.ts` 验证 `expect(writes).toEqual([next, null])`、`expect(refresh).toHaveBeenCalledTimes(1)` 和写入失败后的旧快照。
- [x] 运行 `yarn vitest run session-core proactive-refresh`，确认现有实现不支持新契约。
- [x] 修改 `src/session/index.ts` 的 `createCredential<T>(options: CredentialOptions<T>): Credential`，实现映射、写回和按需提前刷新；复跑上述用例。

### 2. 唯一恢复路径

- [x] 更新 `tests/public-entry.test.ts`、`tests/integration/credential-transport.test.ts`，验证 `expect(Object.keys(httpClientEntry).sort()).toEqual(['SseError', 'createHttpClient'])` 及旧配置拒绝行为，先运行 `yarn vitest run public-entry credential-transport`。
- [x] 调整 `src/http-client/create-http-client.ts`、`src/http-client/sse/create-sse-client.ts`、`src/sse/index.ts` 和相关类型工具，移除旧管理器，迁移 `tests/` 内协议与并发断言。
- [x] 运行 `yarn test` 和 `yarn type-check`，检查版本隔离、重放次数、取消和错误传播。

### 3. 消费者验证

- [x] 修改 `scripts/check-package-types.ts` 与 `scripts/check-package.mjs`，覆盖业务对象类型、错误配置与无 Axios 加载。
- [x] 更新 `README.md`、`CHANGELOG.md` 和 `../../examples/session-browser/client.js`，用真实导出运行示例。
- [x] 运行 `yarn build`、`yarn check:package` 和示例目录的 `npm test`，确认 ESM、CJS、类型及浏览器行为。
