import { describe, expect, it } from "vitest";
import { omitUndefinedOptions } from "../../src/http-client/utils/common";

describe("omitUndefinedOptions", () => {
  it("过滤显式 undefined，保留 null/false/0/空串", () => {
    expect(
      omitUndefinedOptions({
        a: 1,
        b: undefined,
        c: null,
        d: false,
        e: 0,
        f: "",
      }),
    ).toEqual({
      a: 1,
      c: null,
      d: false,
      e: 0,
      f: "",
    });
  });
});
