# fzkit 待办列表

## 目标

把原先散落在业务仓库中的通用能力沉淀为 npm 公共单包 `fzkit`，首个模块是 HTTP Client。

## 现在已完成

- [x] 创建 monorepo 骨架（Yarn workspaces）
- [x] 迁移 `http-factory` 源码到 `packages/fzkit/src/http-client`
- [x] 迁移测试并修正 import 路径
- [x] 写入包级 package.json / tsconfig / vitest 配置
- [x] 写入包级与仓库级 TODO

## 下一步（按顺序）

### 1. 包可运行

- [x] 在 `fzkit` 根目录执行 `yarn install`
- [x] `yarn workspace fzkit test`
- [x] `yarn workspace fzkit type-check`
- [x] `yarn workspace fzkit build`
- [x] `yarn workspace fzkit check:package`

### 2. 包可发布

- [x] 清理 public API（只导出稳定入口）
- [x] README 改成 npm 用户视角
- [x] 增加 LICENSE（MIT）
- [x] 决定发布渠道：npm public
- [x] 配置 npm package metadata、prepack 校验与 tag 发布 workflow
- [ ] 发布 `fzkit@0.1.0`
- [ ] 首次发布后配置 npm Trusted Publisher

### 3. 业务仓库切换

- [ ] 其他仓库安装 `fzkit`
- [ ] 删除复制粘贴的旧 http-factory 代码
- [ ] 业务侧只保留装配层（getAccessToken / refresh / onAuthFailure / errorMessages）

### 4. monorepo 基建

- [ ] 根 README 完善（愿景、包列表、贡献方式）
- [x] CI workflow（install/type-check/test/build/package check）
- [ ] 统一 package 模板（scripts、exports、publishConfig）
- [ ] changelog / release 流程（changeset 可选）

### 5. 首版后优化

- [ ] 移除 axios 全局类型污染（`declare module "axios"`）；`0.1.0` 暂时保留现状

### 6. 后续沉淀候选

- [ ] auth token storage adapter
- [ ] request hooks（TanStack Query helpers）
- [ ] 通用 result/error 工具
- [ ] 文档站（可选）

## 决策记录

- 仓库：`fzkit`（开源 monorepo）
- npm 包：`fzkit`
- 根入口：`fzkit`（当前导出 `createHttpClient`）
- HTTP Client 完整入口：`fzkit/http-client`
- axios 以 peerDependency 提供
- 当前 Nest 学习仓库不再作为该库长期维护地
