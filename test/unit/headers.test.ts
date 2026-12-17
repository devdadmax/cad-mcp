import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { API_HEADERS, PAGE_CSP, PAGE_HEADERS } from '../../src/server/headers';

/** Parses the `/*` block of a Workers static assets _headers file. */
function staticHeaders(): Record<string, string> {
  const lines = readFileSync(new URL('../../public/_headers', import.meta.url), 'utf8').split('\n');
  const headers: Record<string, string> = {};
  let inBlock = false;
  for (const line of lines) {
    if (line.startsWith('#') || !line.trim()) continue;
    if (!line.startsWith(' ')) {
      inBlock = line.trim() === '/*';
      continue;
    }
    if (!inBlock) continue;
    const at = line.indexOf(':');
    headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return headers;
}

describe('security headers', () => {
  it('serves static pages exactly the headers the Worker uses for pages', () => {
    expect(staticHeaders()).toEqual(PAGE_HEADERS);
  });

  it('keeps pages to their own origin and out of frames', () => {
    for (const directive of [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
    ]) {
      expect(PAGE_CSP).toContain(directive);
    }
    expect(PAGE_CSP).not.toContain('unsafe-inline');
    expect(PAGE_CSP).not.toContain('unsafe-eval');
    expect(PAGE_HEADERS['X-Content-Type-Options']).toBe('nosniff');
    expect(PAGE_HEADERS['Referrer-Policy']).toBe('strict-origin-when-cross-origin');
    expect(API_HEADERS['Content-Security-Policy']).toBe("default-src 'none'; frame-ancestors 'none'");
  });
});
