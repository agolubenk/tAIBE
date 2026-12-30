import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mockSelect = vi.fn();
const mockInsert = vi.fn();

vi.mock("../../database", () => ({
  default: {
    select: (...args: unknown[]) => mockSelect(...args),
    insert: (...args: unknown[]) => mockInsert(...args),
  },
}));

import setCustomFieldValue from "./set-custom-field-value";

const TASK = { projectId: "proj-1" };

function field(overrides: Record<string, unknown> = {}) {
  return {
    id: "field-1",
    projectId: "proj-1",
    name: "Field",
    type: "number",
    required: false,
    options: null,
    ...overrides,
  };
}

function selectRows(rows: unknown[]) {
  const chain = {
    from: vi.fn(() => chain),
    where: vi.fn(() => chain),
    limit: vi.fn(() => Promise.resolve(rows)),
  };
  return chain;
}

function insertSaved(saved: unknown) {
  const returning = vi.fn(() => Promise.resolve([saved]));
  const onConflictDoUpdate = vi.fn(() => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoUpdate }));
  const insert = vi.fn(() => ({ values }));
  return { insert, values, onConflictDoUpdate };
}

function setupField(definition: ReturnType<typeof field>) {
  let call = 0;
  mockSelect.mockImplementation(() => {
    call += 1;
    return call % 2 === 1 ? selectRows([TASK]) : selectRows([definition]);
  });
}

describe("setCustomFieldValue", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("rejects values that are not finite numbers", async () => {
    setupField(field({ type: "number" }));

    await expect(
      setCustomFieldValue("task-1", "field-1", "Infinity"),
    ).rejects.toThrow(/finite number/);
    await expect(
      setCustomFieldValue("task-1", "field-1", "NaN"),
    ).rejects.toThrow(/finite number/);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("stores a finite number trimmed", async () => {
    setupField(field({ type: "number" }));
    const chain = insertSaved({
      taskId: "task-1",
      fieldId: "field-1",
      value: "12.5",
    });
    mockInsert.mockReturnValue(chain.insert());

    const result = await setCustomFieldValue("task-1", "field-1", " 12.5 ");

    expect(chain.values).toHaveBeenCalledWith({
      taskId: "task-1",
      fieldId: "field-1",
      value: "12.5",
    });
    expect(result).toEqual({
      taskId: "task-1",
      fieldId: "field-1",
      value: "12.5",
    });
  });

  it("rejects an impossible calendar date and a malformed one", async () => {
    setupField(field({ type: "date" }));

    await expect(
      setCustomFieldValue("task-1", "field-1", "2026-02-30"),
    ).rejects.toThrow(/ISO 8601/);
    await expect(
      setCustomFieldValue("task-1", "field-1", "30.02.2026"),
    ).rejects.toThrow(/ISO 8601/);
    expect(mockInsert).not.toHaveBeenCalled();
  });

  it("accepts a valid ISO date", async () => {
    setupField(field({ type: "date" }));
    const chain = insertSaved({ value: "2026-03-01" });
    mockInsert.mockReturnValue(chain.insert());

    await setCustomFieldValue("task-1", "field-1", "2026-03-01");

    expect(chain.values).toHaveBeenCalledWith({
      taskId: "task-1",
      fieldId: "field-1",
      value: "2026-03-01",
    });
  });

  it("keeps rejecting an empty value of a required field", async () => {
    setupField(field({ type: "date", required: true }));

    await expect(
      setCustomFieldValue("task-1", "field-1", "  "),
    ).rejects.toThrow("This custom field is required");
    expect(mockInsert).not.toHaveBeenCalled();
  });
});
