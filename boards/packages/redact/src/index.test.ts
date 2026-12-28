import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import { growth, MAX_GROWTH } from "../fixtures/linear-time.js";
import { looksLikePassphrase, looksLikeSecret, redact } from "./index.js";

// TB-136: one corpus for both rule sets. infra/checks/test_checks.py reads the
// same file and expects the scanner rule `scan` on every case.
type CorpusCase = {
  id: string;
  kind: string;
  before: string;
  // `before` as redact gives it, when a part of it is masked too (TB-201).
  beforeRedacted?: string;
  value: string[];
  after: string;
  redact: string;
  scan: string;
};
const corpus = JSON.parse(
  readFileSync(
    new URL("../fixtures/secrets-corpus.json", import.meta.url),
    "utf8",
  ),
) as { cases: CorpusCase[] };

// IDEA-65: the same synthetic canaries the staging run uses.
type PiiCanary = { id: string; kind: string; value: string };
const piiCanary = JSON.parse(
  readFileSync(new URL("../fixtures/pii-canary.json", import.meta.url), "utf8"),
) as { canaries: PiiCanary[] };

// Test secrets are assembled at runtime from fragments so this file carries
// no string that a secret scanner could mistake for live material.
function join(...parts: string[]): string {
  return parts.join("");
}

// TB-205, TB-209: redact of 256 000 characters against redact of a quarter of
// them in the same run, not a limit in milliseconds (fixtures/linear-time.ts).
const CHARS = 256_000;
function repeated(unit: string, end = ""): (n: number) => string {
  return (n) => unit.repeat(Math.ceil(n / unit.length)) + end;
}
function expectLinear(make: (n: number) => string): void {
  expect(growth(make, redact, CHARS)).toBeLessThan(MAX_GROWTH);
}

const secrets = {
  openai: join("sk", "-", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4"),
  anthropic: join("sk", "-ant-", "x9Y8w7V6u5T4s3R2q1P0o9N8m7"),
  ghp: join("gh", "p_", "Ab1Cd2Ef3Gh4Ij5Kl6Mn7Op8Qr9St0Uv1W"),
  gho: join("gh", "o_", "Zy9Xw8Vu7Ts6Rq5Po4Nm3Lk2Ji1Hg0Fe"),
  githubPat: join(
    "github",
    "_pat_",
    "11ABCDEFGH22",
    "_",
    "Za9Yb8Xc7Wd6Ve5Uf4Tg3Sh2Ri1Qj0Pk9Ol8Nm7Mn6Lk5J",
  ),
  slackBot: join("xox", "b-", "123456789012", "-", "abcdefABCDEF"),
  aws: join("AK", "IA", "IOSFODNN7EXAMPLE"),
  gitlab: join("gl", "pat-", "AbCdEfGhIjKlMnOpQrSt"),
  google: join("AI", "za", "SyD4eF6gH8jK0lM2nB4vC6xZ8aS0dF2gH4j"),
  jwt: join(
    "eyJ",
    "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
    ".eyJ",
    "zdWIiOiIxMjM0NTY3ODkwIn0",
    ".",
    "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c",
  ),
  pem: join(
    "-----BEGIN ",
    "PRIVATE KEY-----",
    "\nMIIEvwIBADANBgkqhkiG9w0BAQEFAASC",
    "BKwwggjkAgEAAoIBAQC7\n",
    "-----END ",
    "PRIVATE KEY-----",
  ),
  postgresUrl: join(
    "postgres",
    "://",
    "app",
    ":",
    "s3cr3t",
    "@db.internal:5432/prod",
  ),
  redisUrl: join("redis", "://", ":", "s3cr3t", "@cache.internal:6379"),
  mongoUrl: join(
    "mongodb",
    "+srv",
    "://",
    "app",
    ":",
    "s3cr3t",
    "@cluster0.example.net/db",
  ),
  bearer: join("Authorization", ": ", "Bearer", " ", "mF_9.B5f-4.1JqM"),
  base64Blob: join(
    "bW91",
    "bnRhaW5zLWFyZS1oaWdoLWFuZC13aWxkLXNlY3JldHMtYXJl",
    "LWRlZXAtdGhlLXRva2Vucy1hcmUtd2lkZS1hbmQtbG9uZw",
  ),
};

function expectSingleHit(
  input: string,
  kind: string,
  secret: string,
): { text: string; hits: { kind: string; start: number; end: number }[] } {
  const result = redact(input);
  expect(result.hits).toHaveLength(1);
  expect(result.hits[0]?.kind).toBe(kind);
  expect(result.hits[0]?.start).toBe(input.indexOf(secret));
  expect(result.hits[0]?.end).toBe(input.indexOf(secret) + secret.length);
  expect(result.text).toBe(input.replace(secret, `[REDACTED:${kind}]`));
  expect(result.text).not.toContain(secret);
  return result;
}

describe("@kaneo/redact", () => {
  describe("api_key", () => {
    it.each([
      ["OpenAI", secrets.openai],
      ["Anthropic", secrets.anthropic],
      ["GitHub classic", secrets.ghp],
      ["GitHub OAuth", secrets.gho],
      ["GitHub fine-grained", secrets.githubPat],
      ["Slack", secrets.slackBot],
      ["AWS", secrets.aws],
      ["GitLab", secrets.gitlab],
      ["Google", secrets.google],
    ])("redacts %s keys", (_name, secret) => {
      expectSingleHit(`token = ${secret} `, "api_key", secret);
    });
  });

  it("redacts JWTs", () => {
    expectSingleHit(`jwt: ${secrets.jwt}\n`, "jwt", secrets.jwt);
  });

  it("redacts PEM blocks including newlines", () => {
    expectSingleHit(`key file:\n${secrets.pem}\nend`, "pem", secrets.pem);
  });

  describe("db_url", () => {
    it.each([
      ["postgres", secrets.postgresUrl],
      ["redis", secrets.redisUrl],
      ["mongodb+srv", secrets.mongoUrl],
    ])("redacts %s connection strings", (_name, secret) => {
      expectSingleHit(`DATABASE_URL=${secret}\n`, "db_url", secret);
    });
  });

  it("redacts bearer tokens but keeps the header name", () => {
    expectSingleHit(`header ${secrets.bearer}`, "bearer", "mF_9.B5f-4.1JqM");
  });

  describe("password_assignment", () => {
    it.each([
      ["env style", `password=${"s3cr3t-value"}`, "s3cr3t-value"],
      ["JSON style", `{"password": "${"s3cr3t-value"}"}`, "s3cr3t-value"],
      ["uppercase env", `SECRET=${"s3cr3t-value"}`, "s3cr3t-value"],
      ["yaml style", `passwd: ${"s3cr3t-value"}`, "s3cr3t-value"],
    ])("redacts %s", (_name, input, value) => {
      const result = redact(input);
      expect(result.text).toContain("[REDACTED:password_assignment]");
      expect(result.text).not.toContain(value);
      expect(result.hits[0]?.kind).toBe("password_assignment");
    });
  });

  it("redacts high-entropy base64 blobs", () => {
    expectSingleHit(
      `data: ${secrets.base64Blob}`,
      "base64_blob",
      secrets.base64Blob,
    );
  });

  it("reports hits in document order and keeps surrounding text", () => {
    const input = `a ${secrets.openai} b ${secrets.jwt} c`;
    const result = redact(input);
    expect(result.hits.map((hit) => hit.kind)).toEqual(["api_key", "jwt"]);
    expect(result.text).toBe(`a [REDACTED:api_key] b [REDACTED:jwt] c`);
  });

  it("treats a PEM body as one pem hit, not many base64 blobs", () => {
    const result = redact(secrets.pem);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.kind).toBe("pem");
  });

  it("is idempotent — redacting an already redacted text finds nothing", () => {
    const once = redact(`key ${secrets.openai} pass password=x1y2z3`);
    const twice = redact(once.text);
    expect(twice.hits).toHaveLength(0);
    expect(twice.text).toBe(once.text);
  });

  describe("false positives", () => {
    it("leaves git SHAs, UUIDs and sha256 digests untouched", () => {
      const sha = "a".charCodeAt(0);
      const gitSha = Array.from({ length: 40 }, (_, i) =>
        ((sha + i * 7) % 16).toString(16),
      ).join("");
      const sha256 = Array.from({ length: 64 }, (_, i) =>
        ((sha + i * 5) % 16).toString(16),
      ).join("");
      const uuid = "3f8a2b1c-4d5e-4f60-9a8b-7c6d5e4f3a2b";
      const input = `commit ${gitSha} digest ${sha256} id ${uuid}`;
      const result = redact(input);
      expect(result.hits).toHaveLength(0);
      expect(result.text).toBe(input);
    });

    it("leaves ordinary prose about secrets untouched", () => {
      const input = "The secret: Alice told Bob a story about passwords.";
      const result = redact(input);
      expect(result.hits).toHaveLength(0);
      expect(result.text).toBe(input);
    });
  });

  describe("shared corpus (TB-136)", () => {
    it("holds every AC-023 kind and every kind added by TB-136", () => {
      const kinds = new Set(corpus.cases.map((c) => c.kind));
      for (const kind of [
        "api_key",
        "jwt",
        "pem",
        "db_url",
        "base64",
        "nonstandard",
        "bearer",
        "tbk",
        "telegram",
        "stripe",
        "aws-session",
        "github",
        "slack",
        "assignment",
        "env",
        "url_credentials",
        "pgp",
      ]) {
        expect(kinds).toContain(kind);
      }
    });

    it.each(corpus.cases.map((c) => [c.id, c] as const))(
      "redacts %s and nothing else",
      (_id, c) => {
        const value = c.value.join("");
        const input = `${c.before}${value}${c.after}`;
        const result =
          c.beforeRedacted === undefined
            ? expectSingleHit(input, c.redact, value)
            : redact(input);
        if (c.beforeRedacted !== undefined) {
          const start = c.before.length;
          expect(result.hits.at(-1)).toEqual({
            kind: c.redact,
            start,
            end: start + value.length,
          });
          expect(result.text).toBe(
            `${c.beforeRedacted}[REDACTED:${c.redact}]${c.after}`,
          );
        }
        expect(redact(result.text).hits).toHaveLength(0);
      },
    );
  });

  describe("credential names in code stay readable (TB-136)", () => {
    it.each([
      ["a property", "apiKey: options.apiKey,"],
      ["a schema", "api_key: z.string(),"],
      ["a dotted name", "access_token = settings.accessToken"],
      ["an env reference", "GITHUB_TOKEN=$GITHUB_TOKEN"],
      ["a braced reference", `API_KEY="${"$"}{API_KEY}"`],
      ["a header reference", "x-api-key: $T_BOARDS_API_KEY"],
      ["a password reference", "password: $DB_PASSWORD"],
      ["joined words", "DEPLOY_TOKEN: replace_with_deploy_token"],
      ["a translated label", '"api_key": "APIキーを入力してください"'],
      ["a type annotation", "function f(apiKey: ApiKeyUsageRow, now: Date)"],
      ["a type in a literal", "{ access_token: AccessTokenPayload; }"],
    ])("leaves %s untouched", (_name, input) => {
      const result = redact(input);
      expect(result.hits).toHaveLength(0);
      expect(result.text).toBe(input);
    });

    it("looksLikeSecret keeps a key and drops code-shaped values", () => {
      expect(looksLikeSecret(join("Zq8fK2mP", "9xL4vB7nR1tY"))).toBe(true);
      for (const value of [
        "short",
        "options.apiKey",
        "z.string()",
        "apiKeyValue",
        "your_secure_password",
        "パスワードを入力",
        "%s\\nX-GitHub",
      ]) {
        expect(looksLikeSecret(value)).toBe(false);
      }
    });

    // TB-193: a type name is code only with `,`, `;` or `)` right after it.
    it("looksLikeSecret drops a type name only in a type context", () => {
      for (const next of [",", ";", ")"]) {
        expect(looksLikeSecret("ApiKeyUsageRow", next)).toBe(false);
        expect(looksLikeSecret("SecretStr", next)).toBe(false);
      }
      for (const next of ["", " ", "\n", '"', "|"]) {
        expect(looksLikeSecret("ApiKeyUsageRow", next)).toBe(true);
      }
    });
  });

  // TB-193: capitalized words with no digit, shorter than 32 characters, were
  // read as a type name everywhere after #283, so a passphrase stayed open.
  describe("a passphrase of capitalized words (TB-193)", () => {
    const phrase = join("Correct", "Horse", "Battery", "Staple");
    const short = join("Open", "Sesame", "Now");

    it.each([
      ["an env line at the end of the text", `CLIENT_SECRET=${phrase}`, phrase],
      ["an env line before the next one", `GITHUB_TOKEN=${short}\nX=1`, short],
      ["a YAML key", `api_key: ${phrase}\nregion: eu`, phrase],
      ["a JSON value", `{"access_token": "${phrase}", "n": 1}`, phrase],
      ["a header", `x-api-key: ${phrase}`, phrase],
      ["a markdown table cell", `| \`GITHUB_TOKEN=${short}\` | prod |`, short],
    ])("masks %s", (_name, input, value) => {
      const result = redact(input);
      expect(result.hits).toHaveLength(1);
      expect(result.text).not.toContain(value);
    });

    it.each([
      [
        "a type before a comma",
        "function f(apiKey: ApiKeyUsageRow, now: Date)",
      ],
      ["a type before a semicolon", "{ access_token: AccessTokenPayload; }"],
      ["a type before a parenthesis", "function f(apiKey: ApiKeyUsageRow)"],
    ])("leaves %s untouched", (_name, input) => {
      expect(redact(input).hits).toHaveLength(0);
    });
  });

  // TB-213: `,`, `;` or `)` after the words is a type context only in an
  // annotation (a bare `:`), as in the CI scanner (TB-200). After `=`, `:=`,
  // `=>` or a quote the words before `;` or `,` were left open.
  describe("capitalized words before `;` or `,` outside an annotation (TB-213)", () => {
    const phrase = join("Correct", "Horse", "Battery", "Staple");

    it.each([
      ["a shell line", `CLIENT_SECRET=${phrase}; ./run`],
      ["an env pair before the next one", `CLIENT_SECRET=${phrase}, next`],
      ["a TOKEN name", `GITHUB_TOKEN=${phrase};`],
      ["a key with spaces around `=`", `api_key = ${phrase};`],
      ["a Go assignment", `CLIENT_SECRET := ${phrase};`],
      ["a Ruby hash", `{ CLIENT_SECRET => ${phrase}, n => 1 }`],
      ["a quoted key", `{"access_token": ${phrase}, "n": 1}`],
      ["a quoted value", `{ api_key: "${phrase}", n: 1 }`],
    ])("masks %s", (_name, input) => {
      const result = redact(input);
      expect(result.hits).toHaveLength(1);
      expect(result.text).not.toContain(phrase);
      expect(redact(result.text).hits).toHaveLength(0);
    });

    it.each([
      ["a SECRET name", "{ JWT_SECRET: SecretString, ttl: 60 }"],
      ["an API_KEY name", "type T = { API_KEY: ApiKeyRow; };"],
      ["spaces around the colon", "{ CLIENT_SECRET : SecretValue; }"],
      ["a tab after the colon", "{ access_token:\tAccessTokenPayload; }"],
    ])("leaves an annotation with %s untouched", (_name, input) => {
      expect(redact(input).hits).toHaveLength(0);
    });

    it("keeps a password annotation masked, as before (no filter)", () => {
      expect(redact("password: PasswordCredential;").text).toBe(
        "password: [REDACTED:password_assignment]",
      );
    });

    it("judges a value after more than 64 spaces as after `=`", () => {
      const input = `GITHUB_TOKEN:${" ".repeat(70)}${phrase};`;
      expect(redact(input).text).not.toContain(phrase);
    });
  });

  // SE-205 (Control N1 on #539): a final `)` glued to the value dropped it
  // before it was judged. One `)` is cut off; in an annotation it is the
  // type context after the value (TB-193).
  describe("a value before a closing `)` (SE-205)", () => {
    const phrase = join("Correct", "Horse", "Battery", "Staple");
    const words = join("correct", "horse", "battery", "staple");
    const key = join("Qz8Lm4", "Rt7Wx2", "Ny5Kp9Bv");

    it.each([
      ["capitalized words at the end", `CLIENT_SECRET=${phrase})`, phrase],
      ["a named argument", `f(CLIENT_SECRET=${phrase})`, phrase],
      ["a Ruby arrow", `h(CLIENT_SECRET=>${phrase})`, phrase],
      ["a Go assignment", `f(CLIENT_SECRET := ${phrase})`, phrase],
      ["lowercase words", `run(JWT_SECRET=${words})`, words],
      ["a key of a TOKEN name", `$(GITHUB_TOKEN=${key})`, key],
      ["a lowercase key name", `f(api_key=${key})`, key],
      ["an inner name after `(` in a value", `A_TOKEN=x(B_TOKEN=${key})`, key],
      ["a key after a bare colon", `f(api_key: ${key})`, key],
      ["an inner value of an annotation", `k: x_api_key==${key})`, key],
      [
        "capitalized words before `))`",
        `f(g(CLIENT_SECRET=${phrase}))`,
        phrase,
      ],
      ["a key of a TOKEN name before `))`", `f(g(GITHUB_TOKEN=${key}))`, key],
      ["a lowercase key name before `))`", `f(g(api_key=${key}))`, key],
    ])("masks %s and keeps the `)`", (_name, input, secret) => {
      const result = redact(input);
      expect(result.hits).toHaveLength(1);
      expect(result.text).not.toContain(secret);
      expect(result.text).toContain("])");
      expect(redact(result.text).hits).toHaveLength(0);
    });

    it.each([
      ["an annotation", "function f(apiKey: ApiKeyUsageRow)"],
      ["an annotation of a SECRET name", "f(CLIENT_SECRET: SecretValue)"],
      ["an annotation in nested calls", "f(g(apiKey: ApiKeyUsageRow))"],
      [
        "an annotation of a SECRET name in nested calls",
        "f(g(CLIENT_SECRET: SecretValue))",
      ],
      ["a call", "f(GITHUB_TOKEN=getToken())"],
      ["a camelCase variable", "f(GITHUB_TOKEN=githubToken)"],
      ["a dotted name", "f(CLIENT_SECRET=process.env.X)"],
      ["a camelCase secret", "f(JWT_SECRET=jwtSecret)"],
      ["undefined", "f(JWT_SECRET=undefined)"],
      ["a short value", "f(api_key=abc)"],
    ])("leaves %s untouched", (_name, input) => {
      expect(redact(input).hits).toHaveLength(0);
    });

    // SE-207 (Control N1 on #546): the whole trailing run of `)` is cut.
    it.each([
      ["two", "f(g(CLIENT_SECRET=CorrectHorseBatteryStaple))"],
      ["three", "f(g(h(CLIENT_SECRET=CorrectHorseBatteryStaple)))"],
    ])("keeps the %s closing `)` of nested calls", (count, input) => {
      const result = redact(input);
      expect(result.hits).toHaveLength(1);
      expect(result.text).toContain(
        `[REDACTED:password_assignment]${")".repeat(count === "two" ? 2 : 3)}`,
      );
      expect(redact(result.text).hits).toHaveLength(0);
    });
  });

  // TB-195: lowercase words joined together, shorter than 32 characters, were
  // read as a camelCase name after a SECRET or PASSWORD name too.
  describe("a passphrase of lowercase words (TB-195)", () => {
    const phrase = join("correct", "horse", "battery", "staple");

    it.each([
      ["an env line at the end of the text", `CLIENT_SECRET=${phrase}`],
      ["an env line before the next one", `JWT_SECRET=${phrase}\nX=1`],
      ["a YAML key", `CLIENT_SECRET: ${phrase}\nregion: eu`],
      ["a JSON value", `{"CLIENT_SECRET": "${phrase}", "n": 1}`],
      ["a PASSWORD name", `REDIS_PASSWORD=${phrase}`],
      ["a lowercase password key", `password: ${phrase}`],
    ])("masks %s", (_name, input) => {
      const result = redact(input);
      expect(result.hits).toHaveLength(1);
      expect(result.text).not.toContain(phrase);
    });

    it.each([
      ["a camelCase variable", "{ JWT_SECRET: jwtSecret, ttl: 60 }"],
      ["the literal undefined", "JWT_SECRET: undefined"],
      ["joined words", "CLIENT_SECRET=your_client_secret"],
      ["a TOKEN name", `GITHUB_TOKEN=${phrase}`],
      ["a lowercase secret key in prose", `secret: ${phrase}`],
    ])("leaves %s untouched", (_name, input) => {
      expect(redact(input).hits).toHaveLength(0);
    });

    it("looksLikePassphrase keeps lowercase words and drops code", () => {
      expect(looksLikePassphrase(phrase)).toBe(true);
      expect(looksLikeSecret(phrase)).toBe(false);
      for (const value of ["jwtSecret", "undefined", "short", "a.b.c.d.e"]) {
        expect(looksLikePassphrase(value)).toBe(false);
      }
    });
  });

  // TB-217: a hump of a camelCase name is a word (value-shape.ts). A random
  // key that starts with a lowercase run read as a name and stayed open.
  describe("a key shaped like a camelCase name (TB-217)", () => {
    const keys = [
      [
        "a capital with no lowercase after it",
        join("aOeXGXnVAO", "Cbb1hL97O5"),
      ],
      ["humps of one lowercase letter", join("qwErTyUiOp", "AsDfGhJkLz")],
      ["a digit inside a hump", join("kmVxq7tRtp", "qLwz9nBsyh")],
    ];
    const names = [
      "API_TOKEN=",
      "CLIENT_SECRET=",
      "api_key: ",
      '{"access_token": "',
      "export GITHUB_TOKEN=",
    ];

    it.each(
      keys.flatMap(([shape, key]) =>
        names.map((before) => [shape, before, key] as const),
      ),
    )("masks a key with %s after %j", (_shape, before, key) => {
      expect(redact(`${before}${key}`).text).toBe(
        `${before}[REDACTED:password_assignment]`,
      );
    });

    it.each([
      "JWT_SECRET: jwtSecret",
      "API_TOKEN=accessTokenValue",
      "api_key: options.apiKey",
      "GITHUB_TOKEN=githubToken",
      "GITHUB_TOKEN=>githubToken",
      "CLIENT_SECRET=jwtSecretFromConfig",
      "API_KEY=apiKey2Value",
    ])("leaves the code name in %j untouched", (input) => {
      expect(redact(input).hits).toHaveLength(0);
    });

    // Measured: the base (4839e42b6) left 1 447 of these 2 000 keys open.
    it("masks 2 000 random keys of 20 characters with a lowercase start", () => {
      const alphabet =
        "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      let state = 217;
      const next = () => (state = (state * 48_271) % 2_147_483_647);
      let open = 0;
      for (let made = 0; made < 2_000;) {
        let key = "";
        for (let i = 0; i < 20; i += 1) key += alphabet[next() % 62];
        if (!/^[a-z]/.test(key)) continue;
        made += 1;
        if (redact(`API_TOKEN=${key}`).text.includes(key)) open += 1;
      }
      expect(open).toBe(0);
    });
  });

  // TB-198 (Claude lens #368, item 1): a value the filter rejected was
  // consumed whole, so a name inside it was never read and its value leaked.
  describe("a name inside a rejected value (TB-198)", () => {
    const value = join("Qz8Lm4", "Rt7Wx2", "Ny5Kp9Bv3");
    const phrase = join("correct", "horse", "battery", "staple");

    it.each([
      ["a quoted code value", `B_SECRET" = "x(=C_SECRET=${value}`, value],
      [
        "a template value",
        `CLIENT_SECRET = "{{vault}}/APP_SECRET=${value}"`,
        value,
      ],
      ["a passphrase", `B_SECRET=x(=C_SECRET=${phrase}`, phrase],
      ["a TOKEN name", `A_TOKEN=x(=B_TOKEN=${value}`, value],
      ["a credential name", `api_key=x(api_key=${value}`, value],
      ["a non-ASCII character", `A_SECRET=é=B_SECRET=${value}`, value],
    ])("masks the inner value after %s", (_name, input, secret) => {
      expectSingleHit(input, "password_assignment", secret);
    });

    it("masks the inner value of a header", () => {
      expectSingleHit(`x-api-key: x(x-api-key:${value}`, "api_key", value);
    });

    // Claude lens and Control on #375: the inner match ends after the outer
    // value, and the next search skipped C_TOKEN. The base masked these.
    it.each([
      `A_TOKEN=x(B_TOKEN = C_TOKEN = ${value}`,
      `A_TOKEN=x(B_TOKEN = GITHUB_TOKEN = ${value}`,
      `A_TOKEN=x(B_TOKEN"=C_TOKEN" = "${value}"`,
      `A_TOKEN=x(B_TOKEN" = "GH2_TOKEN" = "${value}"`,
      `A_TOKEN=x(B_TOKEN = "C_TOKEN" = "${value}"`,
      `api_key=x(api_key = api_key = ${value}`,
      `x-api-key: x(x-api-key: x-api-key: ${value}`,
      `A_SECRET=x(B_SECRET = C_SECRET = ${value}`,
      `A_SECRET=y(B_SECRET : C_SECRET : ${value}`,
      `A_SECRET=éB_SECRET = C_SECRET = ${value}`,
      // Claude lens on #375 2a50b88f4: nested rewinds paired a name with
      // another value than the plain search (B1), and the overlap rule
      // dropped a hit that ended after the previous one (B2).
      `A_TOKEN=x(B_TOKEN = y(C_TOKEN = D1_TOKEN = X1_TOKEN = ${value}`,
      `api_key=x(api_key : y(api_key : k1_api_key : x1_api_key : ${value}`,
      `A_SECRET=x(B_SECRET:C_PASSWORD:q;${value}`,
    ])(
      "masks the value after an inner match past the outer value: %s",
      (input) => {
        const result = redact(input);
        expect(result.text).not.toContain(value);
        expect(result.hits.length).toBeGreaterThan(0);
      },
    );

    // The restart rests on one property of both filters: a value with `=` or
    // `:` and no DROPS_VALUE character is accepted from 8 characters on, so
    // the value is masked whole with the name inside it.
    it("accepts every value with = or : from 8 characters on", () => {
      const alphabet = "aAzZqQ09_-.$/+@!~=:";
      let seed = 1;
      const random = () => {
        seed = (seed * 48_271) % 2_147_483_647;
        return seed;
      };
      for (let i = 0; i < 5000; i++) {
        let candidate = "";
        const length = 8 + (random() % 40);
        while (candidate.length < length) {
          candidate += alphabet.charAt(random() % alphabet.length);
        }
        if (!/[=:]/.test(candidate)) continue;
        for (const next of ["", ",", ";", ")"]) {
          expect(looksLikeSecret(candidate, next)).toBe(true);
          expect(looksLikePassphrase(candidate, next)).toBe(true);
        }
      }
      const outer = `A_TOKEN=aaaa/B_TOKEN=${value}`;
      expect(redact(outer).text).toBe("A_TOKEN=[REDACTED:password_assignment]");
    });

    it.each([
      ["code in the inner value", "A_SECRET=x=B_SECRET=abc(def"],
      ["a call", "JWT_SECRET: getSecret(config)"],
      ["a short inner value", "A_SECRET=x(=B_SECRET=abc"],
    ])("leaves %s untouched", (_name, input) => {
      expect(redact(input).hits).toHaveLength(0);
    });

    // Control #375: an inner name may end where the outer value ends, with
    // its separator after a space or a quote. The search goes on at the
    // start of that name, whether the outer value was rejected or masked.
    const hidden = "[REDACTED:password_assignment]";

    it.each([
      [
        "a rejected dotted value",
        `A_TOKEN=x.B_TOKEN = ${value}`,
        `A_TOKEN=x.B_TOKEN = ${hidden}`,
      ],
      [
        "a rejected value before a quote",
        `A_TOKEN="abcdefB_TOKEN" = "${value}"`,
        `A_TOKEN="abcdefB_TOKEN" = "${hidden}"`,
      ],
      [
        "a masked value ending in a colon",
        `A_SECRET=fooB_SECRET: ${value}`,
        `A_SECRET=${hidden} ${hidden}`,
      ],
      [
        "a masked dotted value ending in a colon",
        `A_TOKEN=myApp.B_TOKEN: ${value}`,
        `A_TOKEN=${hidden} ${hidden}`,
      ],
      [
        "a masked value without a final separator",
        `A_TOKEN=a=B_TOKEN = ${value}`,
        `A_TOKEN=${hidden} = ${hidden}`,
      ],
      [
        "a password value",
        `password=foopassword = ${value}`,
        `password=${hidden} = ${hidden}`,
      ],
    ])("masks the next value after %s", (_name, input, expected) => {
      expect(redact(input).text).toBe(expected);
    });

    // The search goes on after the last rejecting character or at the name
    // that ends the value, never at or before the previous match start:
    // 256 000 characters take under 10 ms.
    it.each([
      "A_SECRET=(",
      "A_SECRET=x(",
      "api_key=(",
      "A_TOKEN=(",
      "x-api-key:(",
      "A_SECRET=é",
      "A_TOKEN=x.B_TOKEN ",
      "A_SECRET=fooB_SECRET: ",
      "password=xpassword ",
      "A_TOKEN=a=B_TOKEN ",
      "A_TOKEN=x(B_TOKEN = ",
      "A_SECRET=x(B_SECRET : ",
    ])("redacts 256 000 characters of %j in linear time", (unit) => {
      expectLinear(repeated(unit));
    });
  });

  // TB-199: `:=` and `=>` gave `=` or `>` as the value, a comparison was
  // masked, and the mask could land on the name.
  describe("separators and the position of the value (TB-199)", () => {
    const value = join("Qz8Lm4", "Rt7Wx2", "Ny5Kp9Bv3");
    const hidden = "[REDACTED:password_assignment]";

    it.each([
      ["password := <v>", `password := ${hidden}`],
      ['api_key := "<v>"', `api_key := "${hidden}"`],
      ['GITHUB_TOKEN := "<v>"', `GITHUB_TOKEN := "${hidden}"`],
      ['CLIENT_SECRET := "<v>"', `CLIENT_SECRET := "${hidden}"`],
      ["'password' => '<v>'", `'password' => '${hidden}'`],
      [':api_key => "<v>"', `:api_key => "${hidden}"`],
      ['"DB_PASSWORD" => "<v>",', `"DB_PASSWORD" => "${hidden}",`],
      // TB-201 part C: a bare value after a spaced separator.
      ["B_TOKEN := <v>", `B_TOKEN := ${hidden}`],
      ["B_TOKEN => <v>", `B_TOKEN => ${hidden}`],
    ])("masks the value in %s", (input, expected) => {
      expect(redact(input.replace("<v>", value)).text).toBe(expected);
    });

    it.each([
      "if (password === true) run()",
      "x.password == y",
      "const m = data.must_change_password === true",
      `A_TOKEN === "${value}"`,
    ])("leaves the comparison %j untouched", (input) => {
      expect(redact(input).hits).toHaveLength(0);
    });

    // Release #392 B1: `==` glued to the value is an assignment of a value
    // that starts with `=`; the base masked it.
    it.each([
      `PASSWORD==${value}`,
      `DB_PASSWORD==${value}`,
      `A_TOKEN==${value}`,
      `api_key===${value}`,
      `password==${value}`,
    ])("masks the value after a glued == in %s", (input) => {
      expect(redact(input).text).not.toContain(value);
    });

    it.each([
      `password == ${value}`,
      `password=="${value}"`,
      `A_TOKEN== '${value}'`,
    ])("leaves the comparison %j with a space or a quote readable", (input) => {
      expect(redact(input).text).toContain(value);
    });

    it.each([
      ["password: pass", `password: ${hidden}`],
      ["password=sword", `password=${hidden}`],
      ["{ password: password }", `{ password: ${hidden} }`],
    ])("masks the value, not the name, in %j", (input, expected) => {
      expect(redact(input).text).toBe(expected);
    });

    // A rejected value that ends in `name=><v>` goes on at the name; a hit
    // that starts inside the previous one widens it.
    it.each([
      `A_TOKEN=x(B_TOKEN=>${value}`,
      `A_TOKEN=x(y=>C_TOKEN=${value}`,
      `api_key=x(api_key=>${value}`,
      ` A_SECRET => password:x;passwd=>${value}`,
      `A_SECRET => password:x;passwd=${value}`,
    ])("masks the value in %s", (input) => {
      expect(redact(input).text).not.toContain(value);
    });

    // Coord 15.11: the base took the `=` of a glued `:=` or `=>` into the
    // value and masked any value long enough. A value right after them keeps
    // that mask (coord B1 #401: a Ruby hash, a PHP array).
    const phrase = join("correct", "horse", "battery", "staple");
    const camel = join("Correct", "Horse", "Battery", "Staple");
    it.each([
      [`GH2_TOKEN:=${phrase};`, phrase],
      [`api_key:=${camel};`, camel],
      [`x-api-key:=${phrase}`, phrase],
      [`A_SECRET:=${camel};`, camel],
      [`T_ACCESS_TOKEN=>${phrase}`, phrase],
      [`api_key=>${phrase}`, phrase],
      [` k1_api_key=>${phrase}"`, phrase],
      [`A_SECRET=>${camel};`, camel],
    ])("masks a word value after a glued operator: %s", (input, secret) => {
      expect(redact(input).text).not.toContain(secret);
    });

    // TB-201 (Claude lens #392, 1; coord B1 #401): after a glued `=>` the
    // re-check masked code. A name of code is not judged again: a camelCase
    // identifier or a dotted name. Code stays readable as it is with ` => `
    // and `=`.
    it.each([
      ":api_key=>options.api_key,",
      "GITHUB_TOKEN=>githubToken,",
      "CLIENT_SECRET=>clientSecret,",
      "'auth_token'=>user.auth_token,",
      "api_key=>this.apiKey",
    ])("leaves code after a glued `=>` readable: %s", (input) => {
      const result = redact(input);
      expect(result.hits).toEqual([]);
      expect(redact(input.replace("=>", "=")).hits).toEqual([]);
    });

    // Role 4 #401 N1: a value that only starts with a separator and a mask
    // is still a value; the mask does not reach its end.
    it.each([
      `password:=[REDACTED:password_assignment]${value}`,
      `password=>[REDACTED:password_assignment]${value}`,
    ])("masks a value glued after a mask: %s", (input) => {
      expect(redact(input).text).not.toContain(value);
    });

    // TB-202 superset test against 221e381b4: a name with a glued `:=`
    // after `=>` was accepted as the value, and the search stopped before
    // the real value. Now it goes on at that name.
    it.each([
      [`X1_TOKEN=>A_TOKEN=>A_TOKEN:="${value}"`, value],
      [`x-api-key"=api_key=>k1_api_key:="${camel}"`, camel],
      [`X1_TOKEN=>A_TOKEN=>${value}`, value],
    ])("masks the value after a chain of glued names: %s", (input, secret) => {
      expect(redact(input).text).not.toContain(secret);
    });

    it.each([
      "password===",
      "A_TOKEN:=",
      "password=>",
      "A_TOKEN==(",
      "A_TOKEN=x(B_TOKEN=>",
      "A_TOKEN=(=>",
      "password==",
    ])("redacts 256 000 characters of %j in linear time", (unit) => {
      expectLinear(repeated(unit));
    });

    // The lookahead after `=` reads the run of `=` once per name.
    it.each(["A_TOKEN", "password", "api_key"])(
      "redacts %s with 256 000 = after it in linear time",
      (name) => {
        expectLinear((n) => `${name}${"=".repeat(n)} x`);
      },
    );

    // TB-201 (Claude lens #392, 3): a second pass took the rest of a
    // separator before a mask as a value (`password :[R] [R]`,
    // `password=[R]`).
    it.each([
      "password := <v>",
      "password:=<v>",
      "password=><v>",
      "C_PASSWORD => <v>",
      'C_PASSWORD => "<v>"',
      "q;passwd => <v>",
      "A_TOKEN:=<v>;x",
      "api_key => '<v>'",
    ])("changes nothing on a second pass over %j", (input) => {
      const once = redact(input.replace("<v>", value)).text;
      expect(once).not.toContain(value);
      expect(redact(once).text).toBe(once);
    });
  });

  // Claude lens #283 B2, B3 and note 1: a value glued to `,` or `;`, the
  // Authorization header as a JSON key, an empty x-api-key header.
  describe("values next to code punctuation and JSON headers (#283)", () => {
    const value = join("Zq8fK2mP", "9xL4vB7nR1tY");
    const boardKey = "PlVrNsKtWqZmXbHc".repeat(4);

    it.each([
      [
        "an env line with a command after it",
        `export OPENAI_API_KEY=${value}; python app.py`,
        value,
      ],
      ["an object literal", `{api_key: ${value}, region: eu}`, value],
      ["a connection string", `Server=x;ApiKey=${value};Db=y`, value],
      [
        "a board key before a command",
        `export T_BOARDS_API_KEY=${boardKey}; curl`,
        boardKey,
      ],
    ])(
      "redacts the value in %s and keeps the punctuation",
      (_name, input, secret) => {
        const result = redact(input);
        expect(result.text).toBe(
          input.replace(secret, "[REDACTED:password_assignment]"),
        );
        expect(result.text).not.toContain(secret);
      },
    );

    it.each([
      ["double quotes", `{"Authorization": "Bearer ${value}Qz8Lm4Rt7Wx2"}`],
      ["single quotes", `{'Authorization': 'Bearer ${value}Qz8Lm4Rt7Wx2'}`],
    ])("redacts a bearer token under a JSON key in %s", (_name, input) => {
      const token = `${value}Qz8Lm4Rt7Wx2`;
      expectSingleHit(input, "bearer", token);
    });

    // TB-201 (Claude lens #378): a token glued to a second header with its
    // `Bearer` takes that header into its value, and the token after it
    // stayed open. With a space or a quote before `Bearer` the second search
    // found it already.
    it.each([
      ["glued", "Authorization: Bearer abcAuthorization:Bearer <v>"],
      [
        "glued, a newline",
        "Authorization: Bearer abcAuthorization:Bearer\n<v>",
      ],
      ["after a comma", "Authorization: Bearer x,Authorization:Bearer <v>"],
      ["any case", "authorization: bearer abcAUTHORIZATION:BEARER <v>"],
      ["the header alone", "Authorization: Bearer Authorization:Bearer <v>"],
      [
        "nested",
        "Authorization: Bearer aAuthorization:BearerbAuthorization:Bearer <v>",
      ],
      ["a space", "Authorization: Bearer abcAuthorization: Bearer <v>"],
      ["a quote", 'Authorization: Bearer abcAuthorization:"Bearer <v>'],
    ])("masks the token after a header inside a token: %s", (_name, input) => {
      const text = input.replace("<v>", value);
      const result = redact(text);
      expect(result.text).not.toContain(value);
      expect(result.text.endsWith("[REDACTED:bearer]")).toBe(true);
    });

    it.each([
      "Authorization: Bearer ",
      "aAuthorization:Bearer",
      "Authorization:Bearer x,",
      "authorization: bearer authorization",
    ])("redacts 256 000 characters of %j in linear time", (unit) => {
      // TB-253: growth, not 250 ms of wall time (fixtures/linear-time.ts).
      expectLinear((n) => `Authorization: Bearer ${repeated(unit)(n)} x`);
    });

    it("leaves the next header alone after an empty x-api-key", () => {
      const input = "x-api-key:\nContent-Type: application/json";
      const result = redact(input);
      expect(result.hits).toHaveLength(0);
      expect(result.text).toBe(input);
    });
  });

  describe("base64 runs that are not key material (TB-136)", () => {
    const ids = [
      join("Ab3dE5fG7h", "J9kL1mN3pQ5r"),
      join("St7uV9wX1y", "Z3aB5cD7eF9g"),
      join("Hj2kL4mN6p", "Q8rS0tU2vW4x"),
    ];

    it("still redacts the same ids joined without path words", () => {
      const run = ids.join("/");
      expectSingleHit(`id ${run} end`, "base64_blob", run);
    });

    it.each([
      [
        "a PascalCase name",
        "import { Route as LayoutAuthenticatedWorkspaceSlugTaskTicketIdChar123TitleChar125RouteImport }",
      ],
      ["a data: URI", `src="data:image/png;base64,${secrets.base64Blob}"`],
      ["an SRI hash", `integrity="sha384-${secrets.base64Blob}"`],
      [
        "a URL path",
        `/dashboard/workspace/${ids[0]}/project/${ids[1]}/task/${ids[2]}`,
      ],
    ])("leaves %s untouched", (_name, input) => {
      expect(redact(input).hits).toHaveLength(0);
    });
  });

  // AC-023 known miss, pinned by this test: an unprefixed key under a name
  // with no credential word (openaiKey; api_key, *_TOKEN and x-api-key are
  // caught since TB-136) and plain alnum, so the base64-blob detector skips
  // it, is NOT redacted. Widening coverage here is a spec decision.
  it("known miss: unprefixed key in YAML is not redacted", () => {
    const unprefixed = "openaiKey: z9y8x7w6v5u4t3s2r1q0p9o8n7m6l5k4";
    const result = redact(unprefixed);
    expect(result.hits).toHaveLength(0);
    expect(result.text).toBe(unprefixed);
  });

  it("handles empty input", () => {
    expect(redact("")).toEqual({ text: "", hits: [] });
  });

  // TB-136 security lens: an env name after a lowercase prefix is still a
  // credential name (the base rule caught app_CLIENT_SECRET=).
  it.each(["foo_API_KEY", "my_TOKEN", "app_CLIENT_SECRET", "db_PASSWORD"])(
    "redacts the value of %s= after a lowercase prefix",
    (name) => {
      const value = join("Qz8Lm4", "Rt7Wx2Ny5Kp9Bv3");
      expect(redact(`${name}=${value}`).text).toBe(
        `${name}=[REDACTED:password_assignment]`,
      );
    },
  );

  describe("pem without one lazy regex (TB-136)", () => {
    const begin = join("-----BEGIN ", "PRIVATE KEY-----");

    it("redacts two blocks as two hits and the text between them stays", () => {
      const result = redact(`${secrets.pem}\nnext\n${secrets.pem}`);
      expect(result.text).toBe("[REDACTED:pem]\nnext\n[REDACTED:pem]");
    });

    it("masks a BEGIN line with no END line up to the first blank line (TB-203 N4)", () => {
      const cut = `${begin}\nMIIEvwIBADANBgkq\nAbCd12`;
      expect(redact(`key:\n${cut}`).text).toBe("key:\n[REDACTED:pem]");
      expect(redact(`${cut}\n \nnext`).text).toBe("[REDACTED:pem]\n \nnext");
    });

    it("masks an END line with no BEGIN line from the last blank line (TB-203 N4)", () => {
      const end = join("-----END ", "PRIVATE KEY-----");
      const cut = `Kq3x9AbCd12\nefGh34==\n${end}`;
      expect(redact(cut).text).toBe("[REDACTED:pem]");
      expect(redact(`intro\n\n${cut}\nnext`).text).toBe(
        "intro\n\n[REDACTED:pem]\nnext",
      );
      // After a whole block, the cut one starts where the block ended.
      expect(redact(`${secrets.pem}\n${cut}`).text).toBe(
        "[REDACTED:pem][REDACTED:pem]",
      );
    });

    // Tools lens #400 B1: the search went on after the END, past a BEGIN
    // that shares its dashes, and the body of that block stayed open. The
    // END without a BEGIN regressed against the base; the whole block before
    // the glue was open in the base too.
    it.each([5, 6, 9])(
      "masks the body of a BEGIN glued to the END before it by %i dashes",
      (dashes) => {
        const body = join("SECRET", "BODY1234");
        // The END before ends in five dashes; the BEGIN starts with five.
        const tail = `${"-".repeat(dashes - 5)}${join("BEGIN B ", "KEY-----")}\n${body}\n\nmore\n${join("-----END ", "B KEY-----")}`;
        const orphan = `${join("-----END ", "A KEY-----")}${tail}`;
        for (const text of [orphan, `${secrets.pem}${tail}`]) {
          expect(redact(text).text).not.toContain(body);
        }
      },
    );

    // Role 4 #400 B1: a BEGIN glued inside a BEGIN line and an END glued to
    // the second one. That END starts inside the second BEGIN line, so it is
    // not its END. The base masked the body after a block before it; alone,
    // the base left it open too.
    it.each([
      ["alone", ""],
      [
        "after a block",
        `${join("-----BEGIN ", "A KEY-----")}\nAAAA\n${join("-----END ", "A KEY")}`,
      ],
    ])(
      "masks the body after two glued BEGINs and an END glued to the second, %s",
      (_, before) => {
        const body = join("SECRET", "BODY1234");
        const text = `${before}${join("-----BEGIN ", "B KEY-----")}${join("BEGIN ", "B KEY-----")}${join("END ", "B KEY-----")}${body}x\n\n${join("-----END ", "B KEY-----")}`;
        expect(redact(text).text).not.toContain(body);
      },
    );

    // Boards #400 N1: the search pairs the BEGIN at 56 with an END in the
    // dashes of the BEGIN line at 77; the detector before TB-203 masked the
    // block from 77, so its blocks are masked too.
    it("keeps every block of the detector before TB-203 masked", () => {
      const body = join("S3CR", "3T");
      const text = `BEGIN B KEY---------------BEGIN A KEY----------END B KEY-----BEGIN B KEY----------BEGIN B KEY-----END A KEY-----${body}-----BEGIN A KEY----------END B KEY-----`;
      expect(text.indexOf(body)).toBe(112);
      expect(redact(text).text).not.toContain(body);
    });

    it("joins a broken BEGIN with the block after it, as the lazy regex did", () => {
      const result = redact(`${begin} cut\n${secrets.pem}`);
      expect(result.text).toBe("[REDACTED:pem]");
    });
  });

  // TB-136 security lens: a rule that may restart at every character and
  // scan to the end of the text is quadratic. MCP call arguments go through
  // redact before they are cut (api/src/mcp/call-detail.ts), so such a rule
  // holds the API event loop. On 256 000 characters each run takes up to
  // 26 ms linear and 1.3–60 s quadratic. A quarter of the text takes a
  // quarter of the time if the work is linear, a sixteenth if quadratic.
  it.each([
    "_",
    "A_",
    "a_",
    "a_A",
    "API_KEY",
    "TOKEN_",
    "a.",
    "a-",
    "a+",
    "eyJa.",
    "sk-",
    "Ab3+",
    "postgres://a:",
    "-----BEGIN KEY-----",
    "-----BEGIN KEY-----\n\n",
    "-----END KEY-----",
    "\n\n-----END KEY-----",
    "-----BEGIN KEY-----END KEY-----",
    "CLIENT_SECRET=)))",
  ])("redacts 256 000 characters of %j in linear time", (unit) => {
    expectLinear(repeated(unit));
  });

  // Claude lens #283 B1: a run of a key prefix that fails only at its last
  // character (one the key class does not take, but the end check does).
  // A start after every `-` or `_` of the run scanned to the end again.
  // Frontend lens #283: every provider prefix with every kind of end, also
  // for the group that may start after `_` or `-`.
  const prefixUnits = [
    join("xox", "b-"),
    join("gh", "p_"),
    join("gh", "o_a"),
    "sk-",
    join("sk", "-ant-"),
    join("github", "_pat_"),
    join("gl", "pat-"),
    join("AI", "za"),
    join("AK", "IA"),
    "tbk_",
    join("sk", "_live_"),
    "_",
    "-",
    "a",
  ];
  it.each(
    prefixUnits.flatMap((unit) =>
      ["", "_", "-", "!"].map((stop) => [unit, stop] as const),
    ),
  )(
    "redacts 256 000 characters of %j and a final %j in linear time",
    (unit, stop) => {
      expectLinear(repeated(unit, stop));
    },
  );

  it("redacts one 256 000-character key body with a failing end in linear time", () => {
    expectLinear((n) => `${join("gh", "p_")}${"a".repeat(n)}_`);
  });

  // Frontend lens #283: a key with an alphanumeric body or a fixed length may
  // follow `_` or `-` (masked on board-agents before B1).
  it.each([
    ["after a dash", "id-", secrets.ghp],
    ["after an env-name underscore", "TOKEN_", secrets.ghp],
    ["after an underscore", "x_", secrets.aws],
    ["sk-ant- after a dash", "foo-", secrets.anthropic],
    ["sk- after an underscore", "x_", secrets.openai],
    ["glpat- after a dash", "id-", secrets.gitlab],
  ])("redacts a provider key %s", (_name, before, secret) => {
    expectSingleHit(`${before}${secret} `, "api_key", secret);
  });

  // Claude lens #283 N1: markdown emphasis around a key. The body of sk-ant-
  // takes `_`, so the hit ends after the closing `_`, as on board-agents.
  it("redacts an sk-ant- key in markdown emphasis", () => {
    const input = `_${secrets.anthropic}_`;
    const result = redact(input);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]?.kind).toBe("api_key");
    expect(result.text).toBe("_[REDACTED:api_key]");
  });
});

describe("IDEA-65: canary PII is masked before an external model", () => {
  it.each(piiCanary.canaries)(
    "masks the $id canary and names its kind",
    (canary) => {
      const result = redact(`контакт ${canary.value} конец`);
      expect(result.text).toBe(`контакт [REDACTED:${canary.kind}] конец`);
      expect(result.hits.map((hit) => hit.kind)).toEqual([canary.kind]);
    },
  );

  it("keeps look-alikes that are not personal data", () => {
    for (const text of [
      "узел 203.0.113.77, порт 5432, эпоха 1786082280658",
      "2026-10-28 16:05:00 req 1234567890",
      "4111 1111 1111 1112",
      "canary@example",
    ]) {
      expect(redact(text).text, text).toBe(text);
    }
  });
});
