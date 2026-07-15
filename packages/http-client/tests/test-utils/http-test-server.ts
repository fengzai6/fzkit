import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import { afterEach, vi } from "vitest";

type AdapterHandler = (
  config: InternalAxiosRequestConfig,
) => Promise<Partial<AxiosResponse> | AxiosResponse>;

type MatchedAdapterHandler = {
  matcher: (config: InternalAxiosRequestConfig) => boolean;
  handler: AdapterHandler;
};

const queuedHandlers: AdapterHandler[] = [];
const matchedHandlers: MatchedAdapterHandler[] = [];

const settleSuccess = async (
  config: InternalAxiosRequestConfig,
  partial: Partial<AxiosResponse>,
): Promise<AxiosResponse> => {
  const response: AxiosResponse = {
    data: partial.data ?? null,
    status: partial.status ?? 200,
    statusText: partial.statusText ?? "OK",
    headers: partial.headers ?? {},
    config,
    request: partial.request ?? { mock: true },
  };

  // 走 axios 真实响应转换链路
  const headersForTransform = response.headers as any;
  if (typeof config.transformResponse === "function") {
    response.data = config.transformResponse(
      response.data,
      headersForTransform,
      response.status,
    );
  } else if (Array.isArray(config.transformResponse)) {
    for (const transformer of config.transformResponse) {
      response.data = transformer.call(
        config,
        response.data,
        headersForTransform,
        response.status,
      );
    }
  }

  return response;
};

const settleError = async (
  config: InternalAxiosRequestConfig,
  errorLike: {
    message?: string;
    status?: number;
    data?: unknown;
    code?: string;
    networkError?: boolean;
  },
): Promise<never> => {
  if (errorLike.networkError || errorLike.status === undefined) {
    throw new AxiosError(
      errorLike.message ?? "Network Error",
      errorLike.code ?? AxiosError.ERR_NETWORK,
      config,
      { mock: true },
    );
  }

  const response: AxiosResponse = {
    data: errorLike.data ?? null,
    status: errorLike.status,
    statusText: "Error",
    headers: {},
    config,
    request: { mock: true },
  };

  throw new AxiosError(
    errorLike.message ?? `Request failed with status code ${errorLike.status}`,
    AxiosError.ERR_BAD_RESPONSE,
    config,
    { mock: true },
    response,
  );
};

const testAdapter: AxiosAdapter = async (config) => {
  const matchedIndex = matchedHandlers.findIndex(({ matcher }) => matcher(config));
  const handler =
    matchedIndex >= 0
      ? matchedHandlers.splice(matchedIndex, 1)[0]?.handler
      : queuedHandlers.shift();

  if (!handler) {
    throw new AxiosError(
      `No test handler for ${String(config.method ?? "get").toUpperCase()} ${config.baseURL ?? ""}${config.url ?? ""}`,
      AxiosError.ERR_BAD_REQUEST,
      config,
    );
  }

  try {
    const result = await handler(config);
    return settleSuccess(config, result);
  } catch (error) {
    if (axios.isAxiosError(error)) {
      throw error;
    }

    if (error && typeof error === "object" && "status" in error) {
      const e = error as {
        message?: string;
        status?: number;
        data?: unknown;
        code?: string;
        networkError?: boolean;
      };
      return settleError(config, e);
    }

    throw error;
  }
};

// 让 createHttpClient 内部 axios.create 与业务 refresh 用的 axios.post
// 都走同一套真实 axios + 测试 adapter。
const originalCreate = axios.create.bind(axios);
const originalPost = axios.post.bind(axios);

vi.spyOn(axios, "create").mockImplementation((config) => {
  return originalCreate({
    adapter: testAdapter,
    ...config,
  });
});

vi.spyOn(axios, "post").mockImplementation((url, data, config) => {
  return originalPost(url, data, {
    adapter: testAdapter,
    ...config,
  });
});

export const queueResponse = (response: {
  status: number;
  data: unknown;
  headers?: AxiosResponse["headers"];
  statusText?: string;
}) => {
  queuedHandlers.push(async () => response);
};

export const queueCustomHandler = (handler: AdapterHandler) => {
  queuedHandlers.push(handler);
};

export const queueMatchedHandler = (
  matcher: (config: InternalAxiosRequestConfig) => boolean,
  handler: AdapterHandler,
) => {
  matchedHandlers.push({ matcher, handler });
};

export const queueAxiosError = ({
  message = "Request failed",
  status,
  data,
  networkError = false,
  code,
}: {
  message?: string;
  status?: number;
  data?: unknown;
  networkError?: boolean;
  code?: string;
}) => {
  queuedHandlers.push(async (config) => {
    return settleError(config, { message, status, data, networkError, code });
  });
};

export const createTokenStore = (
  initialAccessToken: string,
  initialRefreshToken: string,
) => {
  let accessToken = initialAccessToken;
  let refreshToken = initialRefreshToken;

  return {
    getAccessToken: vi.fn(async () => accessToken),
    getRefreshToken: vi.fn(async () => refreshToken),
    setAccessToken: vi.fn((nextAccessToken: string) => {
      accessToken = nextAccessToken;
    }),
    setRefreshToken: vi.fn((nextRefreshToken: string) => {
      refreshToken = nextRefreshToken;
    }),
    clearAuth: vi.fn(() => {
      accessToken = "";
      refreshToken = "";
    }),
  };
};

export const createRefreshAccessToken = (
  tokenStore: ReturnType<typeof createTokenStore>,
) => {
  return async () => {
    const refreshToken = await tokenStore.getRefreshToken();
    if (!refreshToken) {
      throw new Error("missing refreshToken");
    }

    const response = await axios.post("/auth/refresh", { refreshToken });
    const data = response.data as {
      accessToken?: string;
      refreshToken?: string;
    };

    if (!data.accessToken) {
      throw new Error("missing accessToken");
    }

    tokenStore.setAccessToken(data.accessToken);
    if (data.refreshToken !== undefined) {
      tokenStore.setRefreshToken(data.refreshToken);
    }
    return data.accessToken;
  };
};

export const wait = (ms: number) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export const getHeader = (
  headers: unknown,
  name: string,
): string | undefined => {
  if (!headers) return undefined;

  if (headers instanceof AxiosHeaders) {
    const value = headers.get(name);
    return value == null ? undefined : String(value);
  }

  if (typeof headers === "object") {
    const record = headers as Record<string, unknown>;
    const direct = record[name] ?? record[name.toLowerCase()] ?? record[name.toUpperCase()];
    if (direct == null) return undefined;
    return Array.isArray(direct) ? String(direct[0]) : String(direct);
  }

  return undefined;
};

afterEach(() => {
  queuedHandlers.length = 0;
  matchedHandlers.length = 0;
  vi.clearAllMocks();
});
