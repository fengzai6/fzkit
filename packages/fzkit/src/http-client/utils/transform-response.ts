import axios, {
  AxiosHeaders,
  type AxiosResponse,
  type AxiosResponseTransformer,
  type InternalAxiosRequestConfig,
} from 'axios';

function toTransformerList(
  transforms: AxiosResponseTransformer | AxiosResponseTransformer[] | undefined
): AxiosResponseTransformer[] {
  if (!transforms) return [];
  return Array.isArray(transforms) ? transforms : [transforms];
}

/**
 * 对齐 Axios dispatchRequest + transformData 语义，执行单次响应转换并归一化 headers。
 */
export function applyTransformResponse(
  config: InternalAxiosRequestConfig,
  response: AxiosResponse,
  transforms: AxiosResponseTransformer | AxiosResponseTransformer[] | undefined
): AxiosResponse {
  const fns = toTransformerList(transforms);
  const configWithResponse = config as InternalAxiosRequestConfig & { response?: AxiosResponse };
  const previousDescriptor = Object.getOwnPropertyDescriptor(configWithResponse, 'response');
  configWithResponse.response = response;
  try {
    const headers = AxiosHeaders.from(response.headers as Parameters<typeof AxiosHeaders.from>[0]);
    let data: unknown = response.data;
    for (const fn of fns) {
      data = fn.call(config, data, headers.normalize(false), response.status);
    }
    headers.normalize(false);
    response.data = data;
    response.headers = headers;
    return response;
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(configWithResponse, 'response', previousDescriptor);
    } else {
      delete configWithResponse.response;
    }
  }
}

/**
 * 若为带 response 的 AxiosError，对其 response 执行单次 transformResponse。
 * 返回是否实际执行了转换。
 */
export function applyTransformErrorResponse(
  config: InternalAxiosRequestConfig,
  error: unknown,
  transforms: AxiosResponseTransformer | AxiosResponseTransformer[] | undefined
): boolean {
  if (!axios.isAxiosError(error) || !error.response) return false;
  applyTransformResponse(config, error.response, transforms);
  return true;
}
