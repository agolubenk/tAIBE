import { z } from "../../openapi";
import { bugBalanceSettingsSchema } from "../bug-balance/bug-balance-settings";

// TB-171 (R-073, F-23-3): over a limit, the Pulse shows a signal and bugs go
// first in the plan; new features are not blocked.
export const bugBalanceSchema = z
  .object({
    settings: bugBalanceSettingsSchema,
    openBugs: z
      .number()
      .openapi({ description: "Open bugs in the projects you may open." }),
    newBugs: z
      .number()
      .openapi({ description: "Bugs created in the last 7 days." }),
    closedBugs: z
      .number()
      .openapi({ description: "Bugs closed in the last 7 days." }),
    weeklyGrowth: z.number().openapi({
      description:
        "newBugs minus closedBugs; negative when more bugs were closed than created.",
    }),
    over: z.object({
      openBugs: z.boolean(),
      weeklyGrowth: z.boolean(),
    }),
  })
  .openapi("ForestBugBalance");

export const bugBalanceBody = bugBalanceSettingsSchema.openapi(
  "ForestBugBalanceSettings",
);
