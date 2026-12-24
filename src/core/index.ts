/** Platform-agnostic surface for TeleCrypt Storage Web and other JS clients. */
export * from "./types.js";
export * from "./operations.js";
export * from "./errors.js";
export * from "./oidc.js";
export * from "./constants.js";
export { cancelResponseBody, readResponseBody, ResponseBodyReadError } from "./http.js";
export type { ResponseBody, ResponseBodyOptions } from "./http.js";
export {
  isStorageTreeRoom,
  isStorageVaultRoom,
  isValidName,
  isValidPath,
  validateName,
  validatePath,
} from "./validation.js";

export type { UploadReceipt, UploadReceiptWriter, VaultFileEntry } from "../TeleCryptIOStorage.js";

export * from "./keyBackup.js";
export { formatDiagnosticError, sanitizeDiagnosticError, sanitizeDiagnosticText } from "./diagnostics.js";
export * from "./logout.js";

export { isKeySafeReady } from "../key-safe.js";
