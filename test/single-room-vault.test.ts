import { describe, expect, it, vi } from "vitest";
import { EventType, MatrixEvent, MsgType, type MatrixClient } from "matrix-js-sdk";
import { EventShieldReason } from "matrix-js-sdk/lib/crypto-api/index.js";
import { TeleCryptIOStorage } from "../src/TeleCryptIOStorage.js";
import { deleteFile, listFiles } from "../src/core/operations.js";
import {
  STORAGE_ROOM_ENCRYPTION_ALGORITHM,
  VAULT_ENABLED_KEY,
  VAULT_PURPOSE_KEY,
  VAULT_PURPOSE_TYPE,
} from "../src/core/validation.js";

function makeMockClient(opts: {
  userId?: string;
  messages?: Array<Record<string, unknown>>;
  shieldByEventId?: Record<string, EventShieldReason | undefined>;
}) {
  const userId = opts.userId ?? "@alice:stage.telecrypt.io";
  const room = {
    roomId: "!vault1:stage.telecrypt.io",
    name: "Docs",
    getMyMembership: () => "join",
    currentState: {
      getStateEvents: (type: string, stateKey = "") => {
        if (type === EventType.RoomEncryption && stateKey === "") {
          return { getContent: () => ({ algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM }) };
        }
        if (type === VAULT_PURPOSE_TYPE && stateKey === VAULT_PURPOSE_KEY) {
          return { getContent: () => ({ [VAULT_ENABLED_KEY]: true }) };
        }
        if (type === EventType.RoomPowerLevels && stateKey === "") {
          return { getContent: () => ({ users_default: 0, events_default: 50, redact: 50, users: { [userId]: 100 } }) };
        }
        return null;
      },
      getMember: () => ({ powerLevel: 100 }),
      maySendEvent: () => true,
      maySendStateEvent: () => true,
      setStateEvents: vi.fn(),
    },
  };

  const deletedCalls: string[] = [];
  const redactedCalls: string[] = [];
  const authedRequest = vi.fn(async (method: string, path: string) => {
    if (method === "GET" && path.includes("/messages")) {
      return { chunk: opts.messages ?? [], end: undefined };
    }
    if (method === "DELETE" && path.startsWith("/media/")) {
      deletedCalls.push(path);
      return {};
    }
    if (method === "PUT" && path.includes("/redact/")) {
      redactedCalls.push(path);
      return { event_id: "$redaction" };
    }
    if (method === "POST" && path === "/createRoom") {
      return { room_id: room.roomId };
    }
    return {};
  });

  const client = {
    getUserId: () => userId,
    getDomain: () => "stage.telecrypt.io",
    getHomeserverUrl: () => "https://backend.stage.telecrypt.io",
    getAccessToken: () => "token-123",
    getRoom: (id: string) => (id === room.roomId ? room : null),
    getRooms: () => [room],
    makeTxnId: () => "txn-1",
    getCrypto: () => ({
      setDeviceIsolationMode: vi.fn(),
      getEncryptionInfoForEvent: async (ev: MatrixEvent) => ({
        shieldReason: opts.shieldByEventId?.[ev.getId() ?? ""],
      }),
    }),
    getEventMapper: () => (raw: Record<string, unknown>) => {
      const inner = (raw._decrypted ?? raw) as Record<string, unknown>;
      return {
        getId: () => raw.event_id as string,
        getSender: () => raw.sender as string,
        getType: () => inner.type as string,
        getContent: () => inner.content as Record<string, unknown>,
        getTs: () => (raw.origin_server_ts as number) ?? 1000,
        isDecryptionFailure: () => false,
        isRedacted: () => Boolean((raw.unsigned as { redacted_because?: unknown } | undefined)?.redacted_because),
      } as unknown as MatrixEvent;
    },
    decryptEventIfNeeded: vi.fn(async () => undefined),
    http: { authedRequest },
    on: vi.fn(),
    removeListener: vi.fn(),
    cryptoCallbacks: {},
  } as unknown as MatrixClient;

  return { client, authedRequest, deletedCalls, redactedCalls, room };
}

describe("single-room vault timeline folding & deletion", () => {
  it("folds m.file uploads, same-sender m.replace renames, rejects mismatched sender and cross-sender spoof edits", async () => {
    const fileObj = { url: "mxc://stage.telecrypt.io/ABCDEFGHIJKLMNOPQRSTUVWX", v: "v2", key: {}, iv: "iv", hashes: { sha256: "h" } };
    const { client, deletedCalls, redactedCalls, room } = makeMockClient({
      messages: [
        {
          event_id: "$f1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 1000,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              msgtype: MsgType.File,
              body: "draft/a.txt",
              filename: "draft/a.txt",
              "io.telecrypt.path": "draft/a.txt",
              info: { mimetype: "text/plain", size: 4 },
              file: fileObj,
            },
          },
        },
        // Cross-sender edit attempt must be ignored.
        {
          event_id: "$spoof_edit",
          sender: "@bob:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 1500,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              "m.relates_to": { rel_type: "m.replace", event_id: "$f1" },
              "m.new_content": {
                msgtype: MsgType.File,
                body: "hijacked.txt",
                "io.telecrypt.path": "hijacked.txt",
                file: fileObj,
              },
            },
          },
        },
        // Valid same-sender rename preserving identical attachment descriptor.
        {
          event_id: "$rename1",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 2000,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              "m.relates_to": { rel_type: "m.replace", event_id: "$f1" },
              "m.new_content": {
                msgtype: MsgType.File,
                body: "final/b.txt",
                filename: "final/b.txt",
                "io.telecrypt.path": "final/b.txt",
                info: { mimetype: "text/plain", size: 4 },
                file: fileObj,
              },
            },
          },
        },
        // MISMATCHED_SENDER must be dropped.
        {
          event_id: "$bad_sender",
          sender: "@alice:stage.telecrypt.io",
          type: EventType.RoomMessageEncrypted,
          origin_server_ts: 2500,
          _decrypted: {
            type: EventType.RoomMessage,
            content: {
              msgtype: MsgType.File,
              body: "forged.txt",
              "io.telecrypt.path": "forged.txt",
              file: fileObj,
            },
          },
        },
      ],
      shieldByEventId: {
        $bad_sender: EventShieldReason.MISMATCHED_SENDER,
      },
    });

    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    vi.spyOn(storage.keySafe, "requireReady").mockResolvedValue(undefined);

    const listed = await listFiles(storage, room.roomId);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: "$f1",
      name: "final/b.txt",
      ownerUserId: "@alice:stage.telecrypt.io",
      canRename: true,
      canDelete: true,
    });

    // Delete removes physical media first, then redacts original $f1 BEFORE $rename1.
    await deleteFile(storage, room.roomId, "$f1");
    expect(deletedCalls).toEqual(["/media/ABCDEFGHIJKLMNOPQRSTUVWX"]);
    expect(redactedCalls.length).toBe(2);
    expect(redactedCalls[0]).toContain(encodeURIComponent("$f1"));
    expect(redactedCalls[1]).toContain(encodeURIComponent("$rename1"));
  });

  it("creates vaults with the exact rust-cli room creation contract", async () => {
    const { client, authedRequest, room } = makeMockClient({});
    const storage = new TeleCryptIOStorage(client, { persistentCryptoStore: false });
    const created = await storage.createVaultRoom("Work Vault");
    expect(created).toEqual({ id: room.roomId, name: "Work Vault" });
    const createCall = authedRequest.mock.calls.find(([m, p]) => m === "POST" && p === "/createRoom");
    expect(createCall).toBeDefined();
    const body = createCall?.[3] as Record<string, unknown>;
    expect(body.name).toBe("Work Vault");
    expect(body.creation_content).toEqual({ type: VAULT_PURPOSE_KEY });
  });
});
