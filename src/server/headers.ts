/**
 * Security headers. Static pages get theirs from public/_headers (the Worker
 * does not run for them); a unit test keeps that file in step with PAGE_HEADERS.
 * Worker responses (the JSON API and the MCP endpoint) get API_HEADERS.
 */

export const CANONICAL_ORIGIN = 'https://cad.hardenwallace.dev';

const COMMON: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
};

export const PAGE_CSP = [
  "default-src 'self'",
  // Cloudflare Web Analytics is switched on for the hardenwallace.dev zone and injects its beacon.
  "script-src 'self' https://static.cloudflareinsights.com",
  "style-src 'self'",
  "img-src 'self' data:",
  // 'self' covers same-origin WebSockets in current browsers; the live host is listed for older ones.
  `connect-src 'self' https://cloudflareinsights.com wss://${new URL(CANONICAL_ORIGIN).host}`,
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export const PAGE_HEADERS: Record<string, string> = { ...COMMON, 'Content-Security-Policy': PAGE_CSP };

export const API_HEADERS: Record<string, string> = {
  ...COMMON,
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
};

/** Adds any of `headers` a Worker response lacks. A WebSocket upgrade (101) is passed through untouched. */
export function withHeaders(response: Response, headers: Record<string, string>): Response {
  if (response.status === 101) return response;
  const secured = new Response(response.body, response);
  for (const [name, value] of Object.entries(headers)) {
    if (!secured.headers.has(name)) secured.headers.set(name, value);
  }
  return secured;
}
