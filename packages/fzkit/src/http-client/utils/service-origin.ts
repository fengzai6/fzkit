import axios, { type InternalAxiosRequestConfig } from 'axios';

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
    const page = globalThis.location?.href;
    const base = globalThis.document?.baseURI ?? page;
    if (!page && !/^https?:\/\//i.test(baseURL ?? '')) {
      // 无页面来源的环境只允许相对路径，绝对地址须显式配置实例 baseURL。
      return !/^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(uri.trim().replace(/[\t\n\r]/g, ''));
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
