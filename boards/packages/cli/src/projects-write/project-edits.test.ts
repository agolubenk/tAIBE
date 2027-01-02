import { Option, Result } from "effect";
import { describe, expect, it } from "vite-plus/test";
import {
  buildProjectUpdates,
  describeEdits,
  parseProjectEdits,
} from "./project-edits.js";

const none = {
  name: Option.none<string>(),
  key: Option.none<string>(),
  description: Option.none<string>(),
  icon: Option.none<string>(),
  public: false,
  private: false,
};

describe("parseProjectEdits", () => {
  it("needs at least one change", () => {
    const result = parseProjectEdits(none);
    expect(Result.isFailure(result) && result.failure.message).toBe(
      "Nothing to change.",
    );
  });

  it("refuses --public with --private", () => {
    expect(
      Result.isFailure(
        parseProjectEdits({ ...none, public: true, private: true }),
      ),
    ).toBe(true);
  });

  it("validates the key and the icon", () => {
    expect(
      Result.isFailure(parseProjectEdits({ ...none, key: Option.some("a b") })),
    ).toBe(true);
    expect(
      Result.isFailure(
        parseProjectEdits({ ...none, icon: Option.some("nope") }),
      ),
    ).toBe(true);
    expect(
      Result.getOrThrow(
        parseProjectEdits({
          ...none,
          key: Option.some("web"),
          icon: Option.some("folder-kanban"),
        }),
      ),
    ).toEqual({ key: "WEB", icon: "FolderKanban" });
  });

  it("refuses an empty name", () => {
    expect(
      Result.isFailure(parseProjectEdits({ ...none, name: Option.some("  ") })),
    ).toBe(true);
  });

  it("keeps an empty description, which clears it", () => {
    expect(
      Result.getOrThrow(
        parseProjectEdits({ ...none, description: Option.some("") }),
      ),
    ).toEqual({ description: "" });
  });
});

describe("buildProjectUpdates", () => {
  it("sends only the edited fields", () => {
    expect(buildProjectUpdates({ name: "Web", key: "WEB" })).toEqual([
      { name: "Web", slug: "WEB" },
    ]);
    expect(buildProjectUpdates({ isPublic: true })).toEqual([
      { isPublic: true },
    ]);
  });

  it("publishes in a second request, and closes in the same one", () => {
    expect(buildProjectUpdates({ name: "Web", isPublic: true })).toEqual([
      { name: "Web" },
      { isPublic: true },
    ]);
    expect(buildProjectUpdates({ name: "Web", isPublic: false })).toEqual([
      { name: "Web", isPublic: false },
    ]);
  });
});

describe("describeEdits", () => {
  it("lists the changed fields", () => {
    expect(describeEdits({ name: "Web", key: "WEB", isPublic: false })).toBe(
      "name, key, now private",
    );
  });
});
