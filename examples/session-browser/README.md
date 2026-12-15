# 浏览器示例：订单、通知与报表

使用 Node.js 24.14+ 和系统安装的 Google Chrome。先在仓库根目录安装依赖并构建 `fzkit`，再单独安装示例依赖：

```sh
yarn install
yarn workspace fzkit build
cd examples/session-browser
npm ci
npm test
npm start
```

`npm test` 用 Playwright 启动无头 Chrome；其他 Chromium 可用 `CHROME_PATH` 指定可执行文件。`npm start` 只在本机随机端口启动服务，打开终端打印的地址即可手动运行，按 Ctrl+C 停止。esbuild 按 `fzkit` 的公开导出解析本地构建产物，不直接导入源码。

- **并发刷新**：订单 GET 和报表 SSE 首次返回 401，通知服务同时在原 WebSocket 上要求重新鉴权。订单和通知共享 A，报表独用 B，各续期一次。通知服务保留订阅，不重发订阅帧；可单独取消报表订阅。
- **模拟报表失效**：B 的续期接口返回 401，只触发报表失效通知。A 续期成功后订单重放，仍然有效的通知连接不重新鉴权。
- **HttpOnly Cookie**（自动测试）：浏览器收到 401 后调用续期接口，服务端写入 Cookie，再次访问成功。页面无需读取 Cookie，客户端不注入 Bearer 头。
- **退出登录**：应用关闭订阅与连接，取消未完成的请求，再调用 `session.logout()` 清除本地凭据。点击「重新运行」创建新会话。

自动验收从服务端核对请求、鉴权头、刷新次数、WebSocket 连接数与帧顺序，以及两种长连接的关闭事件。模拟凭据仅用于本地测试。示例使用连接内鉴权，不实现握手鉴权、自动重连或业务消息重放。
