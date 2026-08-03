# HTTP Client SSE Phase 1 启动提示词

将以下内容作为后续实现 Phase 1 SSE 时的启动提示词：

```text
请执行 fzkit HTTP Client SSE Phase 1 实施计划。

先阅读并严格遵循：
1. docs/superpowers/specs/2026-07-30-http-client-sse-summary.md
2. docs/superpowers/plans/2026-08-03-http-client-sse-phase-1.md

设计和实施计划已确认，不要重新设计或扩大范围。实现前先检查 git status；工作区中可能存在未跟踪的 .codegraph/，不要修改、暂存或提交它。

执行方式：按计划的 Task 1 至 Task 4 顺序推进。每个 Task 均遵循 TDD：先写失败测试、确认失败、最小实现、运行对应测试、检查后再提交。不要跳过计划中的验证步骤。

Phase 1 核心边界：
- 使用 fetch + ReadableStream + eventsource-parser；不要将 SSE 放入 Axios adapter/interceptor 链。
- http.sse() 支持 GET/POST、受控 Fetch 参数、可重放 body、回调式 onMessage、基础重连。
- 复用 fzkit 主会话 token、显式 auth 隔离、headersProvider、skipRefreshUrls、401 recovery 与 onAuthFailure 语义。
- 不实现 onEvent、onComment、async iterator、公开连接 state、idle timeout、server retry:、bodyFactory、全量 RequestInit 或 Axios/FETCH 统一 header builder。
- 不修改或生成全局 axios d.ts 声明；返回类型通过 HttpClientInstance 局部扩展。

完成后必须运行：
yarn workspace fzkit test
yarn workspace fzkit type-check
yarn workspace fzkit build
yarn workspace fzkit check:package

报告每个任务的提交、改动文件和验证结果；如遇需求与计划冲突、缺失 API 或不明确的业务语义，停下来向用户确认，不要猜测。
```

## 已确认基线

- SSE 分阶段设计提交：`8510924 docs: refine phased SSE design`
- Phase 1 实施计划提交：`7d441a7 docs: add SSE phase one implementation plan`
