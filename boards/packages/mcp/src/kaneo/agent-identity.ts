import { AsyncLocalStorage } from "node:async_hooks";

// R-010: who a tool call works as. One stdio server may serve several sessions
// (a hub shares it), so the identity travels with each call, not the process.
export type AgentIdentity = { harness: string; session?: string };

const current = new AsyncLocalStorage<AgentIdentity>();
const sessionLabel = new AsyncLocalStorage<string | undefined>();

export function withAgentIdentity<T>(identity: AgentIdentity, fn: () => T): T {
  return current.run(identity, fn);
}

export function currentAgentIdentity(): AgentIdentity | undefined {
  return current.getStore();
}

// TB-295: the session label of the call in flight, also when agent sessions
// are off; the journal headers follow it.
export function withSession<T>(session: string | undefined, fn: () => T): T {
  return sessionLabel.run(session, fn);
}

export function currentSessionLabel(): string | undefined {
  return sessionLabel.getStore();
}

// Same slug the API accepts: lowercase, digits, . _ -, up to 40.
export function harnessSlug(raw: string | undefined): string | undefined {
  const slug = (raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .slice(0, 40)
    .replace(/[-.]+$/, "");
  return slug || undefined;
}

export function identityKey({ harness, session }: AgentIdentity) {
  return `${harness}\n${(session ?? "").trim().toLowerCase()}`;
}

// A header value is a ByteString, so a label with a code point above 0xff
// travels percent-encoded and the API decodes it.
export function encodeSessionLabel(label: string): string {
  return [...label].every((char) => (char.codePointAt(0) ?? 0) <= 0xff)
    ? label
    : encodeURIComponent(label);
}
