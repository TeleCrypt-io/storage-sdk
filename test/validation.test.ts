import { describe, expect, it } from "vitest";
import { isValidName, validateName } from "../src/index.js";

describe("name contract", () => {
  it("rejects path separators, traversal names and bidi overrides", () => {
    for (const name of ["folder/file.txt", "folder\\file.txt", ".", "..", "bad\u202ename", "bad\u2066name"]) expect(isValidName(name)).toBe(false);
    expect(isValidName("résumé 2026.txt")).toBe(true);
  });

  it("rejects empty and control-character names", () => {
    expect(isValidName("")).toBe(false);
    expect(isValidName("bad\u0000name")).toBe(false);
    expect(() => validateName("bad\u0000name", "name")).toThrow("invalid name");
  });
});
