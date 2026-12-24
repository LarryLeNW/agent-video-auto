import { describe, expect, it } from 'vitest';
import { cookieSetDetails, hasSignInCookies, isGoogleCookieDomain, parseCookieExport } from '../src/main/flow/cookies';

// Fake values — never real session cookies.
const cookie = (over: Record<string, unknown>) => ({ name: 'x', value: 'v', domain: '.google.com', path: '/', ...over });

describe('parseCookieExport', () => {
  it('reads both the {cookies:[...]} wrapper and a bare array', () => {
    const one = cookie({ name: 'SID', value: 'abc' });
    expect(parseCookieExport(JSON.stringify({ url: 'https://flow.google.com', cookies: [one] }))).toHaveLength(1);
    expect(parseCookieExport(JSON.stringify([one]))).toHaveLength(1);
  });

  it('keeps only Google cookies and drops the rest', () => {
    const cookies = parseCookieExport(
      JSON.stringify([
        cookie({ name: 'SID', domain: '.google.com' }),
        cookie({ name: 'OSID', domain: 'flow.google.com', hostOnly: true }),
        cookie({ name: 'tracker', domain: '.doubleclick.net' }),
        cookie({ name: 'evil', domain: '.google.com.attacker.test' }),
      ]),
    );
    expect(cookies.map((c) => c.name)).toEqual(['SID', 'OSID']);
  });

  it('maps sameSite, expiry and host-only flags', () => {
    const [c] = parseCookieExport(
      JSON.stringify([cookie({ name: 'NID', domain: '.google.com', sameSite: 'no_restriction', secure: true, httpOnly: true, expirationDate: 123.5 })]),
    );
    expect(c).toMatchObject({ sameSite: 'no_restriction', secure: true, httpOnly: true, hostOnly: false, expirationDate: 123.5 });
    const [session] = parseCookieExport(JSON.stringify([cookie({ name: 'SID', session: true, expirationDate: 999 })]));
    expect(session.expirationDate).toBeUndefined();
    const [host] = parseCookieExport(JSON.stringify([cookie({ name: 'OSID', domain: 'flow.google.com' })]));
    expect(host.hostOnly).toBe(true); // no leading dot ⇒ host-only even if the flag is missing
  });

  it('throws a clear error on bad input', () => {
    expect(() => parseCookieExport('not json')).toThrow(/JSON/);
    expect(() => parseCookieExport('{"a":1}')).toThrow(/đúng dạng/);
    expect(() => parseCookieExport(JSON.stringify([cookie({ domain: '.doubleclick.net' })]))).toThrow(/Google/);
  });
});

describe('cookieSetDetails', () => {
  it('builds the URL from the domain and omits domain for host-only cookies', () => {
    const [domainCookie] = parseCookieExport(JSON.stringify([cookie({ name: 'SID', domain: '.google.com', path: '/' })]));
    expect(cookieSetDetails(domainCookie)).toMatchObject({ url: 'https://google.com/', domain: '.google.com' });
    const [hostCookie] = parseCookieExport(JSON.stringify([cookie({ name: 'OSID', domain: 'flow.google.com', path: '/' })]));
    const details = cookieSetDetails(hostCookie);
    expect(details.url).toBe('https://flow.google.com/');
    expect('domain' in details).toBe(false);
  });

  it('forces Secure for SameSite=None cookies (Chromium rejects them otherwise)', () => {
    const [c] = parseCookieExport(JSON.stringify([cookie({ sameSite: 'no_restriction', secure: false })]));
    expect(cookieSetDetails(c).secure).toBe(true);
  });
});

describe('sign-in detection', () => {
  it('recognizes the Google sign-in cookies', () => {
    expect(hasSignInCookies(parseCookieExport(JSON.stringify([cookie({ name: '__Secure-1PSID' })])))).toBe(true);
    expect(hasSignInCookies(parseCookieExport(JSON.stringify([cookie({ name: 'NID' })])))).toBe(false);
  });

  it('isGoogleCookieDomain is strict about the suffix', () => {
    expect(isGoogleCookieDomain('.google.com')).toBe(true);
    expect(isGoogleCookieDomain('flow.google.com')).toBe(true);
    expect(isGoogleCookieDomain('labs.google')).toBe(true);
    expect(isGoogleCookieDomain('google.com.attacker.test')).toBe(false);
    expect(isGoogleCookieDomain('notgoogle.com')).toBe(false);
  });
});
