// IDEA-63: secret templates ported from akitaonrails/ai-memory
// (MIT, Copyright (c) 2026 Fabio Akita), crates/ai-memory-core/src/sanitize.rs,
// commit 1c50622 (2026-10-31). Only the missing shapes are ported; the
// existing detectors in index.ts already cover the shared ones (PEM, bearer,
// sk-, GitHub, AWS, Slack xox*, JWTs, URL credentials, and the generic env
// assignment rules).
import type { Detector, RedactHit } from "./index.js";

type Kind = RedactHit["kind"];

function collect(pattern: RegExp, kind: Kind): Detector {
  return (text) => {
    const hits: RedactHit[] = [];
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const start = match.index;
      hits.push({ kind, start, end: start + match[0].length });
    }
    return hits;
  };
}

function collectGroup(pattern: RegExp, kind: Kind, group: number): Detector {
  return (text) => {
    const hits: RedactHit[] = [];
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = match[group];
      if (value === undefined) continue;
      const start = match.index + match[0].indexOf(value);
      hits.push({ kind, start, end: start + value.length });
    }
    return hits;
  };
}

// Gemini authorization ("auth") keys issued by AI Studio since 2026-05-28:
// `AQ.Ab` + base64url tail.
export const googleAuthKey = collect(/AQ\.Ab[A-Za-z0-9_-]{30,}/g, "api_key");

// Google OAuth refresh tokens.
export const googleOAuthRefresh = collect(
  /(?<![A-Za-z0-9_])1\/\/[0-9A-Za-z_-]{20,}/g,
  "api_key",
);

// Meta / Facebook Graph API access tokens.
export const metaToken = collect(
  /(?<![A-Za-z0-9_])EAA[A-Za-z0-9]{20,}/g,
  "api_key",
);

// GoHighLevel private integration tokens: `pit-` + UUID.
export const ghlToken = collect(
  /\bpit-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
  "api_key",
);

// Slack app-level tokens.
export const slackAppToken = collect(
  /(?<![A-Za-z0-9-])xapp-[A-Za-z0-9-]{10,}/g,
  "api_key",
);

// Dotless base64 JSON tokens: Cloudflare tunnel tokens and other opaque
// `{"…` blobs (the JWT rule needs three dot-separated segments).
export const base64JsonToken = collect(
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_+/-]{40,}={0,2}/g,
  "jwt",
);

// Telegram's documented bot-token shape without the `AA` anchor (the existing
// telegramToken detector covers `AA…` and the long-tail form).
export const telegramDocumented = collect(
  /(?<![0-9])[0-9]{6,10}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{34,35})(?![A-Za-z0-9_-])/g,
  "api_key",
);

// Environment suffixes one step outside `*_KEY`/`*_TOKEN`/`*_SECRET`:
// `*_KEY_ID`, `*_PASSPHRASE`, `*_SIGNING_KEY`, `*_PEPPER`, `*_SALT`.
export const envSuffixSecret = collectGroup(
  /(?<![A-Z0-9_])[A-Z][A-Z0-9_]*_(?:KEY_ID|PASSPHRASE|SIGNING_KEY|PEPPER|SALT)["']?[ \t]*(?::=|=>|=(?!=+(?:[\s"'`]|$))|:)[ \t]*["'`]?(?!\[REDACTED|\$)([^"'`\s,;]+)/g,
  "password_assignment",
  1,
);

export const aiMemoryDetectors: Detector[] = [
  googleAuthKey,
  googleOAuthRefresh,
  metaToken,
  ghlToken,
  slackAppToken,
  base64JsonToken,
  telegramDocumented,
  envSuffixSecret,
];
