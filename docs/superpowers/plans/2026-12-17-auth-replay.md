# HTTP 鉴权重放 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 两个 HTTP 入口仅在客户端顶层配置鉴权重放，按方法和业务条件筛选，不改变 `0.4.0` 默认行为。

**Architecture:** 两个 HTTP 入口共享重放判断。协议适配层负责请求体、取消、身份及次数约束，`Credential` 仍只管理凭据。

**Tech Stack:** TypeScript、Axios、Vitest、Yarn。

**Spec:** [HTTP 鉴权重放策略](../specs/2026-12-17-auth-replay-design.md)

## Global Constraints

不新增依赖，不扩展全局 Axios 类型。以下路径相对 `packages/fzkit/`。发布目标 `0.4.1`，合入前记入 `Unreleased`。

## Review Focus

- 默认 POST 与带请求体的 GET 不恢复；回调只能缩小方法范围，调用点不能覆盖策略。
- 写请求的序列化、加密等转换只执行一次。
- 一次性流不恢复，不能进入通用重试。
- 并发拒绝共享续期；重复拒绝不循环，取消不再发送。
- 显式身份、跳过路径及 SSE 不受开关影响。

### Task 1: HTTP 工厂与共享判断

- [x] 在 `tests/integration/auth-replay.test.ts` 为两个入口建立相同的策略用例：默认、`'all'`、混合大小写方法列表、空列表、同方法不同路径、回调否决和抛错、请求配置不能覆盖顶层策略。断言实际发送次数、凭据恢复次数和最终结果；成功响应不调用回调。运行 `yarn workspace fzkit vitest run auth-replay` 确认新增场景失败。
- [x] 在 `src/http-client/types/http-client-options.ts` 定义 `AuthReplayPolicy`（`methods?: 'all' | readonly string[]`、`shouldReplay?: (config: Readonly<AxiosRequestConfig>) => boolean`），从 `src/http-client/index.ts` 导出。不修改请求级配置类型。
- [x] 在 `tests/integration/credential-transport.test.ts` 补默认与显式开放的对照，断言 `expect(refresh).toHaveBeenCalledOnce()`、`expect(transformRequest).toHaveBeenCalledOnce()` 和两次发送的请求体相同。覆盖业务失效、二次拒绝、不可重发的流、跳过路径、取消和 SSE POST。
- [x] 运行 `yarn workspace fzkit vitest run credential-transport`，确认新配置尚不生效。
- [x] 在 `src/http-client/resolve-http-client-options.ts` 读取顶层策略。扩展 `src/http-client/utils/can-replay.ts` 的 `canReplay(config: AxiosRequestConfig, policy?: AuthReplayPolicy): boolean`，分离方法与请求体预筛选、拒绝后的回调判断。`src/http-client/create-http-client.ts` 的成功与失败响应路径复用同一判断，避免重复转换已处理的写请求体。
- [x] 复跑上一步测试及 `retry`、`proactive-refresh`，确认重试来源和次数不变。

### Task 2: 现有 Axios 实例与验收

- [x] 在 `tests/integration/axios-adapter.test.ts` 覆盖默认拒绝、显式开放、流、显式身份、取消和并发恢复。运行 `yarn workspace fzkit vitest run axios-adapter`，确认新增开放用例失败。
- [x] 在 `src/axios/index.ts` 为 `attachAxiosSession` 增加可选第三参数 `{ authReplayPolicy?: AuthReplayPolicy }`，使用共享判断。两参数调用不变，401 被 `validateStatus` 接受或拒绝时均尊重顶层方法限制和回调否决。复跑 `auth-replay` 与 `axios-adapter`。
- [x] 在 `scripts/check-package-types.ts` 验证两个入口的顶层类型、旧调用、错误配置及请求级配置不暴露重放选项。更新 `README.md`、`CHANGELOG.md` 和现有跨协议决策记录，说明筛选规则、两种入口和不可重放原因。
- [x] 仓库根目录运行 `yarn type-check`、`yarn test`、`yarn build`、`yarn workspace fzkit check:package`，验证包导出和无 Axios 消费者；本地服务核对实际请求次数、身份与请求体，完成审查。

## 验收记录

- 独立审查发现的身份覆盖、业务拦截器重复加密、适配器清空请求体三类问题均已通过失败用例复现并修复。两个入口共同验证这些条件。
- 通过类型检查、550 项测试、构建、包消费者检查和 3 项浏览器验收。
- 本地 HTTP 服务核对两个入口在 Axios HTTP 和 Fetch 适配器上的 40 个场景，包括实际发送次数、鉴权头、动态头、请求体和重复拒绝。
