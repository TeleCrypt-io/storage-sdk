import { describe, expect, it, vi, afterEach } from "vitest";
import { encryptAttachment } from "matrix-encrypt-attachment";
import { MatrixEvent } from "matrix-js-sdk";

vi.mock("matrix-encrypt-attachment", () => ({
  encryptAttachment: vi.fn(async () => ({ data: new Uint8Array([1]), info: { v: "v2" } })),
  decryptAttachment: vi.fn(async () => new ArrayBuffer(1)),
}));

import { TeleCryptIOStorage, type VaultFileEntry } from "../src/TeleCryptIOStorage.js";
import { FileTooLargeError } from "../src/core/errors.js";
import { MAX_MEDIA_FILE_BYTES, validateCanonicalMatrixUserId } from "../src/core/constants.js";

function fileEntry(overrides: Partial<VaultFileEntry> = {}): VaultFileEntry {
  return {
    id: "$media-file",
    roomId: "!media-room:example.test",
    sender: "@owner:example.test",
    path: "secret.txt",
    mimetype: "text/plain",
    size: 1,
    file: { url: "mxc://example.test/media" },
    createdTs: 1,
    updatedTs: 1,
    replacementIds: [],
    ...overrides,
  };
}

function mediaClient(extra: Record<string, unknown> = {}) {
  return {
    getUserId: () => "@owner:example.test",
    getCrypto: () => ({
      setDeviceIsolationMode: vi.fn(),
      getEncryptionInfoForEvent: vi.fn().mockResolvedValue({ shieldColour: 0, shieldReason: null }),
    }),
    getAccessToken: () => "access-token",
    getHomeserverUrl: () => "https://matrix.example.test",
    mxcUrlToHttp: () => "https://matrix.example.test/_matrix/media/download/example.test/media",
    ...extra,
  };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("media safety bounds", () => {
  it.each([
    ["https://backend.telecrypt.io", "telecrypt.io", "@alice:telecrypt.io"],
    ["https://backend.stage.telecrypt.io", "stage.telecrypt.io", "@alice:stage.telecrypt.io"],
  ])("binds %s identities to an explicit Matrix server name", (homeserver, serverName, userId) => {
    expect(new URL(homeserver).hostname).not.toBe(serverName);
    expect(validateCanonicalMatrixUserId(userId, serverName)).toBe(userId);
  });

  it("does not infer the Matrix server name from the backend hostname", () => {
    expect(() => validateCanonicalMatrixUserId("@alice:telecrypt.io", "backend.telecrypt.io")).toThrow(
      "invalid Matrix user ID for this homeserver",
    );
  });

  it("rejects remote cleartext homeservers before constructing a client", async () => {
    await expect(
      TeleCryptIOStorage.create({
        baseUrl: "http://matrix.example.test",
        serverName: "example.test",
        userId: "@alice:example.test",
        accessToken: "access-token",
        deviceId: "DEVICE123",
      }),
    ).rejects.toThrow("invalid Matrix homeserver URL");
  });

  it("rejects whitespace in Matrix identifiers before constructing a client", async () => {
    await expect(
      TeleCryptIOStorage.create({
        baseUrl: "https://matrix.example.test",
        serverName: "example.test",
        userId: "@alice:example.test\n",
        accessToken: "access-token",
        deviceId: "DEVICE123",
      }),
    ).rejects.toThrow("invalid Matrix user ID");
  });

  it("rejects oversized plaintext before encryption", async () => {
    const storage = new TeleCryptIOStorage(mediaClient() as never);
    await expect(
      storage.uploadVaultFile("!vault:example.test", "large.bin", { byteLength: MAX_MEDIA_FILE_BYTES + 1 } as never, "application/octet-stream"),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(encryptAttachment).not.toHaveBeenCalled();
  });

  it("accepts an upload at the media size boundary", async () => {
    const vaultId = "!vault:example.test";
    const room = {
      roomId: vaultId,
      getMyMembership: () => "join",
      currentState: {
        getStateEvents: (type: string, key?: string) => {
          if (type === "m.room.create") return { getContent: () => ({ type: "org.matrix.msc3089.data_tree" }) };
          if (type === "m.room.encryption") return { getContent: () => ({ algorithm: "m.megolm.v1.aes-sha2" }) };
          if (type === "org.matrix.msc3088.purpose" && key === "org.matrix.msc3089.data_tree") {
            return { getContent: () => ({ "org.matrix.msc3088.enabled": true }) };
          }
          return null;
        },
        setStateEvents: vi.fn(),
      },
    };
    const sendEvent = vi.fn().mockResolvedValue({ event_id: "$media-boundary" });
    const client = mediaClient({
      getRoom: () => room,
      makeTxnId: () => "txn-1",
      sendEvent,
      http: {
        authedRequest: vi.fn(async (method: string, path: string) => {
          if (method === "GET" && path.endsWith("/state")) return [];
          if (method === "POST" && path === "/create") return { content_uri: "mxc://example.test/ABCDEFGHIJKLMNOPQRSTUVWX" };
          return {};
        }),
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("{}", { status: 200 })));
    const storage = new TeleCryptIOStorage(client as never);

    const result = await storage.uploadVaultFile(
      vaultId,
      "boundary.bin",
      { byteLength: MAX_MEDIA_FILE_BYTES } as never,
      "application/octet-stream",
    );
    expect(result.eventId).toBe("$media-boundary");
    expect(sendEvent).toHaveBeenCalledWith(
      vaultId,
      "m.room.message",
      expect.objectContaining({
        msgtype: "m.file",
        body: "boundary.bin",
        "io.telecrypt.path": "boundary.bin",
        info: { mimetype: "application/octet-stream", size: MAX_MEDIA_FILE_BYTES },
      }),
      "txn-1",
    );
  });

  it("rejects unsafe file metadata before encryption or event creation", async () => {
    const storage = new TeleCryptIOStorage(mediaClient() as never);
    await expect(
      storage.uploadVaultFile("!vault:example.test", "bad\nname", new ArrayBuffer(1), "text/plain"),
    ).rejects.toThrow("invalid file path");
    await expect(
      storage.uploadVaultFile("!vault:example.test", "ok.txt", new ArrayBuffer(1), "text/plain\n"),
    ).rejects.toThrow("invalid MIME type");
    expect(encryptAttachment).not.toHaveBeenCalled();
  });

  it("rejects a successful media response above the product size limit", async () => {
    const client = mediaClient();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1]), {
          status: 200,
          headers: { "content-length": String(MAX_MEDIA_FILE_BYTES + 1) },
        }),
      ),
    );

    await expect(new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry())).rejects.toBeInstanceOf(
      FileTooLargeError,
    );
  });

  it("rejects a media response without a body", async () => {
    const client = mediaClient();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": "1" }),
        body: null,
      }),
    );

    await expect(new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry())).rejects.toThrow(
      "media download failed",
    );
  });

  it("bounds same-origin redirect cycles without replaying forever", async () => {
    const client = mediaClient();
    const request = vi.fn().mockImplementation(async () =>
      new Response(null, {
        status: 307,
        headers: { location: client.mxcUrlToHttp() },
      }),
    );
    vi.stubGlobal("fetch", request);
    const storage = new TeleCryptIOStorage(client as never);
    await expect(storage.downloadVaultFile(fileEntry())).rejects.toMatchObject({
      cause: { message: "media download exceeded redirect limit" },
    });
    expect(request.mock.calls.length).toBeLessThan(10);
  });

  it("rejects a cross-origin 307 redirect before a bearer replay", async () => {
    const first = new Response(null, {
      status: 307,
      headers: { Location: "https://cdn.example.test/file" },
    });
    const fetchMock = vi.fn().mockResolvedValueOnce(first);
    vi.stubGlobal("fetch", fetchMock);
    const client = mediaClient();

    await expect(new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry())).rejects.toThrow(
      "media download failed",
    );
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      headers: { Authorization: "Bearer access-token" },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("settles a media deadline when fetch ignores AbortSignal", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(() => new Promise<Response>(() => undefined));
      vi.stubGlobal("fetch", fetchMock);
      const client = mediaClient();
      const pending = new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry());
      await vi.advanceTimersByTimeAsync(0);
      const assertion = expect(pending).rejects.toThrow("media download timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects malformed downloaded MIME metadata", async () => {
    const client = mediaClient();
    await expect(
      new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry({ mimetype: "text/\nplain" })),
    ).rejects.toThrow("media metadata is invalid");
  });

  it("rejects decrypted bytes whose event size metadata does not match", async () => {
    const client = mediaClient();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new Uint8Array([1]), { status: 200, headers: { "content-length": "1" } }),
      ),
    );

    await expect(
      new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry({ size: 2 })),
    ).rejects.toThrow("media metadata size does not match decrypted file");
  });

  it("rejects an event size declaration above the media limit", async () => {
    const client = mediaClient({ mxcUrlToHttp: vi.fn() });
    await expect(
      new TeleCryptIOStorage(client as never).downloadVaultFile(fileEntry({ size: MAX_MEDIA_FILE_BYTES + 1 })),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(client.mxcUrlToHttp).not.toHaveBeenCalled();
  });

  it("does not fall back to the local roomState snapshot", async () => {
    const roomState = vi.fn();
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getRoom: () => ({ currentState: { setStateEvents: vi.fn() } }),
      roomState,
    };

    await expect(new TeleCryptIOStorage(client as never).refreshRoomState("!room:example.test")).rejects.toThrow(
      "Matrix HTTP transport unavailable",
    );
    expect(roomState).not.toHaveBeenCalled();
  });

  it("rejects malformed Matrix room-state event schemas", async () => {
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getRoom: () => ({ currentState: { setStateEvents: vi.fn() } }),
      http: { authedRequest: vi.fn().mockResolvedValue([null]) },
    };

    await expect(new TeleCryptIOStorage(client as never).refreshRoomState("!room:example.test")).rejects.toThrow(
      "invalid Matrix room state response",
    );
  });

  it("clears local state tuples omitted by the authoritative refresh", async () => {
    const stale = new MatrixEvent({
      event_id: "$stale",
      room_id: "!room:example.test",
      sender: "@alice:example.test",
      type: "m.room.member",
      state_key: "@removed:example.test",
      content: { membership: "join" },
    });
    const setStateEvents = vi.fn();
    const room = {
      currentState: {
        events: new Map([["m.room.member", new Map([["@removed:example.test", stale]])]]),
        setStateEvents,
      },
    };
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getRoom: () => room,
      http: {
        authedRequest: vi.fn().mockResolvedValue([
          {
            type: "m.room.name",
            state_key: "",
            content: { name: "Current" },
          },
        ]),
      },
    };
    await new TeleCryptIOStorage(client as never).refreshRoomState("!room:example.test");
    const refreshed = setStateEvents.mock.calls[0][0] as MatrixEvent[];
    expect(refreshed.some((event) => event.getType() === "m.room.member")).toBe(true);
    expect(refreshed.find((event) => event.getType() === "m.room.member")?.getContent()).toEqual({});
  });
});
