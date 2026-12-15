# fzkit

开源前端基础能力 monorepo。用于沉淀可复用的 TypeScript 工具库，并通过 npm 发布。

## Packages

| Package                     | Description                                        | Status                                               |
| --------------------------- | -------------------------------------------------- | ---------------------------------------------------- |
| [`fzkit`](./packages/fzkit) | HTTP 客户端（鉴权刷新、重试、去重）与 SSE 流式请求 | [0.2.1](https://www.npmjs.com/package/fzkit/v/0.2.1) |

## Development

```bash
yarn install
yarn type-check
yarn workspace fzkit test
yarn workspace fzkit build
yarn workspace fzkit check:package
```

## Roadmap

见 [`TODO.md`](./TODO.md)。

## 友链

- [LINUX DO — 新的理想型社区](https://linux.do/)
