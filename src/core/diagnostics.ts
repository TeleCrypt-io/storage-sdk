const DIAGNOSTIC_SECRET_FIELD = /(?:access[_-]?token|refresh[_-]?token|id[_-]?token|client[_-]?id|client[_-]?secret|user[_-]?id|device[_-]?id|authorization(?:[_-]?code)?|device[_-]?code|user[_-]?code|code[_-]?verifier|token|credential|private[_-]?key|encryption|signing|password|secret|api[_-]?key|recovery[_-]?key|cookie|session)/iu;
const UNSTRUCTURED_SECRET_FIELD = "(?:access[_-]?token|refresh[_-]?token|id[_-]?token|token|authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|credential|api[_-]?key|client[_-]?secret|code|state|code[_-]?verifier|device[_-]?code|(?:oidc[_-]?)?client[_-]?id|(?:matrix[_-]?)?(?:user|device)[_-]?id|mxid|email|username|recovery[_-]?(?:key|secret)|(?:secret[_-]?storage|private|encryption|signing)[_-]?key|encryption|signing|key)";
const DIAGNOSTIC_EMAIL = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/giu;
const DIAGNOSTIC_MXID = /@[A-Z0-9._=+\-/]+:[A-Z0-9.-]+/giu;
const DIAGNOSTIC_ULID = /\b[0-9A-HJKMNP-TV-Z]{26}\b/giu;

/** Existing fallback for plain or malformed provider diagnostics. */
function sanitizeUnstructuredDiagnosticText(value: string): string {
  const quotedValue = `"(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,};\\]]+`;
  return value
    .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/giu, "$1<redacted>@")
    .replace(/([?&](?:access_token|refresh_token|token|code|state|secret|password)=)[^&#\s]*/giu, "$1<redacted>")
    .replace(/\b(token[-_])[-A-Za-z0-9._~+/]+/giu, "$1<redacted>")
    .replace(/(Bearer\s+)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s"',}]+)/giu, "$1<redacted>")
    .replace(
      new RegExp(`(["'])(${UNSTRUCTURED_SECRET_FIELD})\\1(\\s*[:=]\\s*)(${quotedValue})`, "giu"),
      (_whole, quote: string, key: string, separator: string) => `${quote}${key}${quote}${separator}"<redacted>"`,
    )
    .replace(
      new RegExp(`\\b(${UNSTRUCTURED_SECRET_FIELD})\\b(\\s*[:=]\\s*)(${quotedValue})`, "giu"),
      (_whole, key: string, separator: string) => `${key}${separator}"<redacted>"`,
    )
    .replace(DIAGNOSTIC_EMAIL, "<redacted>")
    .replace(DIAGNOSTIC_MXID, "<redacted>")
    .replace(DIAGNOSTIC_ULID, "<redacted>")
    .replace(/[\r\n\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu, " ")
    .trim();
}

/** Redact recognized secret fields and identifiers in provider diagnostics.
 * Structured JSON uses decoded property names at every depth; the text fallback
 * is limited to patterns recognized in unstructured input. */
export function sanitizeDiagnosticText(value: string): string {
  try {
    return JSON.stringify(JSON.parse(value), (key, item: unknown) => {
      if (/^(?:code|state)$/iu.test(key) || DIAGNOSTIC_SECRET_FIELD.test(key)) return "<redacted>";
      return typeof item === "string" ? sanitizeUnstructuredDiagnosticText(item) : item;
    });
  } catch {
    return sanitizeUnstructuredDiagnosticText(value);
  }
}

function primitiveDetail(value: unknown): string | undefined {
  if (typeof value === "string") return sanitizeDiagnosticText(value);
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  if (typeof value === "symbol") return sanitizeDiagnosticText(String(value));
  return undefined;
}

function formatDiagnosticValue(value: unknown, seen: Set<object>): string {
  const primitive = primitiveDetail(value);
  if (primitive !== undefined) return primitive;
  if (value === null) return "null";
  if (value === undefined) return "undefined";
  if (typeof value !== "object") return sanitizeDiagnosticText(String(value));
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return "<response bytes omitted>";
  if (seen.has(value)) return "[circular diagnostic reference]";
  seen.add(value);

  try {
    if (value instanceof Error) {
      const name = value.name || "Error";
      const message = value.message;
      const details = [
        message === "" ? "[error without a message]" : sanitizeDiagnosticText(message),
      ];
      if (name !== "Error") details.push(`name=${sanitizeDiagnosticText(name)}`);
      if (value.stack && value.stack !== `${name}: ${message}`) {
        details.push(`stack=${sanitizeDiagnosticText(value.stack)}`);
      }
      if (value.cause !== undefined) {
        details.push(`cause: ${formatDiagnosticValue(value.cause, seen)}`);
      }
      if (value instanceof AggregateError) {
        details.push(`errors: [${[...value.errors].map((error) => formatDiagnosticValue(error, seen)).join(", ")}]`);
      }
      for (const [key, child] of Object.entries(value)) {
        if (["name", "message", "stack", "cause", "errors"].includes(key)) continue;
        const safeKey = sanitizeDiagnosticText(key);
        details.push(
          `${safeKey}=${DIAGNOSTIC_SECRET_FIELD.test(key) ? "<redacted>" : formatDiagnosticValue(child, seen)}`,
        );
      }
      return details.join("; ");
    }

    if (Array.isArray(value)) {
      return `[${value.map((item) => formatDiagnosticValue(item, seen)).join(", ")}]`;
    }

    const properties = Object.entries(value).map(([key, child]) => {
      const safeKey = sanitizeDiagnosticText(key);
      return `${safeKey}=${DIAGNOSTIC_SECRET_FIELD.test(key) ? "<redacted>" : formatDiagnosticValue(child, seen)}`;
    });
    return properties.length === 0 ? "[object Object]" : `{ ${properties.join(", ")} }`;
  } finally {
    seen.delete(value);
  }
}

/** Format an error, its cause, and AggregateError members without truncation. */
export function formatDiagnosticError(error: unknown): string {
  return formatDiagnosticValue(error, new Set<object>());
}

/** Preserve a cause as a secret-safe Error for lower-level Web boundaries. */
export function sanitizeDiagnosticError(error: unknown): Error {
  return new Error(formatDiagnosticError(error));
}
