import { describe, expect, it } from 'vitest';
import { isAllowedNavigationUrl } from '../src/urlSafety';

describe('isAllowedNavigationUrl', () => {
  it('allows http and https URLs', () => {
    expect(isAllowedNavigationUrl('https://example.com/path')).toBe(true);
    expect(isAllowedNavigationUrl('http://example.com')).toBe(true);
  });

  it('allows root-relative paths', () => {
    expect(isAllowedNavigationUrl('/dashboard/deposit')).toBe(true);
  });

  it('rejects executable and opaque schemes', () => {
    expect(isAllowedNavigationUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedNavigationUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
    expect(isAllowedNavigationUrl('vbscript:msgbox(1)')).toBe(false);
  });

  it('rejects protocol-relative and schemeless hosts', () => {
    expect(isAllowedNavigationUrl('//evil.example/phish')).toBe(false);
    expect(isAllowedNavigationUrl('example.com/path')).toBe(false);
  });
});