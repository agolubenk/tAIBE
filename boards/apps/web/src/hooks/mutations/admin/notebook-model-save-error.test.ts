import { describe, expect, it } from "vite-plus/test";
import { HttpError } from "@/lib/http-error";
import { ChainChangedError } from "./chain-changed-error";
import { notebookModelSaveError } from "./notebook-model-save-error";

describe("notebookModelSaveError", () => {
  it("names a key the server cannot store", () => {
    expect(
      notebookModelSaveError(new HttpError(409, "x"), { key: "sk-test" }),
    ).toBe("settings:adminNotebookModel.toast.noEncryptionKey");
  });

  it("names a new key of a chain point the server cannot store", () => {
    const point = { baseUrl: "https://gw.example/v1", model: "m" };
    expect(
      notebookModelSaveError(new HttpError(409, "x"), {
        chain: [point, { ...point, key: "sk-test" }],
      }),
    ).toBe("settings:adminNotebookModel.toast.noEncryptionKey");
    expect(
      notebookModelSaveError(new HttpError(409, "x"), { chain: [point] }),
    ).toBe("settings:adminNotebookModel.toast.keyForOldAddress");
  });

  it("names a chain changed in another window", () => {
    expect(notebookModelSaveError(new ChainChangedError(), {})).toBe(
      "settings:adminNotebookModel.toast.chainChanged",
    );
  });

  it("names a key sealed to the previous address", () => {
    expect(
      notebookModelSaveError(new HttpError(409, "x"), {
        baseUrl: "https://gw.example/v1",
      }),
    ).toBe("settings:adminNotebookModel.toast.keyForOldAddress");
  });

  it("falls back to the general message", () => {
    expect(notebookModelSaveError(new HttpError(400, "x"), {})).toBe(
      "settings:adminNotebookModel.toast.saveError",
    );
    expect(notebookModelSaveError(new Error("offline"), {})).toBe(
      "settings:adminNotebookModel.toast.saveError",
    );
  });
});
