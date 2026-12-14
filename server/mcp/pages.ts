/**
 * The few server-rendered pages a coach sees while connecting Claude: the
 * approval page, and refusal / error messages.
 *
 * Plain HTML with inline styles only. No scripts, no outside assets. Every
 * value that did not come from this file is HTML-escaped.
 */

import type { Response } from "express";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function sendPage(res: Response, status: number, html: string): void {
  res.status(status);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  // No form-action rule on purpose: approving redirects to Claude's own
  // address, and some browsers apply form-action to that redirect.
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
  );
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.send(html);
}

const STYLES = `
  *{box-sizing:border-box}
  html,body{margin:0;min-height:100%}
  body{
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,Roboto,Helvetica,Arial,sans-serif;
    color:#ece9f7;line-height:1.5;
    background:#0d0a1a;
    background-image:
      radial-gradient(60rem 40rem at 15% -10%,rgba(139,92,246,.35),transparent 60%),
      radial-gradient(50rem 36rem at 100% 110%,rgba(99,102,241,.28),transparent 60%);
    background-attachment:fixed;
    display:flex;align-items:center;justify-content:center;padding:24px 16px;
  }
  main{
    width:100%;max-width:440px;padding:32px 28px;border-radius:24px;
    background:rgba(255,255,255,.07);
    border:1px solid rgba(255,255,255,.14);
    box-shadow:0 24px 80px rgba(0,0,0,.45),inset 0 1px 0 rgba(255,255,255,.12);
    -webkit-backdrop-filter:blur(22px);backdrop-filter:blur(22px);
  }
  .brand{font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#b9a8f5;margin:0 0 14px}
  h1{font-size:22px;line-height:1.25;margin:0 0 12px;font-weight:650;text-wrap:balance}
  p{margin:0 0 14px;color:#cfc9e6}
  .who{
    margin:18px 0;padding:14px 16px;border-radius:14px;
    background:rgba(139,92,246,.14);border:1px solid rgba(167,139,250,.3);
  }
  .who strong{display:block;color:#fff;font-weight:600}
  .who span{display:block;font-size:13px;color:#bdb5dc;overflow-wrap:anywhere}
  ul{margin:0 0 18px;padding-left:20px;color:#cfc9e6}
  li{margin:4px 0}
  .actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:22px}
  button,.link{
    flex:1 1 150px;appearance:none;border-radius:12px;padding:12px 16px;
    font:inherit;font-weight:600;cursor:pointer;text-align:center;text-decoration:none;
  }
  .primary{
    color:#fff;border:1px solid rgba(196,181,253,.5);
    background:linear-gradient(135deg,#8b5cf6,#6366f1);
    box-shadow:0 8px 28px rgba(124,58,237,.45);
  }
  .secondary,.link{color:#e6e1f7;background:rgba(255,255,255,.07);border:1px solid rgba(255,255,255,.18)}
  button:focus-visible,.link:focus-visible{outline:2px solid #c4b5fd;outline-offset:2px}
  .fine{font-size:12px;color:#9d95bd;margin:18px 0 0}
`;

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLES}</style>
</head>
<body>
<main>
<p class="brand">Databite Coach</p>
${body}
</main>
</body>
</html>`;
}

export function renderMessagePage(input: {
  title: string;
  heading: string;
  body: string;
  link?: { href: string; label: string };
}): string {
  const link = input.link
    ? `<div class="actions"><a class="link" href="${escapeHtml(input.link.href)}">${escapeHtml(input.link.label)}</a></div>`
    : "";
  return layout(input.title, `<h1>${escapeHtml(input.heading)}</h1>
<p>${escapeHtml(input.body)}</p>
${link}`);
}

export function renderConsentPage(input: {
  clientName: string | null;
  returnHost: string;
  userName: string;
  userEmail: string | null;
  coachName: string | null;
  isAdmin: boolean;
  ticket: string;
}): string {
  const appName = input.clientName?.trim() || "Claude";
  const roleLine = input.isAdmin
    ? "Admin. Can see and mark every coach's roster."
    : `Coach: ${input.coachName ?? input.userName}. Own roster only.`;
  return layout("Connect Claude to Databite Coach", `<h1>Let ${escapeHtml(appName)} mark your check-ins?</h1>
<p>You're signed in as:</p>
<div class="who">
<strong>${escapeHtml(input.userName)}</strong>
${input.userEmail ? `<span>${escapeHtml(input.userEmail)}</span>` : ""}
<span>${escapeHtml(roleLine)}</span>
</div>
<p>If you approve, ${escapeHtml(appName)} will be able to:</p>
<ul>
<li>See which clients are due on the roster</li>
<li>Mark a client's check-in complete</li>
<li>Undo a check-in it marked by mistake</li>
</ul>
<form method="post" action="/oauth/consent">
<input type="hidden" name="ticket" value="${escapeHtml(input.ticket)}">
<div class="actions">
<button class="primary" type="submit" name="decision" value="approve">Approve</button>
<button class="secondary" type="submit" name="decision" value="cancel">Cancel</button>
</div>
</form>
<p class="fine">You'll be sent back to ${escapeHtml(input.returnHost)}. Only approve if you started this from Claude yourself.</p>`);
}
