// TB-295: the launch line of a session (TB-131) carries what woke it and what
// it runs as. The MCP server is shared by many sessions, so the values are
// remembered per session label and go to the API in headers on every call.
export type SessionMeta = {
  genome?: string;
  prompt?: string;
  wake?: "human" | "peer" | "timer";
  parent?: string;
};

export const SESSION_META_HEADERS = {
  genome: "x-t-boards-genome",
  prompt: "x-t-boards-prompt",
  wake: "x-t-boards-wake",
  parent: "x-t-boards-parent",
} as const;

const sessions = new Map<string, SessionMeta>();

export function rememberSessionMeta(session: string, meta: SessionMeta) {
  sessions.set(session, { ...meta });
}

export function sessionMetaHeaders(
  session: string | undefined,
): Record<string, string> {
  if (!session) return {};
  const meta = sessions.get(session);
  if (!meta) return {};
  const headers: Record<string, string> = {};
  for (const [field, header] of Object.entries(SESSION_META_HEADERS)) {
    const value = meta[field as keyof SessionMeta];
    if (value) headers[header] = value;
  }
  return headers;
}
