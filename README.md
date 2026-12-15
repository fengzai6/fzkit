# fzkit

让 HTTP、WebSocket 和 SSE 共用登录态，保留已有网络客户端。独立会话核心不依赖 Axios。

阅读 [会话接入与迁移指南](./packages/fzkit/README.md) 或运行 [三协议浏览器示例](./examples/session-browser/)。

## Packages

| Package                     | Description                       | Status                                               |
| --------------------------- | --------------------------------- | ---------------------------------------------------- |
| [`fzkit`](./packages/fzkit) | 会话核心、Axios 适配、HTTP 和 SSE | [0.3.1](https://www.npmjs.com/package/fzkit/v/0.3.1) |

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
