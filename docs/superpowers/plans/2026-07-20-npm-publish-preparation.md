# npm Publish Preparation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将现有 HTTP Client workspace 重组为 npm 公共单包 `fzkit@0.1.0`，提供根入口和 `fzkit/http-client` 子路径，并完成首次发布前的本地校验与 GitHub Actions 配置。

**Architecture:** 保留 Yarn Workspaces monorepo，根 workspace 使用私有名称 `fzkit-monorepo`，唯一发布 workspace 位于 `packages/fzkit`。`src/index.ts` 只导出 `createHttpClient`，`src/http-client/index.ts` 保留完整 HTTP Client API；tsdown 以命名多入口生成稳定的 ESM、CJS 和声明文件路径。

**Tech Stack:** Yarn 4.14.1、Node.js 24、TypeScript 6、tsdown 0.22.5、Vitest 3、npm Registry、GitHub Actions、npm Trusted Publishing。

## Global Constraints

- 根 workspace 必须保持 `private: true`，名称固定为 `fzkit-monorepo`。
- 发布 workspace 名称固定为 `fzkit`，首发版本固定为 `0.1.0`。
- 根入口 `fzkit` 只公开运行时导出 `createHttpClient`。
- 子路径 `fzkit/http-client` 公开当前已确认的完整 HTTP Client API。
- `axios` 继续是 `^1.7.0` peer dependency，不新增依赖。
- npm 包只允许包含 `dist/`、`README.md`、`LICENSE` 和 npm 自动包含的 `package.json`。
- 本次不引入 Changesets，不执行真实 `npm publish`。
- `0.1.0` 暂时保留 axios 全局 `declare module` 类型扩展，将移除类型污染作为首版后的独立优化；本任务不修改其行为或类型设计。
- 不修改或生成手写 `.d.ts` 文件；声明文件只由 tsdown 构建生成。

## File Map

- `package.json`：私有 monorepo 根配置，改名为 `fzkit-monorepo`。
- `yarn.lock`：记录 workspace 从 `@fzkit/http-client` 迁移到 `fzkit`。
- `packages/fzkit/package.json`：npm 包元数据、双入口 exports、发布与校验脚本。
- `packages/fzkit/tsdown.config.ts`：固定根入口与 `http-client` 子路径的构建映射。
- `packages/fzkit/src/index.ts`：npm 根入口，只导出 `createHttpClient`。
- `packages/fzkit/src/http-client/index.ts`：HTTP Client 完整公开入口。
- `packages/fzkit/src/http-client/**`：现有 HTTP Client 实现，不改变业务行为。
- `packages/fzkit/tests/public-entry.test.ts`：源代码公开入口契约测试。
- `packages/fzkit/scripts/check-package-types.ts`：以消费者导入方式验证双入口类型解析。
- `packages/fzkit/scripts/check-package.mjs`：结构化检查构建入口与 `npm pack --dry-run --json` 结果。
- `.github/workflows/ci.yml`：push/PR 的类型、测试、构建与打包校验。
- `.github/workflows/publish-npm.yml`：`v*` tag 触发的 npm Trusted Publishing workflow。
- `README.md`、`TODO.md`、`packages/fzkit/README.md`、`packages/fzkit/TODO.md`、`packages/fzkit/tests/README.md`：同步最终包名、目录、导入和发布状态。

---

### Task 1: 重组发布 workspace 与公开入口

**Files:**
- Move: `packages/http-client/` -> `packages/fzkit/`
- Move: `packages/fzkit/src/index.ts` -> `packages/fzkit/src/http-client/index.ts`
- Move: `packages/fzkit/src/{constants.ts,create-dedupe-adapter.ts,create-http-client.ts,dedupe-manager.ts,token-refresh-manager.ts,types,utils}` -> `packages/fzkit/src/http-client/`
- Create: `packages/fzkit/src/index.ts`
- Create: `packages/fzkit/tests/public-entry.test.ts`
- Modify: `packages/fzkit/tests/integration/adversarial-auth-edge.test.ts`
- Modify: `packages/fzkit/tests/integration/adversarial-auth-refresh.test.ts`
- Modify: `packages/fzkit/tests/integration/auth-refresh.test.ts`
- Modify: `packages/fzkit/tests/integration/proactive-refresh.test.ts`
- Modify: `packages/fzkit/tests/unit/dedupe-manager.test.ts`
- Modify: `packages/fzkit/tests/unit/error.test.ts`
- Modify: `packages/fzkit/tests/unit/refresh.test.ts`
- Modify: `packages/fzkit/tests/unit/retry-policy.test.ts`
- Modify: `packages/fzkit/tests/unit/token.test.ts`

**Interfaces:**
- Produces: `packages/fzkit/src/index.ts` 的 `createHttpClient` 根导出。
- Produces: `packages/fzkit/src/http-client/index.ts` 的完整 HTTP Client 公开导出。
- Preserves: `createHttpClient<T extends AccessTokenResult>(options: HttpClientOptions<T>): AxiosInstance`。
- Preserves: `TokenRefreshManager` 及现有九个公开类型导出。

- [ ] **Step 1: 先写公开入口契约测试**

在旧目录中创建 `packages/http-client/tests/public-entry.test.ts`，让测试先表达目标结构：

```ts
import { describe, expect, it } from "vitest";
import * as rootEntry from "../src";
import * as httpClientEntry from "../src/http-client";
import type {
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
} from "../src/http-client";

type PublicHttpClientTypes = [
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
];

describe("public entries", () => {
  it("根入口只公开 createHttpClient", () => {
    expect(Object.keys(rootEntry).sort()).toEqual(["createHttpClient"]);
  });

  it("http-client 子路径公开完整运行时 API", () => {
    expect(Object.keys(httpClientEntry).sort()).toEqual([
      "TokenRefreshManager",
      "createHttpClient",
    ]);
  });

  it("http-client 子路径保留公开类型", () => {
    const contract: PublicHttpClientTypes | undefined = undefined;
    expect(contract).toBeUndefined();
  });
});
```

- [ ] **Step 2: 运行入口测试，确认目标结构尚未实现**

Run: `yarn workspace @fzkit/http-client vitest run tests/public-entry.test.ts`

Expected: FAIL，TypeScript/Vite 无法解析 `../src/http-client`，或根入口导出多于 `createHttpClient`。

- [ ] **Step 3: 迁移 workspace 和 HTTP Client 源码**

执行目录迁移：

```bash
git mv packages/http-client packages/fzkit
mkdir -p packages/fzkit/src/http-client
git mv packages/fzkit/src/index.ts packages/fzkit/src/http-client/index.ts
git mv packages/fzkit/src/constants.ts packages/fzkit/src/http-client/constants.ts
git mv packages/fzkit/src/create-dedupe-adapter.ts packages/fzkit/src/http-client/create-dedupe-adapter.ts
git mv packages/fzkit/src/create-http-client.ts packages/fzkit/src/http-client/create-http-client.ts
git mv packages/fzkit/src/dedupe-manager.ts packages/fzkit/src/http-client/dedupe-manager.ts
git mv packages/fzkit/src/token-refresh-manager.ts packages/fzkit/src/http-client/token-refresh-manager.ts
git mv packages/fzkit/src/types packages/fzkit/src/http-client/types
git mv packages/fzkit/src/utils packages/fzkit/src/http-client/utils
```

新建 `packages/fzkit/src/index.ts`：

```ts
export { createHttpClient } from "./http-client/create-http-client";
```

保留 `packages/fzkit/src/http-client/index.ts` 的完整公开清单：

```ts
export { createHttpClient } from "./create-http-client";
export { TokenRefreshManager } from "./token-refresh-manager";
export type { AccessTokenDetail, AccessTokenResult } from "./types/token";
export type {
  BusinessResponseResult,
  ErrorContext,
  ErrorMessages,
} from "./types/common";
export type {
  DedupePolicy,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
} from "./types/http-client-options";
```

- [ ] **Step 4: 修正测试中的源码引用**

按以下规则修改，不改变测试断言：

```text
../../src/types/token                      -> ../../src/http-client/types/token
../../src/dedupe-manager                   -> ../../src/http-client/dedupe-manager
../../src/utils/error                      -> ../../src/http-client/utils/error
../../src/utils/refresh                    -> ../../src/http-client/utils/refresh
../../src/utils/token                      -> ../../src/http-client/utils/token
../../src/types/common                     -> ../../src/http-client/types/common
../../src/token-refresh-manager            -> ../../src/http-client/token-refresh-manager
```

`adversarial-auth-edge.test.ts` 与 `adversarial-auth-refresh.test.ts` 中同时使用 `TokenRefreshManager` 的静态导入改为：

```ts
import { createHttpClient, TokenRefreshManager } from "../../src/http-client";
```

只使用 `createHttpClient` 的集成测试继续从 `../../src` 导入，用于验证根入口。

- [ ] **Step 5: 运行源代码测试与类型检查**

Run: `yarn workspace @fzkit/http-client test`

Expected: PASS，包含新增的 `public-entry.test.ts`。

Run: `yarn workspace @fzkit/http-client type-check`

Expected: PASS，无路径解析错误。

- [ ] **Step 6: 提交 workspace 结构迁移**

```bash
git add -A packages
git commit -m "refactor: reorganize fzkit package entries"
```

---

### Task 2: 配置双入口构建与 npm 元数据

**Files:**
- Modify: `package.json`
- Modify: `packages/fzkit/package.json`
- Create: `packages/fzkit/tsdown.config.ts`
- Modify: `yarn.lock`

**Interfaces:**
- Consumes: Task 1 的 `src/index.ts` 和 `src/http-client/index.ts`。
- Produces: `dist/index.{mjs,cjs,d.mts,d.cts}`。
- Produces: `dist/http-client/index.{mjs,cjs,d.mts,d.cts}`。
- Produces: package exports `.` 和 `./http-client`。

- [ ] **Step 1: 增加构建产物契约断言**

在 `packages/fzkit/tests/public-entry.test.ts` 追加对入口名称的常量，供后续打包检查复用语义：

```ts
const ROOT_RUNTIME_EXPORTS = ["createHttpClient"];
const HTTP_CLIENT_RUNTIME_EXPORTS = [
  "TokenRefreshManager",
  "createHttpClient",
];
```

把原测试中的两个内联数组替换为对应常量。此时测试仍通过，但构建尚不会生成子路径产物。

- [ ] **Step 2: 运行旧构建并确认缺少子路径产物**

Run: `yarn workspace @fzkit/http-client build`

Expected: PASS，只生成根入口产物。

Run: `test ! -f packages/fzkit/dist/http-client/index.mjs`

Expected: PASS，证明旧构建尚未生成目标子路径入口。

- [ ] **Step 3: 更新根 workspace 和发布包元数据**

将根 `package.json` 的名称改为：

```json
"name": "fzkit-monorepo"
```

将 `packages/fzkit/package.json` 完整改为：

```json
{
  "name": "fzkit",
  "version": "0.1.0",
  "description": "Axios HTTP client factory with token injection, refresh, retry and in-flight dedupe",
  "type": "module",
  "license": "MIT",
  "author": "fengzai6",
  "repository": {
    "type": "git",
    "url": "https://github.com/fengzai6/fzkit.git",
    "directory": "packages/fzkit"
  },
  "homepage": "https://github.com/fengzai6/fzkit/tree/main/packages/fzkit",
  "bugs": {
    "url": "https://github.com/fengzai6/fzkit/issues"
  },
  "keywords": [
    "axios",
    "http-client",
    "token-refresh",
    "retry",
    "dedupe",
    "typescript"
  ],
  "sideEffects": false,
  "exports": {
    ".": {
      "import": {
        "types": "./dist/index.d.mts",
        "default": "./dist/index.mjs"
      },
      "require": {
        "types": "./dist/index.d.cts",
        "default": "./dist/index.cjs"
      }
    },
    "./http-client": {
      "import": {
        "types": "./dist/http-client/index.d.mts",
        "default": "./dist/http-client/index.mjs"
      },
      "require": {
        "types": "./dist/http-client/index.d.cts",
        "default": "./dist/http-client/index.cjs"
      }
    }
  },
  "main": "./dist/index.cjs",
  "module": "./dist/index.mjs",
  "types": "./dist/index.d.mts",
  "files": ["dist", "README.md", "LICENSE"],
  "scripts": {
    "build": "tsdown",
    "dev": "tsdown --watch",
    "test": "vitest run",
    "test:watch": "vitest",
    "type-check": "tsc -p tsconfig.json --noEmit",
    "lint": "tsc -p tsconfig.json --noEmit",
    "clean": "rm -rf dist",
    "prepack": "yarn build"
  },
  "peerDependencies": {
    "axios": "^1.7.0"
  },
  "devDependencies": {
    "axios": "^1.18.1",
    "tsdown": "0.22.5",
    "typescript": "6.0.3",
    "vitest": "^3.2.7"
  },
  "publishConfig": {
    "access": "public",
    "registry": "https://registry.npmjs.org/"
  }
}
```

- [ ] **Step 4: 新增 tsdown 多入口配置**

创建 `packages/fzkit/tsdown.config.ts`：

```ts
import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "http-client/index": "src/http-client/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  sourcemap: true,
  clean: true,
});
```

- [ ] **Step 5: 更新 Yarn workspace 锁文件**

Run: `yarn install`

Expected: PASS；`yarn.lock` 中 workspace resolution 从 `@fzkit/http-client@workspace:packages/http-client` 更新为 `fzkit@workspace:packages/fzkit`，不引入新的 npm 依赖。

- [ ] **Step 6: 验证双入口构建**

Run: `yarn workspace fzkit build`

Expected: PASS，并生成以下八个核心文件：

```text
packages/fzkit/dist/index.mjs
packages/fzkit/dist/index.cjs
packages/fzkit/dist/index.d.mts
packages/fzkit/dist/index.d.cts
packages/fzkit/dist/http-client/index.mjs
packages/fzkit/dist/http-client/index.cjs
packages/fzkit/dist/http-client/index.d.mts
packages/fzkit/dist/http-client/index.d.cts
```

Run: `yarn workspace fzkit type-check`

Expected: PASS。

- [ ] **Step 7: 提交构建和元数据配置**

```bash
git add package.json packages/fzkit/package.json packages/fzkit/tsdown.config.ts yarn.lock
git commit -m "build: configure fzkit package outputs"
```

---

### Task 3: 增加 npm 压缩包与入口校验

**Files:**
- Create: `packages/fzkit/scripts/check-package-types.ts`
- Create: `packages/fzkit/scripts/check-package.mjs`
- Modify: `packages/fzkit/package.json`

**Interfaces:**
- Consumes: Task 2 的双入口构建产物和 package exports。
- Produces: `yarn workspace fzkit check:package` 发布前校验命令。
- Verifies: ESM/CJS 自引用、运行时导出集合、TypeScript 消费者类型解析、npm pack 内容白名单。

- [ ] **Step 1: 先创建会因缺少脚本而失败的 npm script**

在 `packages/fzkit/package.json` 的 `scripts` 中加入：

```json
"check:package": "node scripts/check-package.mjs"
```

Run: `yarn workspace fzkit check:package`

Expected: FAIL，提示找不到 `scripts/check-package.mjs`。

- [ ] **Step 2: 创建 TypeScript 消费者入口契约**

创建 `packages/fzkit/scripts/check-package-types.ts`：

```ts
import { createHttpClient } from "fzkit";
import {
  TokenRefreshManager,
  type AccessTokenDetail,
  type AccessTokenResult,
  type BusinessResponseResult,
  type DedupePolicy,
  type ErrorContext,
  type ErrorMessages,
  type HttpClientOptions,
  type RequestDedupePolicy,
  type RetryPolicy,
} from "fzkit/http-client";

type PublicHttpClientTypes = [
  AccessTokenDetail,
  AccessTokenResult,
  BusinessResponseResult,
  DedupePolicy,
  ErrorContext,
  ErrorMessages,
  HttpClientOptions,
  RequestDedupePolicy,
  RetryPolicy,
];

const rootFactory: typeof createHttpClient = createHttpClient;
const refreshManager = new TokenRefreshManager();
const publicTypes: PublicHttpClientTypes | undefined = undefined;

void rootFactory;
void refreshManager;
void publicTypes;
```

- [ ] **Step 3: 实现结构化打包校验脚本**

创建 `packages/fzkit/scripts/check-package.mjs`：

```js
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));
const ROOT_RUNTIME_EXPORTS = ["createHttpClient"];
const HTTP_CLIENT_RUNTIME_EXPORTS = [
  "TokenRefreshManager",
  "createHttpClient",
];
const REQUIRED_FILES = [
  "LICENSE",
  "README.md",
  "package.json",
  "dist/index.cjs",
  "dist/index.d.cts",
  "dist/index.d.mts",
  "dist/index.mjs",
  "dist/http-client/index.cjs",
  "dist/http-client/index.d.cts",
  "dist/http-client/index.d.mts",
  "dist/http-client/index.mjs",
];

const require = createRequire(import.meta.url);

execFileSync(
  "yarn",
  [
    "tsc",
    "--noEmit",
    "--module",
    "NodeNext",
    "--moduleResolution",
    "NodeNext",
    "--target",
    "ES2022",
    "--strict",
    "--skipLibCheck",
    "scripts/check-package-types.ts",
  ],
  { cwd: PACKAGE_ROOT, stdio: "inherit" },
);

const assertExports = (module, expected, label) => {
  assert.deepEqual(Object.keys(module).sort(), expected, `${label} exports 不匹配`);
};

const rootEsm = await import("fzkit");
const httpClientEsm = await import("fzkit/http-client");
const rootCjs = require("fzkit");
const httpClientCjs = require("fzkit/http-client");

assertExports(rootEsm, ROOT_RUNTIME_EXPORTS, "ESM 根入口");
assertExports(httpClientEsm, HTTP_CLIENT_RUNTIME_EXPORTS, "ESM http-client");
assertExports(rootCjs, ROOT_RUNTIME_EXPORTS, "CJS 根入口");
assertExports(httpClientCjs, HTTP_CLIENT_RUNTIME_EXPORTS, "CJS http-client");

const cacheDir = mkdtempSync(join(tmpdir(), "fzkit-npm-cache-"));

try {
  const output = execFileSync(
    "npm",
    [
      "pack",
      "--dry-run",
      "--json",
      "--ignore-scripts",
      "--cache",
      cacheDir,
    ],
    { cwd: PACKAGE_ROOT, encoding: "utf8" },
  );
  const [packed] = JSON.parse(output);
  const filePaths = packed.files.map(({ path }) => path);
  const filePathSet = new Set(filePaths);

  assert.equal(packed.name, "fzkit");
  assert.equal(packed.version, "0.1.0");

  for (const path of REQUIRED_FILES) {
    assert(filePathSet.has(path), `npm 包缺少文件: ${path}`);
  }

  const unexpectedFiles = filePaths.filter(
    (path) =>
      !["LICENSE", "README.md", "package.json"].includes(path) &&
      !path.startsWith("dist/"),
  );

  assert.deepEqual(unexpectedFiles, [], "npm 包包含白名单之外的文件");
} finally {
  rmSync(cacheDir, { recursive: true, force: true });
}

console.log("fzkit package validation passed");
```

- [ ] **Step 4: 构建并运行发布包校验**

Run: `yarn workspace fzkit build && yarn workspace fzkit check:package`

Expected: PASS；TypeScript 能从 `fzkit` 与 `fzkit/http-client` 解析全部公开契约，最后输出 `fzkit package validation passed`；不生成真实 `.tgz`，不访问发布 API。

- [ ] **Step 5: 验证 prepack 安全网**

Run: `npm pack --dry-run --json --cache /tmp/fzkit-npm-cache`

Working directory: `packages/fzkit`

Expected: PASS；`prepack` 自动执行 `yarn build`，JSON 中 `name` 为 `fzkit`，文件范围符合白名单。

- [ ] **Step 6: 提交发布包校验**

```bash
git add packages/fzkit/package.json packages/fzkit/scripts/check-package-types.ts packages/fzkit/scripts/check-package.mjs
git commit -m "chore: validate fzkit package contents"
```

---

### Task 4: 同步用户文档和稳定决策

**Files:**
- Modify: `README.md`
- Modify: `TODO.md`
- Modify: `packages/fzkit/README.md`
- Modify: `packages/fzkit/TODO.md`
- Modify: `packages/fzkit/tests/README.md`

**Interfaces:**
- Documents: `npm install fzkit axios`。
- Documents: `import { createHttpClient } from "fzkit"`。
- Documents: 完整类型和 `TokenRefreshManager` 从 `fzkit/http-client` 导入。

- [ ] **Step 1: 查找所有旧包名和旧目录引用**

Run:

```bash
rg -n "@fzkit/http-client|packages/http-client|yarn workspace @fzkit/http-client" README.md TODO.md packages/fzkit
```

Expected: 列出当前所有需要更新的旧引用。

- [ ] **Step 2: 更新包级 README**

在 `packages/fzkit/README.md` 中应用以下规则：

```text
# @fzkit/http-client                       -> # fzkit / HTTP Client
npm install @fzkit/http-client axios       -> npm install fzkit axios
yarn add @fzkit/http-client axios          -> yarn add fzkit axios
pnpm add @fzkit/http-client axios          -> pnpm add fzkit axios
仅使用 createHttpClient 的导入来源          -> "fzkit"
TokenRefreshManager 和公开类型的导入来源    -> "fzkit/http-client"
yarn workspace @fzkit/http-client ...      -> yarn workspace fzkit ...
```

快速开始固定使用：

```ts
import { createHttpClient } from "fzkit";
```

完整 API 示例固定使用：

```ts
import {
  createHttpClient,
  TokenRefreshManager,
  type HttpClientOptions,
} from "fzkit/http-client";
```

- [ ] **Step 3: 更新仓库 README、测试说明和待办**

`README.md` 的 Packages 表改为：

```markdown
| [`fzkit`](./packages/fzkit) | TypeScript utilities; currently includes HTTP client auth refresh / retry / dedupe | preparing release |
```

开发命令改为：

```bash
yarn workspace fzkit test
yarn workspace fzkit build
yarn workspace fzkit check:package
```

`TODO.md` 和 `packages/fzkit/TODO.md` 只记录最终决策：npm 公共单包名为 `fzkit`，HTTP Client 完整 API 使用 `fzkit/http-client`，npm publish 配置完成后仍保留“实际发布 `fzkit@0.1.0`”为未完成项。axios 类型污染作为首版后的独立优化，不再阻塞 `0.1.0`。

`packages/fzkit/tests/README.md` 中 workspace 命令统一改为 `yarn workspace fzkit ...`。

- [ ] **Step 4: 验证没有遗留旧命名**

Run:

```bash
rg -n "@fzkit/http-client|packages/http-client|yarn workspace @fzkit/http-client" README.md TODO.md packages/fzkit
```

Expected: 无输出。

Run: `yarn workspace fzkit test`

Expected: PASS。

- [ ] **Step 5: 提交文档同步**

```bash
git add README.md TODO.md packages/fzkit/README.md packages/fzkit/TODO.md packages/fzkit/tests/README.md
git commit -m "docs: update fzkit package usage"
```

---

### Task 5: 增加 CI 与 Trusted Publishing workflow

**Files:**
- Create: `.github/workflows/ci.yml`
- Create: `.github/workflows/publish-npm.yml`

**Interfaces:**
- Consumes: 根脚本 `type-check`、`test`、`build`。
- Consumes: `yarn workspace fzkit check:package`。
- Produces: push/PR 自动校验。
- Produces: `v<package-version>` tag 触发、无长期 npm token 的 provenance 发布。

- [ ] **Step 1: 创建普通 CI workflow**

创建 `.github/workflows/ci.yml`：

```yaml
name: CI

on:
  push:
    branches:
      - main
  pull_request:

jobs:
  verify:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: "24"
          cache: yarn

      - run: corepack enable
      - run: yarn install --immutable
      - run: yarn type-check
      - run: yarn test
      - run: yarn build
      - run: yarn workspace fzkit check:package
```

- [ ] **Step 2: 创建 tag 发布 workflow**

创建 `.github/workflows/publish-npm.yml`：

```yaml
name: Publish Package

on:
  push:
    tags:
      - "v*"

permissions:
  contents: read
  id-token: write

jobs:
  publish:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - uses: actions/setup-node@v4
        with:
          node-version: "24"
          registry-url: "https://registry.npmjs.org"
          cache: yarn

      - run: corepack enable
      - run: yarn install --immutable
      - run: yarn type-check
      - run: yarn test
      - run: yarn build
      - run: yarn workspace fzkit check:package

      - name: Verify tag matches package version
        run: |
          PACKAGE_VERSION=$(node -p "require('./packages/fzkit/package.json').version")
          test "$GITHUB_REF_NAME" = "v$PACKAGE_VERSION"

      - name: Publish to npm
        working-directory: packages/fzkit
        run: npm publish --access public --provenance
```

不要添加 `NODE_AUTH_TOKEN`、`NPM_TOKEN` 或其他长期 npm 凭据。首次手动发布完成后，在 npm 包设置中把 Trusted Publisher 固定为：

```text
Organization/User: fengzai6
Repository: fzkit
Workflow: publish-npm.yml
Environment: 留空
```

- [ ] **Step 3: 静态检查 workflow 和凭据泄漏**

Run:

```bash
rg -n "NPM_TOKEN|NODE_AUTH_TOKEN|npm_[A-Za-z0-9_-]{20,}" .github packages/fzkit package.json
```

Expected: 无输出。

Run:

```bash
rg -n "id-token: write|npm publish --access public --provenance|yarn install --immutable|yarn workspace fzkit check:package" .github/workflows
```

Expected: 发布 workflow 包含 `id-token: write` 和 provenance 发布命令；两个 workflow 均执行 immutable install 与 package check。

- [ ] **Step 4: 执行与 CI 等价的本地验证**

Run: `yarn install --immutable`

Expected: PASS，锁文件无变化。

Run: `yarn type-check`

Expected: PASS。

Run: `yarn test`

Expected: PASS。

Run: `yarn build`

Expected: PASS，根入口和子路径产物均存在。

Run: `yarn workspace fzkit check:package`

Expected: PASS，输出 `fzkit package validation passed`。

Run: `git diff --check`

Expected: PASS，无空白错误。

- [ ] **Step 5: 提交 CI 与发布 workflow**

```bash
git add .github/workflows/ci.yml .github/workflows/publish-npm.yml
git commit -m "ci: prepare fzkit npm publishing"
```

- [ ] **Step 6: 记录首次发布前的人工步骤，不执行发布**

完成后向用户明确报告以下后续顺序，不在本任务中运行命令：

```text
1. 确认 npm 登录账号和 fzkit 包名仍可发布。
2. 单独确认后，在 packages/fzkit 执行首次 npm publish --access public。
3. 在 npm 配置 Trusted Publisher。
4. 后续版本更新 package version，创建匹配的 vX.Y.Z tag，由 workflow 自动发布。
5. 首版后单独处理 axios 全局类型污染。
```
