import axios, { type InternalAxiosRequestConfig } from 'axios';
import { matchesServiceOrigin } from './origin';

/**
 * 校验请求目标是否与实例 baseURL 同源且不含 URL 凭据信息（user:pass@）。
 * 无页面来源的运行环境仅允许相对路径；绝对地址必须显式配置 http(s) baseURL。
 */
export function matchesService(
  baseURL: string | undefined,
  request: InternalAxiosRequestConfig
): boolean {
  try {
    // 不重复执行 paramsSerializer；仅判断 Axios 拼接后的服务地址。
    const address = {
      baseURL: request.baseURL ?? '',
      url: request.url,
      params: null,
      allowAbsoluteUrls: request.allowAbsoluteUrls,
    };
    const uri = axios.getUri(address);
    return matchesServiceOrigin(baseURL, uri);
  } catch {
    return false;
  }
}
