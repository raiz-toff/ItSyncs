/** What the page may load: its own files, and nothing from another site. No script or style inline. */
const POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
] as const;

export const CSP = POLICY.join("; ");

/** What the server should send with each file. `frame-ancestors` works only as a header. */
export const HEADERS: Readonly<Record<string, string>> = {
  "content-security-policy": `${CSP}; frame-ancestors 'none'`,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};
