import { describe, expect, it } from "vitest";
import { formatDiagnosticError, sanitizeDiagnosticText } from "../src/core/diagnostics";

describe("shared credential diagnostics", () => {
  it.each(["credential", "api_key", "encryption_key", "signing_key", "secret_storage_key", "recovery_secret"])(
    "redacts %s in plain errors as well as structured provider responses", (field) => {
      const material = "example-private-material";
      expect(sanitizeDiagnosticText(`${field}="${material}"`)).not.toContain(material);
      expect(sanitizeDiagnosticText(JSON.stringify({ [field]: material }))).not.toContain(material);
      expect(formatDiagnosticError(new Error(`${field}=${material}`))).not.toContain(material);
    },
  );
  it("keeps ordinary diagnostic words and source filenames readable", () => {
    const message = "secret-room decryption failed at signing-key.ts:12";
    expect(sanitizeDiagnosticText(message)).toBe(message);
  });
});
