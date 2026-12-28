import { z } from "zod";
import { rememberSessionMeta } from "../../kaneo/session-meta.js";
import { type RegisterTool, run } from "../register-tool.js";
import { sessionField } from "./request.js";

// TB-295: one call per session with the values of its launch line (TB-131).
// The stdio server is shared, so the values live per session label and go to
// the API in headers on every later call.
const hash12 = z
  .string()
  .trim()
  .regex(/^(?:[0-9a-f]{12}|-)$/, "A 12-character sha256 prefix, or «-»")
  .optional();
const lineage = z
  .string()
  .trim()
  .regex(/^(?:r(?:\.[a-z0-9]{1,20})*|-)$/, "A lineage like r.abcd.efgh, or «-»")
  .optional();

export function registerForestSessionTools(registerTool: RegisterTool) {
  registerTool(
    "forest_register_session",
    {
      description:
        "Register the session on the board: call it once at the start with the values of your launch line (genome, prompt, wake, parent). Later calls of this session carry them into the agent journal; prompts themselves are never sent.",
      inputSchema: z.object({
        session: sessionField,
        genome: hash12.describe("genome= from the launch line"),
        prompt: hash12.describe("prompt= from the launch line"),
        wake: z.enum(["human", "peer", "timer"]).optional(),
        parent: lineage.describe("parent= from the launch line"),
      }),
    },
    ({ session, genome, prompt, wake, parent }) =>
      run(async () => {
        const value = (v: string | undefined) =>
          v === "-" ? undefined : v || undefined;
        rememberSessionMeta(session, {
          genome: value(genome),
          prompt: value(prompt),
          wake,
          parent: value(parent),
        });
        return {
          session,
          genome: value(genome) ?? null,
          prompt: value(prompt) ?? null,
          wake: wake ?? null,
          parent: value(parent) ?? null,
        };
      }),
  );
}
