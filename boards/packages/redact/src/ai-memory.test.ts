import { describe, expect, it } from "vite-plus/test";
import { redact } from "./index.js";

// IDEA-63: corpus of fake secrets in the shapes ported from ai-memory
// (sanitize.rs). Values are assembled at runtime from fragments so the file
// itself carries no key-shaped string.
const join = (...parts: string[]) => parts.join("");

const cases: Array<{
  id: string;
  before: string;
  value: string;
  kind: string;
  expected?: string;
}> = [
  {
    id: "google-auth",
    before: "key ",
    value: join("AQ", ".Ab", "8RN6J8YzQ1pX2mN3kL4vB5cD6eF7gH8iJ9kL0mN"),
    kind: "api_key",
  },
  {
    id: "google-oauth-refresh",
    before: "token ",
    value: join("1", "//", "09abcDEFghijKLMNOPQRS1234567890xyz"),
    kind: "api_key",
  },
  {
    id: "meta-token",
    before: "token ",
    value: join("EA", "A", "bCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(2)),
    kind: "api_key",
  },
  {
    id: "meta-token-short",
    before: "token ",
    value: join("EA", "A", "bCdEfGhIjKlMnOpQrStUvWxYz123456789012345678"),
    kind: "api_key",
  },
  {
    id: "ghl-private-token",
    before: "token ",
    value: join("pit-", "12345678-1234-1234-1234-123456789abc"),
    kind: "api_key",
  },
  {
    id: "slack-app-token",
    before: "token ",
    value: join(
      "xapp-",
      "1-A0123456789-1234567890123-abcdef0123456789abcdef0123456789abcdef",
    ),
    kind: "api_key",
  },
  {
    id: "slack-app-token-short-secret",
    before: "token ",
    value: join("xapp-", "1-A0123456789-1234567890123-abcdef0123456789abcdef"),
    kind: "api_key",
  },
  {
    id: "cloudflare-base64-json",
    before: "token ",
    value: join(
      "eyJ",
      "hIjoiY2Q0Y2E5YjYyMmQ0N2M3Nzg0ZDA1M2FmMzQyMjRiYmYiLCJ0IjoiMTIzNDU2Nzg5MCJ9PA",
    ),
    kind: "jwt",
  },
  {
    id: "telegram-documented",
    before: "bot ",
    value: join("123456:", "ABC-DEF1234ghIkl-zyx57W2v1u123ew11"),
    kind: "api_key",
  },
  {
    id: "telegram-documented-url",
    before: "https://api.telegram.org/bot",
    value: join(
      "123456789:",
      "ABC-DEF1234ghIkl-zyx57W2v1u123ew11",
      "/sendMessage",
    ),
    kind: "api_key",
    expected: "https://api.telegram.org/bot[REDACTED:api_key]/sendMessage end",
  },
  {
    id: "env-key-id",
    before: "",
    value: "LITESTREAM_ACCESS_KEY_ID=ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
    expected: "LITESTREAM_ACCESS_KEY_ID=[REDACTED:password_assignment] end",
    kind: "password_assignment",
  },
  {
    id: "env-signing-key",
    before: "",
    value: "JWT_SIGNING_KEY=supersecretvalue12345",
    expected: "JWT_SIGNING_KEY=[REDACTED:password_assignment] end",
    kind: "password_assignment",
  },
  {
    id: "env-passphrase",
    before: "",
    value: "DEPLOY_PASSPHRASE=correct-horse-battery-staple",
    expected: "DEPLOY_PASSPHRASE=[REDACTED:password_assignment] end",
    kind: "password_assignment",
  },
  {
    id: "env-pepper",
    before: "",
    value: "HASH_PEPPER=abcdef123456",
    expected: "HASH_PEPPER=[REDACTED:password_assignment] end",
    kind: "password_assignment",
  },
  {
    id: "env-salt",
    before: "",
    value: "PASSWORD_SALT=abcdef123456",
    expected: "PASSWORD_SALT=[REDACTED:password_assignment] end",
    kind: "password_assignment",
  },
];

describe("ai-memory templates", () => {
  for (const c of cases) {
    it(`redacts ${c.id}`, () => {
      const text = `${c.before}${c.value} end`;
      const { text: out, hits } = redact(text);
      expect(out).toBe(c.expected ?? `${c.before}[REDACTED:${c.kind}] end`);
      expect(hits.length).toBeGreaterThanOrEqual(1);
    });
  }

  it("leaves prose and ordinary names intact", () => {
    for (const text of [
      "AQ.Ab is a short heading",
      "pit-stop-strategy-analysis",
      "the signing key is in the vault",
      "Key ID: abc",
      "EAA is an airport code",
      "EAAccessoryManager",
      "EAAuthenticationProviderManagerFactory",
      "xapp-feature-1234567890",
      "eyJhIjoi short blob",
      "const JWT_SIGNING_KEY: string = process.env.KEY;",
      "type Cfg = { PASSWORD_SALT: string; HASH_PEPPER: string };",
    ]) {
      expect(redact(text).hits).toEqual([]);
    }
  });

  it("keeps hyphenated identifiers under the env suffixes readable", () => {
    for (const text of [
      'const API_KEY_ID = "import-linear-api-key";',
      "S3_ACCESS_KEY_ID=test-access-key",
      "S3_ACCESS_KEY_ID: local-test-access",
      "JWT_SIGNING_KEY=utf-8-encoded",
      "PASSWORD_SALT=parameters.json",
    ]) {
      expect(redact(text).hits).toEqual([]);
    }
  });

  it("masks a hyphenated passphrase value", () => {
    expect(redact("DEPLOY_PASSPHRASE=correct-horse-battery-staple").text).toBe(
      "DEPLOY_PASSPHRASE=[REDACTED:password_assignment]",
    );
    expect(redact("GPG_PASSPHRASE=correct-horse-fake").text).toBe(
      "GPG_PASSPHRASE=[REDACTED:password_assignment]",
    );
    expect(redact("GPG_PASSPHRASE=foo-bar-baz").text).toBe(
      "GPG_PASSPHRASE=[REDACTED:password_assignment]",
    );
  });

  it("masks a UUID or hyphenated key material under the env suffixes", () => {
    for (const text of [
      "PASSWORD_SALT=550e8400-e29b-41d4-a716-446655440000",
      "JWT_SIGNING_KEY=abcd1234-efgh5678-ijkl9012",
      "LITESTREAM_ACCESS_KEY_ID=9fce4bb0-6e5a-4b0a-a3f1-3a2a1c5c9d10",
    ]) {
      expect(redact(text).text).toContain("[REDACTED:password_assignment]");
    }
  });

  it("still masks a private key name from the existing rules", () => {
    expect(redact("TLS_PRIVATE_KEY=supersecretvalue12345").text).toBe(
      "TLS_PRIVATE_KEY=[REDACTED:password_assignment]",
    );
  });

  it("masks only the value when it repeats the name", () => {
    expect(redact("PASSWORD_SALT=PASSWORD").text).toBe(
      "PASSWORD_SALT=[REDACTED:password_assignment]",
    );
    expect(redact("DEPLOY_PASSPHRASE = PASSPHRASE_1").text).toBe(
      "DEPLOY_PASSPHRASE = [REDACTED:password_assignment]",
    );
  });

  it("does not change on a second pass", () => {
    for (const text of [
      "A_PEPPER := 1234567890",
      "A_PEPPER => 1234567890",
      "PASSWORD_SALT: abcdef123456",
      "FOO_SALT=SALT",
    ]) {
      const once = redact(text).text;
      expect(redact(once).text).toBe(once);
    }
  });

  it("masks a colon-separated env value", () => {
    expect(redact("PASSWORD_SALT: abcdef123456").text).toBe(
      "PASSWORD_SALT: [REDACTED:password_assignment]",
    );
  });
});
