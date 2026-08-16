# fzkit 待办

## 当前状态

- `fzkit@0.1.1` 已发布到 npm；`0.2.0`（SSE）版本与 CHANGELOG 在 `release/0.2.0` 分支就绪，待合并后打 `v0.2.0` tag 发布
- npm Trusted Publisher 已配置
- 根入口 `fzkit` 仅导出 `createHttpClient`
- 完整 HTTP Client API 从 `fzkit/http-client` 导出
- `axios` 由使用方通过 peer dependency `^1.7.0` 提供
- 支持 ESM、CJS 和 TypeScript 声明文件
- 类型检查、490 个测试、构建和 npm 包内容校验已通过
- GitHub Actions 已覆盖 CI 和 `v*` tag 发布流程；发布时自动创建 GitHub Release（自动生成变更与贡献者列表 + CHANGELOG 对应段落）
- SSE：`http.sse()` 会话感知订阅（鉴权恢复 / 断点续传 / 退避重连 / 建连与空闲超时 / 可定制重连延迟 / 串行消费），另提供零 axios 依赖的 `fzkit/sse` 子路径

## P0 - 发布验证与业务迁移

- [ ] 在独立消费者项目中验证根入口、子路径、ESM、CJS 和 TypeScript 类型解析
- [ ] 在实际业务仓库安装 `fzkit`，完成一次真实接入验证
- [ ] 删除业务仓库中的重复 HTTP Client 实现，只保留 token 存储、刷新、登出和错误文案等装配逻辑
- [ ] 下一版本使用与 package version 一致的 `vX.Y.Z` tag，验证 Trusted Publishing 自动发布流程

## P1 - 类型边界与发布流程

- [ ] 移除 `declare module "axios"` 全局类型扩展，避免 `dedupePolicy` 污染普通 axios 实例
- [ ] 为请求级 `dedupePolicy` 设计仅作用于 `createHttpClient` 产物的类型方案
- [ ] 增加消费者类型校验和相关回归测试
- [x] 建立版本与 changelog 流程，明确版本修改、变更记录和 tag 顺序（约定：每次变更同步更新 `packages/fzkit/CHANGELOG.md` 的 `[Unreleased]`；发布 = 版本 bump + 段落落日期 + `vX.Y.Z` tag；GitHub Release 由发布工作流自动生成）
- [ ] 增加最小消费者示例，覆盖 token 注入、refresh 和请求级关闭 dedupe
- [ ] 根据真实接入结果补充兼容性说明、迁移文档和已知限制

## P2 - 后续演进

- [ ] 根据接入反馈确认 Node.js、浏览器和 axios 的支持范围
- [ ] 制定新增 package 的命名、导出、测试和发布约定
- [ ] 根据实际复用需求评估 auth token storage adapter
- [ ] 根据实际复用需求评估 TanStack Query helpers
- [ ] 根据实际复用需求评估通用 result/error 工具
- [ ] 有持续维护需求后再评估 playground 或文档站

## 当前边界

- 仓库保持 Yarn Workspaces monorepo，根 workspace 不发布
- 当前只发布 `fzkit`，首个模块为 HTTP Client
- `0.1.0` 保留现有 axios 全局类型扩展，后续独立处理
- 暂不新增 package、playground、文档站或 Changesets
