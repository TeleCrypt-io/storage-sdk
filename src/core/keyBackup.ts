import type { TeleCryptIOStorage } from "../TeleCryptIOStorage.js";
import { MutationPartialError, StorageError } from "./errors.js";

export interface BackupTarget { treeId: string; fileId?: string; metadataEventId?: string }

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
  const settle = async (targets: readonly BackupTarget[]) => {
    await options.persist(targets);
    for (const target of targets) {
      const request = target.metadataEventId || options.signal ? {
        signal: options.signal,
        ...(target.metadataEventId ? { metadataEventId: target.metadataEventId } : {}),
      } : undefined;
      const result = request ? await storage.waitForKeyBackup(target.treeId, target.fileId, request)
        : await storage.waitForKeyBackup(target.treeId, target.fileId);
      if (result !== "backed_up" && result !== "deleted") throw new StorageError("key backup target has not settled");
      await options.persist([target], true);
    }
  };
  let result: T;
  try { result = await operation(); }
  catch (error) {
    if (!(error instanceof MutationPartialError) || !error.backupTargets.length) throw error;
    try { await settle(error.backupTargets); }
    catch (cause) {
      throw new MutationPartialError(error.operation, error.completedIds,
        "The encrypted change was accepted but its key backup is still pending. Keep this session and retry backup; do not repeat the change or upload.",
        { cause: new AggregateError([error, cause]), treeId: error.treeId, backupTargets: error.backupTargets });
    }
    throw error;
  }
  const target = result.backupTarget ?? (options.fileTreeId
    ? { treeId: options.fileTreeId, fileId: result.id } : { treeId: result.id });
  try { await settle([target]); }
  catch (cause) {
    throw new MutationPartialError(`${label} key backup`, [result.id],
      `the mutation committed (${result.id}), but its decryption keys are not backed up yet. Keep this session and retry backup; do not repeat the change or upload.`,
      { cause, treeId: target.treeId, backupTargets: [target] });
  }
  return result;
}
