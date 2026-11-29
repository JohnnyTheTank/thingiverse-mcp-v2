import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { Request, Response } from 'express';

/**
 * Per-client consent for the OAuth bridge.
 *
 * Every MCP client reaches Thingiverse through this server's single Thingiverse app, so the
 * Thingiverse consent screen always shows that (trusted) app, never the MCP client asking for
 * access. Without a consent step of our own, anyone could register a client (CIMD or DCR) with
 * their own redirect_uri, send a victim an /authorize link and receive a code for the victim's
 * account (the "confused deputy" of the MCP security best practices). This page names the
 * client and where the sign-in will be sent, and only continues after the user approves it.
 *
 * The approval is bound to the browser: the sealed consent token carries a random binding that
 * must match an HttpOnly, SameSite=Strict cookie set with the page, so a cross-site form
 * submission with a consent token the attacker fetched for themselves is rejected.
 */

const BINDING_RE = /^[A-Za-z0-9_-]{22,64}$/;

export function consentCookieName(secure: boolean): string {
  return secure ? '__Host-tvmcp_consent' : 'tvmcp_consent';
}

/** The browser binding from the request's cookie, or a fresh one. */
export function browserBinding(req: Request | undefined, cookieName: string): string {
  const existing = readCookie(req?.headers.cookie, cookieName);
  return existing && BINDING_RE.test(existing) ? existing : randomBytes(24).toString('base64url');
}

export function setBindingCookie(res: Response, cookieName: string, value: string, secure: boolean) {
  const parts = [`${cookieName}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=600'];
  if (secure) parts.push('Secure');
  res.append('Set-Cookie', parts.join('; '));
}

export function bindingMatches(req: Request, cookieName: string, expected: string): boolean {
  const given = readCookie(req.headers.cookie, cookieName);
  if (!given) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

export interface ConsentPageInput {
  clientName: string | undefined;
  clientId: string;
  redirectUri: string;
  consentToken: string;
  action: string;
}

/** How the client identifies itself: CIMD clients by the host of their metadata URL. */
export function describeClientId(clientId: string): string {
  if (clientId.startsWith('https://')) {
    try {
      return `metadata published at ${new URL(clientId).host}`;
    } catch {
      return 'unknown';
    }
  }
  return 'registered dynamically (name not verified)';
}

/** Where the sign-in result goes, in the form a user can judge. */
export function describeRedirect(redirectUri: string): string {
  try {
    const url = new URL(redirectUri);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url.host;
    return `${url.protocol}//… (an app on this device)`;
  } catch {
    return redirectUri;
  }
}

export function renderConsentPage(p: ConsentPageInput): string {
  const name = p.clientName?.trim() || 'An unnamed MCP client';
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Allow access to Thingiverse?</title>
<style>
  :root { color-scheme: light dark; --fg: #1a1a1a; --muted: #5c5c5c; --bg: #fafafa; --card: #fff; --line: #ddd; --accent: #0b5cad; --warn: #8a4b00; }
  @media (prefers-color-scheme: dark) { :root { --fg: #eee; --muted: #aaa; --bg: #151515; --card: #1f1f1f; --line: #333; --accent: #6aa8ff; --warn: #f0b35a; } }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
  main { max-width: 34rem; margin: 3rem auto; padding: 0 16px; }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 24px; }
  h1 { font-size: 1.3rem; margin: 0 0 12px; }
  dl { margin: 16px 0; display: grid; grid-template-columns: max-content 1fr; gap: 6px 16px; }
  dt { color: var(--muted); }
  dd { margin: 0; overflow-wrap: anywhere; }
  .host { font-weight: 600; }
  .warn { color: var(--warn); font-size: .95rem; }
  .actions { display: flex; gap: 12px; margin-top: 20px; flex-wrap: wrap; }
  button { font: inherit; padding: 10px 18px; border-radius: 8px; border: 1px solid var(--line); background: transparent; color: var(--fg); cursor: pointer; }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
</style>
</head>
<body>
<main>
<div class="card">
  <h1>${escapeHtml(name)} wants access to your Thingiverse account</h1>
  <p>If you continue and sign in to Thingiverse, this client can act as you: read your account, post comments, upload, publish and delete things.</p>
  <dl>
    <dt>Client</dt><dd>${escapeHtml(name)}</dd>
    <dt>Identity</dt><dd>${escapeHtml(describeClientId(p.clientId))}</dd>
    <dt>Sends you back to</dt><dd class="host">${escapeHtml(describeRedirect(p.redirectUri))}</dd>
  </dl>
  <p class="warn">Only allow this if you just started the sign-in yourself, in an app you trust, and you recognise where it sends you back to.</p>
  <form method="post" action="${escapeHtml(p.action)}">
    <input type="hidden" name="consent" value="${escapeHtml(p.consentToken)}">
    <div class="actions">
      <button class="primary" type="submit" name="decision" value="allow">Allow and sign in</button>
      <button type="submit" name="decision" value="deny">Deny</button>
    </div>
  </form>
</div>
</main>
</body>
</html>`;
}

export const CONSENT_PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'";

function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] ?? c,
  );
}
