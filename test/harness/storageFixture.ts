import { TeleCryptIOStorage } from "../../src/TeleCryptIOStorage.js";
import * as core from "../../src/core/operations.js";
import { registerTestUser } from "./users.js";

/** Shared real-server fixture ownership: every created resource has one cleanup list. */
export function storageFixture() {
  const clients: TeleCryptIOStorage[] = [];
  const rooms: Array<{ storage: TeleCryptIOStorage; id: string }> = [];
  const files: Array<{ storage: TeleCryptIOStorage; room: string; id: string }> = [];
  async function openStorage(user: Awaited<ReturnType<typeof registerTestUser>>) {
    const storage = await TeleCryptIOStorage.create({ ...user, baseUrl: "http://localhost:8008", serverName: "localhost:8008", persistentCryptoStore: false });
    clients.push(storage);
    return storage;
  }
  async function storageUser(prefix: string) {
    const user = await registerTestUser(prefix);
    const storage = await openStorage(user);
    const { recoveryKey } = await storage.keySafe.setup();
    await storage.keySafe.confirmSaved();
    return { user, storage, recoveryKey };
  }
  async function vault(storage: TeleCryptIOStorage, name: string, readers: Array<Awaited<ReturnType<typeof storageUser>>>) {
    const result = await core.createVault(storage, name);
    rooms.push({ storage, id: result.id });
    for (const member of readers) {
      await core.shareVault(storage, result.id, member.user.userId, "viewer");
      await core.joinVault(member.storage, result.id);
    }
    return result;
  }
  async function upload(storage: TeleCryptIOStorage, room: string, name: string, text: string) {
    const file = await core.uploadFile(storage, room, name, new TextEncoder().encode(text), "text/plain");
    files.push({ storage, room, id: file.id });
    return file;
  }
  async function cleanup() {
    const failures: string[] = [];
    for (const file of files.reverse()) {
      try { await core.deleteFile(file.storage, file.room, file.id); }
      catch (error) { failures.push(`file: ${String(error)}`); }
    }
    for (const room of rooms.reverse()) {
      try { await core.deleteVault(room.storage, room.id); }
      catch (error) { failures.push(`room: ${String(error)}`); }
    }
    for (const client of clients) client.getClient().stopClient();
    return failures;
  }
  return { clients, rooms, files, openStorage, storageUser, vault, upload, cleanup };
}
