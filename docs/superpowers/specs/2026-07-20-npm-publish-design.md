# fzkit npm 发布设计

## 目标

将当前 HTTP Client 调整为 npm 公共单包 `fzkit`，保留 Yarn Workspaces monorepo，并完成首次发布前的配置与验证。本阶段不执行真实 `npm publish`。

## 仓库与包结构

- 根 workspace 保持私有，包名从 `fzkit` 改为 `fzkit-monorepo`。
- 发布 workspace 从 `packages/http-client` 调整为 `packages/fzkit`。
- npm 包名为 `fzkit`，首发版本保持 `0.1.0`。
- HTTP Client 源码放在 `packages/fzkit/src/http-client/`。
- 仓库使用公开 GitHub 仓库 `fengzai6/fzkit`。

目标结构：

```text
fzkit/
├── apps/
├── packages/
│   └── fzkit/
│       ├── src/
│       │   ├── index.ts
│       │   └── http-client/
│       ├── package.json
│       ├── README.md
│       └── LICENSE
├── package.json
└── yarn.lock
```

## 公开入口

根入口只提供最常用能力：

```ts
import { createHttpClient } from "fzkit";
```

HTTP Client 子路径提供完整公开 API：

```ts
import {
  createHttpClient,
  TokenRefreshManager,
  type HttpClientOptions,
  type RetryPolicy,
} from "fzkit/http-client";
```

`fzkit/http-client` 保留当前 `src/index.ts` 已确认的全部公开导出。内部 manager、adapter、常量和工具函数不新增公开入口。

## 构建与包内容

- 构建根入口和 `http-client` 子路径入口。
- 同时产出 ESM、CJS 和 TypeScript 声明文件。
- `package.json#exports` 明确声明 `.` 与 `./http-client`。
- npm 包只包含 `dist`、`README.md` 和 `LICENSE`。
- `axios` 继续作为 peer dependency，由消费方安装。
- 发布前在发布 workspace 中执行 `npm pack --dry-run --json`，检查最终压缩包内容。

## 校验与 CI

普通 push 和 pull request 运行：

1. 安装依赖。
2. 类型检查。
3. 测试。
4. 构建。
5. 检查 npm 压缩包内容。

发布 workflow 由 `v*` tag 触发，重复执行必要校验后发布到 npm，并启用 provenance。发布 workflow 使用 npm Trusted Publishing，不保存长期 `NPM_TOKEN`。

## 首次发布流程

1. 本阶段完成目录、入口、包元数据、CI 和发布 workflow 配置。
2. 执行本地测试、类型检查、构建与压缩包检查。
3. 不在本阶段执行真实发布。
4. 配置验证通过后，由用户登录 npm，并在单独确认后手动首次发布 `fzkit@0.1.0`，占用包名。
5. 首次发布后，在 npm 包设置中将 `fengzai6/fzkit` 的发布 workflow 配置为 Trusted Publisher。
6. 后续版本通过 Git tag 触发 GitHub Actions 自动发布。

## 暂不包含

- 不引入 Changesets。
- 不增加新功能或新 npm 包。
- 不创建 playground 或文档站。
- 不执行真实 `npm publish`。

## 完成标准

- Yarn 能正确识别 `fzkit-monorepo` 与 `fzkit` workspace。
- 根入口和 `fzkit/http-client` 子路径均可正确解析对应运行时代码和类型声明。
- 项目测试、类型检查和构建通过。
- npm 压缩包只包含预期文件，包元数据指向公开仓库。
- CI 与 tag 发布 workflow 配置有效，且仓库中不包含 npm 长期凭据。
