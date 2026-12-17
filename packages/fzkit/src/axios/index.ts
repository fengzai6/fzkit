import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import type { Credential } from '../session';
import type { AuthReplayPolicy } from '../http-client/types/http-client-options';
import { allowsAuthReplay, canReplay, captureReplayGuard } from '../http-client/utils/can-replay';
import { resolveAdapter } from '../http-client/utils/resolve-adapter';

export type { AuthReplayPolicy };

function matchesService(baseURL: string | undefined, request: InternalAxiosRequestConfig) {
  try {
    // 不重复执行 paramsSerializer；仅判断 Axios 拼接后的服务地址。
    const address = {
      baseURL: request.baseURL ?? '',
      url: request.url,
      params: null,
      allowAbsoluteUrls: true,
    };
    const uri = axios.getUri(address);
    const page = globalThis.location?.href;
    const base = globalThis.document?.baseURI ?? page;
    if (!page && !/^https?:\/\//i.test(baseURL ?? '')) {
      // 无页面来源的环境只允许相对路径，绝对地址须显式配置实例 baseURL。
      return !/^(?:[a-z][a-z\d+.\-]*:|[\\/]{2})/i.test(uri.trim().replace(/[\t\n\r]/g, ''));
    }
    const trusted = new URL(baseURL || page || '', page);
    const target = new URL(uri, base);
    return (
      /^https?:$/.test(target.protocol) &&
      trusted.origin === target.origin &&
      !target.username &&
      !target.password
    );
  } catch {
    return false;
  }
}

function checkCanceled(config: InternalAxiosRequestConfig) {
  config.cancelToken?.throwIfRequested();
  if (config.signal?.aborted) throw new axios.CanceledError('canceled', config);
}

/** 绑定到可信服务专用实例。刷新请求应使用未绑定该凭据的实例。 */
export function attachAxiosSession(
  instance: AxiosInstance,
  credential: Credential,
  { authReplayPolicy }: { authReplayPolicy?: AuthReplayPolicy } = {}
): () => void {
  const baseURL = instance.defaults.baseURL;
  const id = instance.interceptors.request.use((config) => {
    const original = config.adapter ?? axios.defaults.adapter;
    // 在业务拦截器和 transformRequest 之后处理授权，重放时不重复执行转换和拦截器。
    config.adapter = async (request) => {
      request.adapter = original;
      const send = resolveAdapter(original, request);
      if (request.auth || request.headers.has('Authorization') || !matchesService(baseURL, request))
        return send(request);

      const snapshot = await credential.getCredential();
      checkCanceled(request);
      if (snapshot.token) request.headers.set('Authorization', `Bearer ${snapshot.token}`);
      if (!canReplay(request, authReplayPolicy)) return send(request);
      const unchanged = captureReplayGuard(request, 'Authorization');
      let response;
      let failure;
      try {
        response = await send(request);
        if (response.status !== 401) return response;
      } catch (error) {
        if (!axios.isAxiosError(error) || error.response?.status !== 401) throw error;
        response = error.response;
        failure = error;
      }

      checkCanceled(request);
      if (!unchanged() || !allowsAuthReplay(request, authReplayPolicy)) {
        if (failure) throw failure;
        return response;
      }
      checkCanceled(request);
      const next = await credential.recover(snapshot);
      checkCanceled(request);
      if (next.token) request.headers.set('Authorization', `Bearer ${next.token}`);
      else request.headers.delete('Authorization');
      return send(request);
    };
    return config;
  });

  return () => instance.interceptors.request.eject(id);
}
