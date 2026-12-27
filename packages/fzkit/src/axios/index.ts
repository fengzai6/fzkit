import axios, {
  type AxiosAdapter,
  type AxiosInstance,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from 'axios';
import type { Credential } from '../session';
import { DEFAULT_AUTH_HEADER, DEFAULT_UNAUTHORIZED_STATUS_CODE } from '../http-client/constants';
import type { AuthReplayPolicy } from '../http-client/types/http-client-options';
import { resolveAdapter } from '../http-client/utils/resolve-adapter';
import { executeWithTransportCoordinator } from '../http-client/utils/transport-coordinator';

export type { AuthReplayPolicy };

export interface AttachAxiosSessionOptions {
  /** access token 注入的请求头名称。默认 `Authorization`。 */
  accessTokenHeaderName?: string;
  /** access token 前缀。默认 `Bearer`；为空串时发送裸 token。 */
  accessTokenPrefix?: string;
  /** 触发鉴权恢复的 HTTP 状态码。默认 `401`。 */
  unauthorizedStatusCode?: number;
  /** 命中后跳过响应鉴权恢复的路径前缀列表。 */
  skipRefreshUrls?: string[];
  /** 客户端级鉴权重放策略。 */
  authReplayPolicy?: AuthReplayPolicy;
  /** 通过业务成功响应判断是否需要刷新凭据并重放。 */
  shouldRefreshByResponse?: (response: AxiosResponse<unknown>) => boolean;
}

/**
 * 绑定到可信服务专用实例。刷新请求应使用未绑定该凭据的实例。
 *
 * Axios 默认按 LIFO 顺序执行 request 拦截器：若未禁用 `legacyInterceptorReqResOrdering`，
 * 请在注册业务 request 拦截器之前调用 `attachAxiosSession`，以确保协调层在业务拦截器之后、
 * 底层 adapter 之前运行（重放时不重复执行业务拦截器与 `transformRequest`）。
 */
export function attachAxiosSession(
  instance: AxiosInstance,
  credential: Credential,
  options: AttachAxiosSessionOptions = {}
): () => void {
  const wrappedAdapters = new WeakSet<AxiosAdapter>();

  const id = instance.interceptors.request.use((config: InternalAxiosRequestConfig) => {
    const original = config.adapter ?? axios.defaults.adapter;
    if (typeof original === 'function' && wrappedAdapters.has(original)) {
      return config;
    }
    // 在业务拦截器和 transformRequest 之后进入协调层，重放时不重复执行转换和拦截器。
    const coordinated: AxiosAdapter = (request) => {
      request.adapter = original;
      const send = resolveAdapter(original, request);
      return executeWithTransportCoordinator(
        request,
        {
          baseURL: instance.defaults.baseURL,
          credential,
          authReplayPolicy: options.authReplayPolicy,
          accessTokenHeaderName: options.accessTokenHeaderName ?? DEFAULT_AUTH_HEADER.name,
          accessTokenPrefix: options.accessTokenPrefix ?? DEFAULT_AUTH_HEADER.prefix,
          unauthorizedStatusCode:
            options.unauthorizedStatusCode ?? DEFAULT_UNAUTHORIZED_STATUS_CODE,
          skipRefreshUrls: options.skipRefreshUrls ?? [],
          shouldRefreshByResponse: options.shouldRefreshByResponse,
        },
        (nextRequest) => send(nextRequest)
      );
    };
    wrappedAdapters.add(coordinated);
    config.adapter = coordinated;
    return config;
  });

  return () => instance.interceptors.request.eject(id);
}
