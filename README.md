# fzkit

开源前端基础能力 monorepo。用于沉淀可复用的 TypeScript 工具库，并通过 npm 发布。

## Packages

| Package | Description | Status |
| --- | --- | --- |
| [`@fzkit/http-client`](./packages/http-client) | Axios HTTP client factory with auth refresh / retry / dedupe | migrating |

## Development

```bash
yarn install
yarn workspace @fzkit/http-client test
yarn workspace @fzkit/http-client build
```

## Roadmap

见 [`TODO.md`](./TODO.md)。
