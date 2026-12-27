/**
 * 校验目标地址是否与实例 baseURL 同源且不含 URL 凭据信息（user:pass@）。
 * 无页面来源的运行环境仅允许相对路径；绝对地址必须显式配置 http(s) baseURL。
 *
 * 本模块保持零 Axios 依赖，供 HTTP 与独立 SSE 共同复用。
 */
export function matchesServiceOrigin(baseURL: string | undefined, targetUri: string): boolean {
  try {
    const page = globalThis.location?.href;
    const base = globalThis.document?.baseURI ?? page;
    if (!page && !/^https?:\/\//i.test(baseURL ?? '')) {
      // 无页面来源的环境只允许相对路径，绝对地址须显式配置实例 baseURL。
      return !/^(?:[a-z][a-z\d+.-]*:|[\\/]{2})/i.test(targetUri.trim().replace(/[\t\n\r]/g, ''));
    }
    const trusted = new URL(baseURL || page || '', page);
    const target = new URL(targetUri, base);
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
