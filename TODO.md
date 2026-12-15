# fzkit 待办

## 当前状态

- `fzkit@0.2.1` 已发布，提供 `fzkit`、`fzkit/http-client`、`fzkit/sse` 三个入口，支持 ESM、CJS 和类型声明。
- 工作区的 401 刷新冷却调整尚未发布，详见 [变更记录](./packages/fzkit/CHANGELOG.md#unreleased)。
- 发布约定：变更同步写入 `packages/fzkit/CHANGELOG.md` 的 `[Unreleased]`；发布 = 版本 bump + 段落落日期 + `vX.Y.Z` tag，npm 发布（Trusted Publishing）与 GitHub Release 由 Actions 自动完成，已随 `v0.2.0` 验证
- CI 与 `v*` tag 发布工作流已覆盖；README 含 SSE 会话感知与 OpenAI 兼容示例

## P0 - 消费者验证与业务迁移

- [x] 在独立项目安装 `fzkit@0.2.0`，验证三入口的 ESM/CJS/类型解析（node16 / bundler / TS5+7），以及 SSE 在真实服务端环境的行为（发现并修复 Content-Type 强转 bug）
- [ ] 真实浏览器环境验证 SSE 行为（页面可见性、EventSource 兼容性等，需用户侧操作）
- [ ] 在业务仓库真实接入，删除其重复的 HTTP Client 实现（仅保留 token 存储、刷新、登出与错误文案等装配逻辑）

## P1 - 类型边界与文档

- [x] 移除 `declare module "axios"` 全局类型扩展（`dedupePolicy` 不再污染普通 axios 实例；`FzkitAxiosRequestConfig` + 实例方法类型交叉 + 拦截器品牌化，含类型回归测试）
- [x] 解决 `fzkit/sse` 类型依赖 DOM lib 的问题（改为从 `typeof fetch` 的 RequestInit 结构化提取；已验证纯 Node + `lib: ["es2022"]` 可消费 `fzkit/sse` 与 `fzkit/http-client`）
- [x] 增加消费者类型校验与回归测试（`tests/types/dedupe-types.test.ts` 正反用例 + 独立消费者项目五配置矩阵）
- [ ] 补充最小消费者示例（token 注入 / refresh / 请求级关闭 dedupe），并按真实接入结果补兼容性说明、迁移文档与已知限制

## P2 - 后续演进（按接入反馈评估）

- [ ] 确认 Node.js、浏览器与 axios 的支持范围；制定新增 package 的命名、导出、测试与发布约定
- [ ] 按需评估：auth token storage adapter、TanStack Query helpers、通用 result/error 工具、playground/文档站
- [ ] 按需评估 SSE 增强：heartbeat、页面可见性处理、AI SDK 适配层（均已暂缓）

## 当前边界

- 仓库为 Yarn Workspaces monorepo，根 workspace 不发布；当前只发布 `fzkit` 一个 package（HTTP Client + SSE 两个子路径）
- `0.2.1` 已移除 axios 全局类型扩展。请求级 `dedupePolicy` 仅适用于 `createHttpClient` 创建的实例。
- 不新增 package、playground、文档站或 Changesets，除非接入反馈提出需要
