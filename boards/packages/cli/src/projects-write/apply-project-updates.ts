import { Effect } from "effect";
import {
  type ProjectUpdateBody,
  updateProject,
} from "../api/project-writes.js";
import { describeError } from "../errors/describe.js";
import { InvalidArgument } from "../errors/errors.js";

export const applyProjectUpdates = Effect.fnUntraced(function* (
  id: string,
  [first, ...rest]: readonly [ProjectUpdateBody, ...ProjectUpdateBody[]],
) {
  let updated = yield* updateProject(id, first);
  for (const body of rest) {
    updated = yield* updateProject(id, body).pipe(
      Effect.mapError(
        (error) =>
          new InvalidArgument({
            message: `The other fields are saved, but the visibility is not changed: ${describeError(error).message}`,
            hint: "Retry only the visibility with kaneo project edit --public.",
          }),
      ),
    );
  }
  return updated;
});
