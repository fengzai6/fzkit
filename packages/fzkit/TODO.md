# fzkit / HTTP Client 待办

## 当前状态

- [x] 从 `my-first-nest` 迁移源码与测试
- [x] 初始化 package 元数据（package.json / tsconfig / vitest）
- [x] 调整测试 import 路径到 `src/`

## P0 — 发布前必须

- [x] 安装依赖并跑通 `yarn test`
- [x] 跑通 `yarn build`（产出 `dist` ESM/CJS/d.ts）
- [ ] 去掉全局 `declare module "axios"`，改为包内品牌类型（避免污染消费方 axios 类型）
- [x] 明确 public API 导出清单，隐藏内部工具（或标记 `@internal`）
- [x] 重写 README 为开源包文档（安装、快速开始、API、FAQ）
- [x] 补 LICENSE（MIT）
- [x] 配置 npm publish（public registry、prepack、tag workflow）
- [ ] 首次手动发布 `fzkit@0.1.0`
- [ ] 首次发布后配置 npm Trusted Publisher

## P1 — 首版质量

- [x] 增加 `tsdown` 构建校验与 `files` 白名单检查
- [ ] 增加 changeset 或简单 version 脚本
- [x] CI：install + test + build + type-check + package check
- [ ] 示例：`examples/basic` 最小用法
- [ ] 文档补齐：refresh 失败语义、dedupe 语义、skip exact/prefix
- [ ] 确认 peerDependency 范围（axios ^1.7）

## P2 — 后续沉淀

- [ ] playground app（可选，放 `apps/playground`）
- [ ] 多包规范：命名、导出、changelog 约定
- [ ] 第二个包规划（auth-storage / query helpers 等）
- [ ] monorepo 根 README 品牌介绍与包列表
- [ ] 从 `my-first-nest` 切到 npm 依赖，删除复制代码路径

## 建议首发版本

- `0.1.0`：可用，API 仍可能调整
- 文档标注：experimental / early open source
