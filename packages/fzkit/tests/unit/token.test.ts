import { describe, expect, it } from "vitest";
import {
  extractBareAccessToken,
  formatAccessToken,
  normalizeTokenResult,
  resolveAuthFingerprint,
  resolveExplicitAuthIntent,
  sanitizeProviderHeaders,
} from "../../src/http-client/utils/token";

describe("formatAccessToken", () => {
  it("标准前缀 → 前缀 + 空格 + token", () => {
    expect(formatAccessToken("Bearer", "abc123")).toBe("Bearer abc123");
  });

  it("空前缀（空字符串）→ 仅返回 token", () => {
    expect(formatAccessToken("", "abc123")).toBe("abc123");
  });

  it("纯空格前缀（trim 后为空）→ 仅返回 token", () => {
    expect(formatAccessToken("   ", "abc123")).toBe("abc123");
  });

  it("前缀含前后空格 → trim 后拼接", () => {
    expect(formatAccessToken("  Token  ", "abc123")).toBe("Token abc123");
  });

  it("token 为空字符串 → 前缀 + 空格 + 空字符串", () => {
    expect(formatAccessToken("Bearer", "")).toBe("Bearer ");
  });
});

describe("normalizeTokenResult", () => {
  it("字符串 token → { token, expiresAt: null }", () => {
    expect(normalizeTokenResult("my-token")).toEqual({
      token: "my-token",
      expiresAt: null,
    });
  });

  it("空字符串 → { token: '', expiresAt: null }", () => {
    expect(normalizeTokenResult("")).toEqual({
      token: "",
      expiresAt: null,
    });
  });

  it("null → { token: '', expiresAt: null }", () => {
    expect(normalizeTokenResult(null as any)).toEqual({
      token: "",
      expiresAt: null,
    });
  });

  it("undefined → { token: '', expiresAt: null }", () => {
    expect(normalizeTokenResult(undefined as any)).toEqual({
      token: "",
      expiresAt: null,
    });
  });

  it("对象无 expiresAt → { token, expiresAt: null }", () => {
    expect(normalizeTokenResult({ token: "abc" } as any)).toEqual({
      token: "abc",
      expiresAt: null,
    });
  });

  it("对象 token 为 null → { token: '', expiresAt: null }", () => {
    expect(normalizeTokenResult({ token: null } as any)).toEqual({
      token: "",
      expiresAt: null,
    });
  });

  it("对象 token 为 undefined → { token: '', expiresAt: null }", () => {
    expect(normalizeTokenResult({ token: undefined } as any)).toEqual({
      token: "",
      expiresAt: null,
    });
  });

  it("非 string 原始值（number/boolean/array）→ 安全归一为空 token，不 TypeError", () => {
    for (const dirty of [0, false, true, 123, ["x"]] as const) {
      expect(normalizeTokenResult(dirty as any)).toEqual({
        token: "",
        expiresAt: null,
      });
    }
  });

  it("对象 token 为非 string → 安全归一为空 token，不 TypeError", () => {
    for (const dirty of [0, false, true, 12345, { nested: 1 }, ["t"]] as const) {
      const result = normalizeTokenResult({
        token: dirty,
        expiresAt: Date.now() + 60_000,
      } as any);
      expect(result.token).toBe("");
      // expiresAt 仍可独立解析；脏的是 token，不是 expiresAt
      expect(result.expiresAt === null || result.expiresAt instanceof Date).toBe(true);
    }
  });

  it("空白字符串 token → trim 后为空", () => {
    expect(normalizeTokenResult("  \t  ")).toEqual({
      token: "",
      expiresAt: null,
    });
    expect(normalizeTokenResult({ token: "  \t  " } as any)).toEqual({
      token: "",
      expiresAt: null,
    });
  });

  it("expiresAt 为 0 → expiresAt: null", () => {
    expect(normalizeTokenResult({ token: "abc", expiresAt: 0 })).toEqual({
      token: "abc",
      expiresAt: null,
    });
  });

  it("expiresAt 为 null → expiresAt: null", () => {
    expect(
      normalizeTokenResult({ token: "abc", expiresAt: null } as any),
    ).toEqual({ token: "abc", expiresAt: null });
  });

  it("expiresAt 为 undefined → expiresAt: null", () => {
    expect(
      normalizeTokenResult({ token: "abc", expiresAt: undefined } as any),
    ).toEqual({ token: "abc", expiresAt: null });
  });

  it("expiresAt 为空字符串 → expiresAt: null", () => {
    expect(normalizeTokenResult({ token: "abc", expiresAt: "" } as any)).toEqual({
      token: "abc",
      expiresAt: null,
    });
  });

  it("expiresAt 为无效日期字符串 → expiresAt: null", () => {
    expect(
      normalizeTokenResult({ token: "abc", expiresAt: "not-a-date" }),
    ).toEqual({ token: "abc", expiresAt: null });
  });

  it("expiresAt 为有效数字时间戳 → 返回 Date 对象", () => {
    const ts = 1700000000000;
    const result = normalizeTokenResult({ token: "abc", expiresAt: ts });
    expect(result.token).toBe("abc");
    expect(result.expiresAt).toBeInstanceOf(Date);
    expect(result.expiresAt!.getTime()).toBe(ts);
  });

  it("expiresAt 为有效 ISO 字符串 → 返回 Date 对象", () => {
    const iso = "2024-11-15T00:00:00.000Z";
    const result = normalizeTokenResult({ token: "abc", expiresAt: iso });
    expect(result.token).toBe("abc");
    expect(result.expiresAt).toBeInstanceOf(Date);
    expect(result.expiresAt!.toISOString()).toBe(iso);
  });

  it("expiresAt 为 Date 对象 → 返回 Date 对象", () => {
    const date = new Date("2024-12-25T00:00:00.000Z");
    const result = normalizeTokenResult({ token: "abc", expiresAt: date as any });
    expect(result.token).toBe("abc");
    expect(result.expiresAt).toBeInstanceOf(Date);
    expect(result.expiresAt!.getTime()).toBe(date.getTime());
  });

  it("expiresAt 为脏类型（boolean/array/object/symbol/function）→ expiresAt: null，不 TypeError", () => {
    const dirtyValues = [
      true,
      false,
      ["2024-01-01"],
      { at: 1 },
      Symbol("expires"),
      () => Date.now(),
    ] as const;

    for (const dirty of dirtyValues) {
      expect(() =>
        normalizeTokenResult({ token: "abc", expiresAt: dirty } as any),
      ).not.toThrow();
      expect(
        normalizeTokenResult({ token: "abc", expiresAt: dirty } as any),
      ).toEqual({
        token: "abc",
        expiresAt: null,
      });
    }
  });

  it("expiresAt 为 NaN / Infinity → expiresAt: null", () => {
    expect(
      normalizeTokenResult({ token: "abc", expiresAt: Number.NaN } as any),
    ).toEqual({ token: "abc", expiresAt: null });
    expect(
      normalizeTokenResult({ token: "abc", expiresAt: Number.POSITIVE_INFINITY } as any),
    ).toEqual({ token: "abc", expiresAt: null });
  });
});

describe("extractBareAccessToken", () => {
  it("Bearer + 空格 → 裸 token", () => {
    expect(extractBareAccessToken("Bearer abc123", "Bearer")).toBe("abc123");
  });

  it("Bearer 无空格 → 裸 token", () => {
    expect(extractBareAccessToken("Bearerabc123", "Bearer")).toBe("abc123");
  });

  it("无前缀裸 token → 原值", () => {
    expect(extractBareAccessToken("abc123", "Bearer")).toBe("abc123");
  });

  it("空值 / 空白 → 空串", () => {
    expect(extractBareAccessToken("", "Bearer")).toBe("");
    expect(extractBareAccessToken("   ", "Bearer")).toBe("");
    expect(extractBareAccessToken(null, "Bearer")).toBe("");
  });

  it("数组 header 取首项", () => {
    expect(extractBareAccessToken(["Bearer abc123", "ignored"], "Bearer")).toBe("abc123");
  });

  it("空前缀时返回原 header", () => {
    expect(extractBareAccessToken("Bearer abc123", "")).toBe("Bearer abc123");
  });
});



describe("sanitizeProviderHeaders", () => {
  it("剔除 accessTokenHeaderName（大小写不敏感），保留其他 header", () => {
    expect(
      sanitizeProviderHeaders(
        {
          Authorization: "Bearer x",
          authorization: "Bearer y",
          AUTHORIZATION: "Bearer z",
          "x-trace-id": "t1",
          "X-Tenant-Id": "tenant",
        },
        "Authorization",
      ),
    ).toEqual({
      "x-trace-id": "t1",
      "X-Tenant-Id": "tenant",
    });
  });

  it("自定义 accessTokenHeaderName 同样大小写不敏感剔除", () => {
    expect(
      sanitizeProviderHeaders(
        {
          "X-Access-Token": "a",
          "x-access-token": "b",
          "x-trace-id": "t1",
        },
        "X-Access-Token",
      ),
    ).toEqual({
      "x-trace-id": "t1",
    });
  });

  it("undefined / 空对象安全处理", () => {
    expect(sanitizeProviderHeaders(undefined, "Authorization")).toBeUndefined();
    expect(sanitizeProviderHeaders({}, "Authorization")).toEqual({});
  });
});

describe("resolveExplicitAuthIntent", () => {
  it("null/undefined → 非显式", () => {
    expect(resolveExplicitAuthIntent(undefined, "Bearer")).toEqual({
      isExplicit: false,
      isEmpty: false,
      bareToken: "",
    });
    expect(resolveExplicitAuthIntent(null, "Bearer")).toEqual({
      isExplicit: false,
      isEmpty: false,
      bareToken: "",
    });
  });

  it("空串 → 显式空", () => {
    expect(resolveExplicitAuthIntent("", "Bearer")).toEqual({
      isExplicit: true,
      isEmpty: true,
      bareToken: "",
    });
    expect(resolveExplicitAuthIntent("   ", "Bearer")).toEqual({
      isExplicit: true,
      isEmpty: true,
      bareToken: "",
    });
  });

  it("非空 Authorization → 显式非空", () => {
    expect(resolveExplicitAuthIntent("Bearer abc", "Bearer")).toEqual({
      isExplicit: true,
      isEmpty: false,
      bareToken: "abc",
    });
  });
});

describe("resolveAuthFingerprint", () => {
  it("无 header → __none__", () => {
    expect(resolveAuthFingerprint(undefined, "Bearer")).toBe("__none__");
    expect(resolveAuthFingerprint(null, "Bearer")).toBe("__none__");
  });

  it("空 header → __empty__", () => {
    expect(resolveAuthFingerprint("", "Bearer")).toBe("__empty__");
    expect(resolveAuthFingerprint("Bearer   ", "Bearer")).toBe("__empty__");
  });

  it("非空 header → bare token", () => {
    expect(resolveAuthFingerprint("Bearer abc", "Bearer")).toBe("abc");
    expect(resolveAuthFingerprint("abc", "Bearer")).toBe("abc");
  });
});
