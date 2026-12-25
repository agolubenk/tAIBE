// IDEA-63: secret templates ported from akitaonrails/ai-memory
// (MIT, Copyright (c) 2026 Fabio Akita), crates/ai-memory-core/src/sanitize.rs,
// commit 1c50622 (2026-10-31). The full MIT notice is in
// LICENSE.ai-memory next to this file.
//
// Ported shapes: Google auth / OAuth refresh, Meta, GHL, Slack app, base64
// JSON, Telegram documented, and env suffixes (KEY_ID, PASSPHRASE,
// SIGNING_KEY, PEPPER, SALT). Existing detectors in index.ts cover PEM,
// bearer, sk-, GitHub, AWS, Slack xox*, JWTs, URL credentials, private keys
// (credentialAssignment matches `*_PRIVATE_KEY=` by name) and the uppercase
// `*_API_KEY` / `*_TOKEN` / `*_SECRET` / `*_PASSWORD` env rules. Deliberately
// out of scope from upstream: kebab auth-header names, credential paths
// (.ssh/.aws/.kube) and its generic `*_KEY` / `*_CREDENTIAL(S)` env rule —
// a generic `*_KEY=` assignment stays readable.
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

// Gemini authorization ("auth") keys issued by AI Studio since 2026-05-28:
// `AQ.Ab` + base64url tail.
export const googleAuthKey = collect(/AQ\.Ab[A-Za-z0-9_-]{30,}/g, "api_key");

// Google OAuth refresh tokens.
export const googleOAuthRefresh = collect(
  /(?<![A-Za-z0-9_])1\/\/[0-9A-Za-z_-]{20,}/g,
  "api_key",
);

// Meta / Facebook Graph API access tokens: `EAA` + 40+ base62 characters
// (issued tokens are 50-250 chars). The length bar and the right boundary
// keep identifiers that merely start with EAA (EAAccessoryManager,
// EAAuthenticationProviderManagerFactory) readable.
export const metaToken = collect(
  /(?<![A-Za-z0-9_])EAA[A-Za-z0-9]{40,}(?![A-Za-z0-9_])/g,
  "api_key",
);

// GoHighLevel private integration tokens: `pit-` + UUID.
export const ghlToken = collect(
  /\bpit-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g,
  "api_key",
);

// Slack app-level tokens: `xapp-<version>-<app-id>-<team-id>-<secret>`.
// The issued shape keeps `xapp-feature-1234567890` readable.
export const slackAppToken = collect(
  /(?<![A-Za-z0-9-])xapp-[0-9]+-[A-Z0-9]{9,}-[0-9]{9,}-[A-Za-z0-9]{16,}(?![A-Za-z0-9-])/g,
  "api_key",
);

// Dotless base64 JSON tokens: Cloudflare tunnel tokens and other opaque
// `{"…` blobs (the JWT rule needs three dot-separated segments).
export const base64JsonToken = collect(
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_+/-]{40,}={0,2}/g,
  "jwt",
);

// Telegram's documented bot-token shape without the `AA` anchor (the existing
// telegramToken detector covers `AA…` and the long-tail form). Only a digit
// may not precede it, so the token inside `https://api.telegram.org/bot<id>:<token>/…`
// is masked too.
export const telegramDocumented = collect(
  /(?<![0-9])[0-9]{6,10}:(?:AA[A-Za-z0-9_-]{30,}|[A-Za-z0-9_-]{34,35})(?![A-Za-z0-9_-])/g,
  "api_key",
);

// Environment suffixes one step outside `*_KEY`/`*_TOKEN`/`*_SECRET`:
// `*_KEY_ID`, `*_SIGNING_KEY`, `*_PEPPER`, `*_SALT`; `*_PASSPHRASE` has its
// own pattern so the hyphenated-phrase branch stays with passphrases only.
// Matched through index.ts's collectGroup so the value filter, annotation
// context and second-pass guard stay shared with the other assignments.
const envAssignment = String.raw`(?<![A-Z0-9_])[A-Z][A-Z0-9_]*`;
const envSeparator = String.raw`["']?[ \t]*(?::=|=>|=(?!=+(?:[\s"'\x60]|$))|:)[ \t]*["'\x60]?(?!\[REDACTED|\$)([^"'\x60\s,;]+)`;
export const envSuffixSecretPattern = new RegExp(
  `${envAssignment}_(?:KEY_ID|SIGNING_KEY|PEPPER|SALT)${envSeparator}`,
  "g",
);
export const envPassphraseSecretPattern = new RegExp(
  `${envAssignment}_PASSPHRASE${envSeparator}`,
  "g",
);

export const aiMemoryDetectors: Detector[] = [
  googleAuthKey,
  googleOAuthRefresh,
  metaToken,
  ghlToken,
  slackAppToken,
  base64JsonToken,
  telegramDocumented,
];
