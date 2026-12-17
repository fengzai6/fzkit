# HTTP 鉴权重放策略（0.4.1 补丁）

## 目标

同一凭据可以服务不同后端。每个 HTTP 客户端在创建或挂载时统一决定哪些请求允许鉴权重放，包括特殊接口的例外。升级不改变已有客户端的默认行为。

## 方案与取舍

保留 `0.4.0` 默认值，只对无请求体的 GET、HEAD、OPTIONS 自动恢复。默认开放写请求会让现有用户在升级时增加发送次数。逐请求覆盖需要同时检查客户端与调用点才能判断是否重放。顶层方法列表和可选回调既能区分同为 POST 的查询和支付请求，也不需要定义两级配置的优先级。

## 客户端契约

```ts
const authReplayPolicy: AuthReplayPolicy = {
  methods: ['GET', 'HEAD', 'OPTIONS', 'POST'],
  shouldReplay: ({ method, url }) => method?.toUpperCase() !== 'POST' || url === '/orders/search',
};

const http = createHttpClient({ credential, authReplayPolicy });
const detach = attachAxiosSession(instance, credential, { authReplayPolicy });

await http.post('/orders/search', query);
await http.post('/payment', payment);
```

### 判断规则

1. `methods` 选定候选范围。省略时沿用无请求体的安全读请求规则。显式方法列表替换默认集合，大小写不敏感，空列表不选中任何方法。`'all'` 允许全部方法进入后续检查。
2. `shouldReplay(config)` 只能缩小候选范围。仅在命中鉴权拒绝且满足其他条件后执行一次。配置后只有明确返回 `true` 才通过。若完全按业务判断，配合 `methods: 'all'` 使用。回调抛错则停止恢复并传播异常，工厂通过 `onError` 按 `request` 报告一次。
3. 不提供请求级覆盖，策略只从客户端读取，不影响发送前按需续期。不能绕过身份、取消、次数、请求体及会话保护。策略拒绝时不调用 `recover`，保留原响应或错误；工厂的业务响应仍交由已有业务钩子处理。

### 两个 HTTP 入口

- 两个入口共享客户端策略，不修改 `FzkitAxiosRequestConfig`、全局 Axios 声明或 `detach` 返回契约。工厂只需排除固定路径时可以使用已有 `skipRefreshUrls`。
- 首次鉴权拒绝时使用实际发送的原始凭据快照调用 `recover`，得到新快照或复用并发续期结果后最多鉴权重放一次。
- 工厂沿用 `unauthorizedStatusCode` 和显式配置的 `shouldRefreshByResponse`。挂载到已有 Axios 实例时沿用 401。应用须确认所用信号均表示业务未执行或接口允许重复提交。
- 对已转换的字符串（包括 JSON）、可重复读取的二进制数据、Blob/File 和标准可重复读取的 FormData 允许重放。不缓存一次性流；未知请求体不重放，保留原响应或错误。应用在请求完成前保持可变请求体不变，库不复制整个文件或缓冲区。
- 显式配置策略后，重放不重复执行业务请求拦截器和 `transformRequest`，并复用首次发送时自定义序列化函数生成的查询串。两次发送之间校验查询参数。工厂仍更新动态头，应用将租户和幂等键固定在原请求上，不在动态头中重新生成。
- 合并 GET 时同时检查消费者与共享发送配置。显式配置策略且绑定凭据时，不合并带请求体或响应为流的 GET。恢复前释放被丢弃的响应流，策略否决时保留流供调用方消费。
- 保留显式鉴权、跳过路径、可信服务、取消和会话清理保护。鉴权拒绝不降级为通用重试。`retryPolicy`、SSE、WebSocket 和凭据核心的职责不变。

### 验收示例

上例中查询 POST 允许恢复，支付 POST 被回调排除，PUT 不在方法列表中。三者的调用点均不需要额外配置。仅设置 `methods: 'all'` 时，可重发的普通 JSON 写请求允许恢复一次。未配置策略时，所有写请求仍不自动恢复。
