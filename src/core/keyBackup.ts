import type { TeleCryptIOStorage } from "../TeleCryptIOStorage.js";
import { MutationPartialError, UploadPartialError, StorageError } from "./errors.js";

export interface BackupTarget { treeId: string; fileId?: string; metadataEventId?: string; mediaId?: string; listingEventId?: string }
export const backupTargetKey = (target: BackupTarget): string => JSON.stringify([target.treeId, target.fileId, target.metadataEventId]);

/** Shared exact-event settlement; clients own durable storage and presentation. */
export async function settleBackupTargets(
  storage: TeleCryptIOStorage,
  targets: readonly BackupTarget[],
  persist: (targets: readonly BackupTarget[], settled?: boolean) => void | Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  await persist(targets);
  for (const target of targets) {
    const request = target.metadataEventId || signal ? {
      signal, ...(target.metadataEventId ? { metadataEventId: target.metadataEventId } : {}),
    } : undefined;
    const result = request ? await storage.waitForKeyBackup(target.treeId, target.fileId, request)
      : await storage.waitForKeyBackup(target.treeId, target.fileId);
    if (result !== "backed_up" && result !== "deleted") throw new StorageError("key backup target has not settled");
    await persist([target], true);
  }
}

/** Acknowledge a committed mutation once, persist its recovery state, then back up
 * its exact metadata event. A backup failure must never repeat the mutation. */
export async function backedUpMutation<T extends { id: string; backupTarget?: BackupTarget }>(
  storage: TeleCryptIOStorage,
  operation: () => Promise<T>,
  label: string,
  options: {
    fileTreeId?: string;
    signal?: AbortSignal;
    persist: (targets: readonly BackupTarget[], settled?: boolean) => void | Promise<void>;
  },
): Promise<T> {
  const settle = (targets: readonly BackupTarget[]) => settleBackupTargets(storage, targets, options.persist, options.signal);
  let result: T;
  try { result = await operation(); }
  catch (error) {
    if (!(error instanceof MutationPartialError) || !error.backupTargets.length) throw error;
    try { await settle(error.backupTargets); }
    catch (cause) {
      if (error instanceof UploadPartialError) throw new UploadPartialError(error.outcome, error.uploadReceipt, new AggregateError([error, cause]));
      throw new MutationPartialError(error.operation, error.completedIds,
        "The encrypted change was accepted but its key backup is still pending. Keep this session and retry backup; do not repeat the change or upload.",
        { cause: new AggregateError([error, cause]), treeId: error.treeId, backupTargets: error.backupTargets });
    }
    if (error instanceof UploadPartialError) throw new UploadPartialError(error.outcome, error.uploadReceipt, error.cause, true);
    throw error;
  }
  const target = result.backupTarget ?? (options.fileTreeId
    ? { treeId: options.fileTreeId, fileId: result.id } : { treeId: result.id });
  try { await settle([target]); }
  catch (cause) {
    if ("uploadReceipt" in result) throw new UploadPartialError("pending-backup", result.uploadReceipt as import("../TeleCryptIOStorage.js").UploadReceipt, cause);
    throw new MutationPartialError(`${label} key backup`, [result.id],
      `the mutation committed (${result.id}), but its decryption keys are not backed up yet. Keep this session and retry backup; do not repeat the change or upload.`,
      { cause, treeId: target.treeId, backupTargets: [target] });
  }
  if ("uploadReceipt" in result) return { ...result, backupState: "settled" };
  return result;
}
