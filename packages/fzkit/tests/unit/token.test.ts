import { describe, expect, it } from 'vitest';
import {
  extractBareAccessToken,
  formatAccessToken,
  resolveAuthFingerprint,
  sanitizeProviderHeaders,
} from '../../src/http-client/utils/token';

describe('formatAccessToken', () => {
  it('标准前缀 → 前缀 + 空格 + token', () => {
    expect(formatAccessToken('Bearer', 'abc123')).toBe('Bearer abc123');
  });

  it('空前缀（空字符串）→ 仅返回 token', () => {
    expect(formatAccessToken('', 'abc123')).toBe('abc123');
  });

  it('纯空格前缀（trim 后为空）→ 仅返回 token', () => {
    expect(formatAccessToken('   ', 'abc123')).toBe('abc123');
  });

  it('前缀含前后空格 → trim 后拼接', () => {
    expect(formatAccessToken('  Token  ', 'abc123')).toBe('Token abc123');
  });

  it('token 为空字符串 → 前缀 + 空格 + 空字符串', () => {
    expect(formatAccessToken('Bearer', '')).toBe('Bearer ');
  });
});

describe('extractBareAccessToken', () => {
  it('Bearer + 空格 → 裸 token', () => {
    expect(extractBareAccessToken('Bearer abc123', 'Bearer')).toBe('abc123');
  });

  it('Bearer 无空格 → 裸 token', () => {
    expect(extractBareAccessToken('Bearerabc123', 'Bearer')).toBe('abc123');
  });

  it('无前缀裸 token → 原值', () => {
    expect(extractBareAccessToken('abc123', 'Bearer')).toBe('abc123');
  });

  it('空值 / 空白 → 空串', () => {
    expect(extractBareAccessToken('', 'Bearer')).toBe('');
    expect(extractBareAccessToken('   ', 'Bearer')).toBe('');
    expect(extractBareAccessToken(null, 'Bearer')).toBe('');
  });

  it('数组 header 取首项', () => {
    expect(extractBareAccessToken(['Bearer abc123', 'ignored'], 'Bearer')).toBe('abc123');
  });

  it('空前缀时返回原 header', () => {
    expect(extractBareAccessToken('Bearer abc123', '')).toBe('Bearer abc123');
  });
});

describe('sanitizeProviderHeaders', () => {
  it('剔除 accessTokenHeaderName（大小写不敏感），保留其他 header', () => {
    expect(
      sanitizeProviderHeaders(
        {
          Authorization: 'Bearer x',
          authorization: 'Bearer y',
          AUTHORIZATION: 'Bearer z',
          'x-trace-id': 't1',
          'X-Tenant-Id': 'tenant',
        },
        'Authorization'
      )
    ).toEqual({
      'x-trace-id': 't1',
      'X-Tenant-Id': 'tenant',
    });
  });

  it('自定义 accessTokenHeaderName 同样大小写不敏感剔除', () => {
    expect(
      sanitizeProviderHeaders(
        {
          'X-Access-Token': 'a',
          'x-access-token': 'b',
          'x-trace-id': 't1',
        },
        'X-Access-Token'
      )
    ).toEqual({
      'x-trace-id': 't1',
    });
  });

  it('undefined / 空对象安全处理', () => {
    expect(sanitizeProviderHeaders(undefined, 'Authorization')).toBeUndefined();
    expect(sanitizeProviderHeaders({}, 'Authorization')).toEqual({});
  });
});

describe('resolveAuthFingerprint', () => {
  it('无 header → __none__', () => {
    expect(resolveAuthFingerprint(undefined, 'Bearer')).toBe('__none__');
    expect(resolveAuthFingerprint(null, 'Bearer')).toBe('__none__');
  });

  it('空 header → __empty__', () => {
    expect(resolveAuthFingerprint('', 'Bearer')).toBe('__empty__');
    expect(resolveAuthFingerprint('Bearer   ', 'Bearer')).toBe('__empty__');
  });

  it('非空 header → bare token', () => {
    expect(resolveAuthFingerprint('Bearer abc', 'Bearer')).toBe('abc');
    expect(resolveAuthFingerprint('abc', 'Bearer')).toBe('abc');
  });
});
