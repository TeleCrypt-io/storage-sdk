import { afterEach, describe, expect, it, vi } from "vitest";
import { EventType, MatrixError } from "matrix-js-sdk";
import { TeleCryptIOStorage } from "../src/TeleCryptIOStorage.js";

const vaultId = "!vault:example.test";
const owner = "@owner:example.test";
const fileId = "$file";
const editId = "$rename";
const sessionId = "room/session+id";
const backup = {
  first_message_index: 0,
  forwarded_count: 0,
  is_verified: true,
  session_data: { ciphertext: "ciphertext", ephemeral: "ephemeral", mac: "mac" },
};

function makeEvent(id: string, sid = sessionId, redacted = false, decryptionFailure = false) {
  return {
    getId: () => id,
    getRoomId: () => vaultId,
    getSender: () => owner,
    getWireType: () => EventType.RoomMessageEncrypted,
    getType: () => EventType.RoomMessage,
    getWireContent: () => ({ algorithm: "m.megolm.v1.aes-sha2", session_id: sid }),
    getContent: () => ({ msgtype: "m.file", body: "doc.txt" }),
    isRedacted: () => redacted,
    isDecryptionFailure: () => decryptionFailure,
  };
}

function fixture(eventsById?: Record<string, ReturnType<typeof makeEvent>>) {
  const defaultEvent = makeEvent(fileId);
  const events = eventsById ?? { [fileId]: defaultEvent };
  const crypto = {
    setDeviceIsolationMode: vi.fn(),
    getActiveSessionBackupVersion: vi.fn().mockResolvedValue("7"),
  };
  const client = {
    getUserId: () => owner,
    getCrypto: () => crypto,
    fetchRoomEvent: vi.fn(async (_roomId: string, eventId: string) => events[eventId] ?? defaultEvent),
    getEventMapper: () => (raw: unknown) => raw,
    decryptEventIfNeeded: vi.fn().mockResolvedValue(undefined),
    http: { authedRequest: vi.fn().mockResolvedValue(backup) },
  };
  const storage = new TeleCryptIOStorage(client as never);
  return { storage, client, crypto, defaultEvent };
}

afterEach(() => vi.restoreAllMocks());

describe("native key backup settlement", () => {
  it("accepts an existing backed-up session without waiting for a progress event", async () => {
    const { storage, client } = fixture();
    await expect(storage.waitForKeyBackup(vaultId, fileId)).resolves.toBe("backed_up");
    expect(client.http.authedRequest).toHaveBeenCalledExactlyOnceWith(
      "GET",
      `/room_keys/keys/${encodeURIComponent(vaultId)}/${encodeURIComponent(sessionId)}`,
      { version: "7" },
      undefined,
      expect.objectContaining({ prefix: "/_matrix/client/v3", abortSignal: expect.any(AbortSignal) }),
    );
  });

  it("waits for the exact newly encrypted session to reach backup", async () => {
    const { storage, client } = fixture();
    client.http.authedRequest.mockRejectedValueOnce(new MatrixError({ errcode: "M_NOT_FOUND" }, 404));
    await expect(storage.waitForKeyBackup(vaultId, fileId, { timeoutMs: 1000 })).resolves.toBe("backed_up");
    expect(client.http.authedRequest).toHaveBeenCalledTimes(2);
  });

  it("verifies both the original attachment session and rename replacement session when distinct", async () => {
    const { storage, client } = fixture({
      [fileId]: makeEvent(fileId, sessionId),
      [editId]: makeEvent(editId, "renamed-session"),
    });
    await expect(storage.waitForKeyBackup(vaultId, fileId, { metadataEventId: editId })).resolves.toBe("backed_up");
    expect(client.http.authedRequest.mock.calls.map((call) => call[1])).toEqual([
      `/room_keys/keys/${encodeURIComponent(vaultId)}/${encodeURIComponent(sessionId)}`,
      `/room_keys/keys/${encodeURIComponent(vaultId)}/renamed-session`,
    ]);
  });

  it("clears backup work when another device redacts the event during settlement", async () => {
    const { storage, client } = fixture();
    client.fetchRoomEvent
      .mockResolvedValueOnce(makeEvent(fileId, sessionId, false))
      .mockResolvedValueOnce(makeEvent(fileId, sessionId, true));
    client.http.authedRequest.mockRejectedValueOnce(new MatrixError({ errcode: "M_NOT_FOUND" }, 404));
    await expect(storage.waitForKeyBackup(vaultId, fileId, { timeoutMs: 1000 })).resolves.toBe("deleted");
  });

  it("rejects unreadable encrypted events before claiming backup is ready", async () => {
    const { storage, client } = fixture({ [fileId]: makeEvent(fileId, sessionId, false, true) });
    await expect(storage.waitForKeyBackup(vaultId, fileId)).rejects.toThrow("undecryptable");
    expect(client.http.authedRequest).not.toHaveBeenCalled();
  });

  it("rejects an invalid backup response instead of accepting HTTP success alone", async () => {
    const { storage, client } = fixture();
    client.http.authedRequest.mockResolvedValue({ first_message_index: 0, session_data: {} });
    await expect(storage.waitForKeyBackup(vaultId, fileId)).rejects.toThrow("server key backup session is invalid");
  });

  it("bounds an unavailable backup session", async () => {
    const { storage, client } = fixture();
    client.http.authedRequest.mockRejectedValue(new MatrixError({ errcode: "M_NOT_FOUND" }, 404));
    await expect(storage.waitForKeyBackup(vaultId, fileId, { timeoutMs: 10 })).rejects.toThrow("key backup did not settle");
  });

  it("honors the Matrix transport cancellation option before reading events", async () => {
    const { storage, client } = fixture();
    await expect(
      storage.waitForKeyBackup(vaultId, fileId, { abortSignal: AbortSignal.abort() }),
    ).rejects.toThrow("operation cancelled");
    expect(client.fetchRoomEvent).not.toHaveBeenCalled();
  });

  it("preserves a server rejection instead of polling it as an absent session", async () => {
    const { storage, client } = fixture();
    const refusal = new MatrixError({ errcode: "M_FORBIDDEN" }, 403);
    client.http.authedRequest.mockRejectedValue(refusal);
    await expect(storage.waitForKeyBackup(vaultId, fileId)).rejects.toBe(refusal);
    expect(client.http.authedRequest).toHaveBeenCalledTimes(1);
  });

  it("bounds a hung event fetch and cancels a hung backup request", async () => {
    const first = fixture();
    first.client.fetchRoomEvent.mockReturnValue(new Promise(() => {}));
    await expect(first.storage.waitForKeyBackup(vaultId, fileId, { timeoutMs: 10 })).rejects.toThrow("key backup did not settle");

    const second = fixture();
    const controller = new AbortController();
    second.client.http.authedRequest.mockImplementation(() => {
      controller.abort();
      return new Promise(() => {});
    });
    await expect(second.storage.waitForKeyBackup(vaultId, fileId, { signal: controller.signal })).rejects.toThrow(
      "operation cancelled",
    );
  });
});
