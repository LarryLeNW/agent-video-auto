import { describe, expect, it } from 'vitest';
import { flowPartition, isAllowedFlowNavigation, isGoogleUrl, newFlowSecret, parseAccountLabel } from '../src/main/flow/session';

describe('flow session helpers', () => {
  it('gives every account its own partition', () => {
    const a = flowPartition(newFlowSecret());
    const b = flowPartition(newFlowSecret());
    expect(a).toMatch(/^persist:flow-[0-9a-f-]{36}$/);
    expect(a).not.toBe(b);
    expect(() => flowPartition(null)).toThrow(/xoá và thêm lại/);
    expect(() => flowPartition('{"partition":"persist:main"}')).toThrow();
  });

  it("reads the account from Google's account button label", () => {
    expect(parseAccountLabel('Google Account: An Nguyen\n(an.nguyen@example.com)')).toEqual({
      name: 'An Nguyen',
      email: 'an.nguyen@example.com',
    });
    expect(parseAccountLabel('Tài khoản Google: Trần Bình (binh+flow@example.co.uk)')).toEqual({
      name: 'Trần Bình',
      email: 'binh+flow@example.co.uk',
    });
    expect(parseAccountLabel('an@example.com')).toEqual({ name: null, email: 'an@example.com' });
    expect(parseAccountLabel('Sign in')).toBeNull();
  });

  it('keeps Google pages in the Flow window and sends the rest outside', () => {
    expect(isGoogleUrl('https://labs.google/fx/tools/flow')).toBe(true);
    expect(isGoogleUrl('https://accounts.google.com/v3/signin')).toBe(true);
    expect(isGoogleUrl('https://www.google.com.vn/')).toBe(true);
    expect(isGoogleUrl('https://lh3.googleusercontent.com/a.png')).toBe(true);
    expect(isGoogleUrl('http://accounts.google.com/')).toBe(false);
    expect(isGoogleUrl('https://google.com.evil.example/')).toBe(false);
    expect(isGoogleUrl('https://notgoogle.com/')).toBe(false);
    expect(isAllowedFlowNavigation('about:blank')).toBe(true);
    expect(isAllowedFlowNavigation('https://flow.google.com/')).toBe(true);
    expect(isAllowedFlowNavigation('https://example.com/')).toBe(false);
  });
});
