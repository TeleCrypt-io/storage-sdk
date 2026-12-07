import { describe, expect, it, vi } from "vitest";
import {
  EventType,
  MatrixError,
  UNSTABLE_MSC3088_ENABLED,
  UNSTABLE_MSC3088_PURPOSE,
  UNSTABLE_MSC3089_TREE_SUBTYPE,
} from "matrix-js-sdk";
import {
  TeleCryptIOStorage,
  type TreeSpace,
  withMatrixMutationAbort,
  withTreeMutation,
} from "../src/TeleCryptIOStorage.js";
import { RoomCleanupIncompleteError } from "../src/core/errors.js";

function storageRoomState(
  getOtherStateEvents: (eventType: string, stateKey?: string) => unknown = () => [],
) {
  return {
    setStateEvents: vi.fn(),
    getStateEvents: vi.fn((eventType: string, stateKey?: string) => {
      if (eventType === EventType.RoomCreate && stateKey === "") {
        return { getContent: () => ({ type: "m.space" }) };
      }
      if (eventType === UNSTABLE_MSC3088_PURPOSE.name && stateKey === UNSTABLE_MSC3089_TREE_SUBTYPE.name) {
        return { getContent: () => ({ [UNSTABLE_MSC3088_ENABLED.name]: true }) };
      }
      if (eventType === EventType.RoomEncryption && stateKey === "") {
        return { getContent: () => ({ algorithm: "m.megolm.v1.aes-sha2" }) };
      }
      return getOtherStateEvents(eventType, stateKey);
    }),
  };
}

function treeRoom(name: string) {
  return { name, currentState: storageRoomState() };
}

type TestMember = { userId: string; role: string; membership: string };
type TestTree = TreeSpace & {
  getTestMembers(): TestMember[];
  setTestMembers(members: TestMember[]): void;
};

function tree(id: string, name: string, isTopLevel: boolean): TestTree {
  let members: TestMember[] = [];
  return {
    id,
    room: treeRoom(name),
    isTopLevel,
    getDirectories: () => [],
    getTestMembers: () => members.map((member) => ({ ...member })),
    setTestMembers: (next: TestMember[]) => { members = next.map((member) => ({ ...member })); },
    invite: vi.fn(async (userId: string) => {
      const current = members.find((member) => member.userId === userId);
      if (current) current.membership = "invite";
      else members.push({ userId, role: "viewer", membership: "invite" });
    }),
    setPermissions: vi.fn(async (userId: string, role: string) => {
      const current = members.find((member) => member.userId === userId);
      if (current) current.role = role;
      else members.push({ userId, role, membership: "invite" });
    }),
  } as unknown as TestTree;
}

function storageForTest(rawClient: unknown): TeleCryptIOStorage {
  const client = rawClient as Record<string, unknown>;
  let messageId = 0;
  if (typeof client.sendMessage !== "function") {
    client.sendMessage = vi.fn(async () => ({ event_id: `$encrypted-name-${++messageId}` }));
  }
  client.makeTxnId ??= () => `test-${++messageId}`;
  const http = (client.http ??= {}) as { authedRequest?: (...args: unknown[]) => Promise<unknown> };
  const authedRequest = http.authedRequest?.bind(http);
  http.authedRequest = vi.fn((method: unknown, path: unknown, query: unknown, body: unknown, options: unknown) => {
    if (method === "POST" && path === "/createRoom") {
      return (client.createRoom as (body: unknown) => Promise<unknown>)(body);
    }
    if (typeof path === "string") {
      const cleanup = path.match(/^\/rooms\/([^/]+)\/(leave|forget)$/);
      if (method === "POST" && cleanup) {
        return (client[cleanup[2]!] as (roomId: string) => Promise<unknown>)(decodeURIComponent(cleanup[1]!));
      }
      const redact = path.match(/^\/rooms\/([^/]+)\/redact\/([^/]+)\//);
      if (method === "PUT" && redact) {
        return (client.redactEvent as (roomId: string, eventId: string) => Promise<unknown>)(
          decodeURIComponent(redact[1]!), decodeURIComponent(redact[2]!),
        );
      }
    }
    return authedRequest ? authedRequest(method, path, query, body, options) : Promise.resolve([]);
  });
  const sendStateEvent = client.sendStateEvent as
    | ((roomId: string, type: string, content: unknown, stateKey: string) => Promise<unknown>)
    | undefined;
  client.sendStateEvent = vi.fn((roomId: string, type: string, content: unknown, stateKey: string) => {
    // Tree creation now writes the encrypted name pointer before linking the
    // room. Keep each test's existing link behavior and failure injection
    // focused on its m.space.child/m.space.parent operation.
    if (type === "io.telecrypt.storage.metadata") return Promise.resolve({});
    return sendStateEvent
      ? sendStateEvent(roomId, type, content, stateKey)
      : Promise.resolve({});
  });
  const storage = new TeleCryptIOStorage(client as never);
  vi.spyOn(storage, "listMembers").mockImplementation(async (space) =>
    (space as TestTree).getTestMembers(),
  );
  vi.spyOn(storage, "getRoomMembership").mockImplementation(async (roomId, userId) => {
    const space = (client.unstableGetFileTreeSpace as (id: string) => TestTree | null)(roomId);
    return space?.getTestMembers().find((member) => member.userId === userId)?.membership ?? null;
  });
  return storage;
}

describe("tree mutations", () => {
  function sharedParent() {
    const state = storageRoomState();
    const parent = { ...tree("!parent:example.test", "Parent", true), room: { name: "Parent", currentState: state } } as TreeSpace;
    const child = { ...tree("!child:example.test", "Child", false), room: { name: "Child", currentState: state }, invite: vi.fn().mockResolvedValue(undefined) } as TreeSpace;
    const client = {
      getUserId: () => "@owner:example.test",
      getDomain: () => "example.test",
      getRoom: (id: string) => id === parent.id ? parent.room : child.room,
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: (id: string) => id === parent.id ? parent : child,
      http: { authedRequest: vi.fn(async () => []) },
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn(), getDeviceVerificationStatus: async () => ({ signedByOwner: true }) }),
      downloadKeysForUsers: vi.fn(async ([id]: string[]) => ({
        master_keys: { [id]: {} }, self_signing_keys: { [id]: {} }, device_keys: { [id]: { DEVICE: {} } },
      })),
      leave: vi.fn(), forget: vi.fn(),
    };
    const storage = storageForTest(client);
    (parent as TestTree).setTestMembers([
      { userId: "@owner:example.test", role: "owner", membership: "join" },
      { userId: "@reader:example.test", role: "viewer", membership: "join" },
      { userId: "@invited:example.test", role: "viewer", membership: "invite" },
      { userId: "@knocking:example.test", role: "viewer", membership: "knock" },
    ]);
    (child as TestTree).setTestMembers([
      { userId: "@owner:example.test", role: "owner", membership: "join" },
    ]);
    return { client, storage, parent, child };
  }

  it("shares a newly created folder with joined and invited readers using history verification", async () => {
    const f = sharedParent();
    await expect(f.storage.createSubtree(f.parent, "Child")).resolves.toBe(f.child);
    expect(vi.mocked(f.child.invite).mock.calls).toEqual([
      ["@reader:example.test", false], ["@invited:example.test", false],
    ]);
    expect(f.client.downloadKeysForUsers).toHaveBeenCalledTimes(2);
  });

  it("keeps an already created folder and its ID when inherited history sharing fails", async () => {
    const f = sharedParent();
    f.client.getCrypto = () => ({ getDeviceVerificationStatus: async () => ({ signedByOwner: false }) });
    await expect(f.storage.createSubtree(f.parent, "Child")).rejects.toMatchObject({
      code: "MUTATION_PARTIAL", operation: "create folder", completedIds: [f.child.id],
      cause: { message: expect.stringContaining("history keys could not be shared") },
    });
    expect(f.child.invite).toHaveBeenCalledTimes(1);
    expect(f.client.leave).not.toHaveBeenCalled();
    expect(f.client.forget).not.toHaveBeenCalled();
  });

  it("routes createDirectory through the linked-subtree path and refreshes both rooms", async () => {
    const parentRoom = {
      name: "Parent",
      currentState: storageRoomState(),
    };
    const childRoom = {
      name: "Child",
      currentState: storageRoomState(),
    };
    const parent = { ...tree("!parent:example.test", "Parent", true), room: parentRoom } as unknown as TreeSpace;
    const child = { ...tree("!child:example.test", "Child", false), room: childRoom } as unknown as TreeSpace;
    const rooms = [{ roomId: parent.id }];
    const trees = new Map([[parent.id, parent]]);
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => rooms,
      getRoom: (roomId: string) => roomId === parent.id ? parentRoom : roomId === child.id ? childRoom : null,
      createRoom: vi.fn(async () => {
        rooms.push({ roomId: child.id });
        trees.set(child.id, child);
        return { room_id: child.id };
      }),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      sendStateEvent: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);
    const decoratedParent = storage.getTree(parent.id)!;

    await expect(decoratedParent.createDirectory("Child")).resolves.toBe(child);
    expect(client.http.authedRequest).toHaveBeenCalledWith(
      "GET",
      `/rooms/${encodeURIComponent(parent.id)}/state`,
      undefined,
      undefined,
      expect.any(Object),
    );
  });

  it("serializes all mutations for one client through one queue", async () => {
    const client = {} as never;
    const events: string[] = [];
    let releaseFirst!: () => void;
    const first = withTreeMutation(client, async () => {
      events.push("first:start");
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      events.push("first:end");
    });
    const second = withTreeMutation(client, async () => {
      events.push("second");
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["first:start"]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(["first:start", "first:end", "second"]);
  });

  it("cancels a queued mutation without aborting the active one", async () => {
    const abort = vi.fn();
    const client = { http: { abort } } as never;
    let releaseFirst!: () => void;
    const first = withTreeMutation(client, async () => {
      await new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      return "first";
    });
    const controller = new AbortController();
    let secondStarted = false;
    const second = withTreeMutation(
      client,
      async () => {
        secondStarted = true;
        return "second";
      },
      controller.signal,
    );
    await Promise.resolve();
    await Promise.resolve();
    controller.abort();
    await expect(second).rejects.toThrow("operation cancelled");
    expect(secondStarted).toBe(false);
    releaseFirst();
    await expect(first).resolves.toBe("first");
    expect(abort).not.toHaveBeenCalled();
  });

  it("waits for an active mutation and reports an unknown outcome after cancellation", async () => {
    const controller = new AbortController();
    let release!: () => void;
    const pending = withMatrixMutationAbort(
      () => new Promise<string>((resolve) => {
        release = () => resolve("committed");
      }),
      controller.signal,
    );
    controller.abort();
    let settled = false;
    void pending.then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await Promise.resolve();
    expect(settled).toBe(false);
    release();
    await expect(pending).rejects.toMatchObject({ code: "MUTATION_OUTCOME_UNKNOWN" });
  });

  it("uses the exact createRoom ID instead of scanning newly observed rooms", async () => {
    const existing = tree("!existing:example.test", "Existing", true);
    const created = tree("!created:example.test", "Created", true);
    const rooms = [{ roomId: existing.id }];
    const trees = new Map([[existing.id, existing]]);
    const unstableCreateFileTree = vi.fn(() => {
      throw new Error("unstableCreateFileTree must not be used");
    });
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => rooms,
      getRoom: (roomId: string) => trees.get(roomId)?.room ?? null,
      http: { authedRequest: vi.fn(async () => []) },
      createRoom: vi.fn(async (options: Record<string, unknown>) => {
        expect(options.creation_content).toEqual({ type: "m.space" });
        rooms.push({ roomId: created.id });
        trees.set(created.id, created);
        return { room_id: created.id };
      }),
      unstableCreateFileTree,
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
    };
    const storage = storageForTest(client);

    await expect(storage.createTree("Created")).resolves.toBe(created);
    expect(client.createRoom).toHaveBeenCalledTimes(1);
    expect(unstableCreateFileTree).not.toHaveBeenCalled();
    expect(client.unstableGetFileTreeSpace).toHaveBeenCalledWith(created.id);
  });

  it("rejects unsafe tree names before creating a room", async () => {
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      createRoom: vi.fn(),
    };
    await expect(storageForTest(client).createTree("bad\nname")).rejects.toThrow(
      "invalid name",
    );
    expect(client.createRoom).not.toHaveBeenCalled();
  });

  it("rejects an invalid room identifier before reusing a createRoom response", async () => {
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      createRoom: vi.fn(async () => ({ room_id: "$not-a-room-id" })),
      unstableGetFileTreeSpace: vi.fn(),
    };
    const storage = storageForTest(client);

    await expect(storage.createTree("Invalid response")).rejects.toMatchObject({
      code: "ROOM_CREATION_AMBIGUOUS",
    });
    expect(client.unstableGetFileTreeSpace).not.toHaveBeenCalled();
  });

  it("serializes same-name top-level creation while returning distinct rooms", async () => {
    const created = [
      tree("!created-one:example.test", "Same", true),
      tree("!created-two:example.test", "Same", true),
    ];
    const rooms: { roomId: string }[] = [];
    const trees = new Map<string, TreeSpace>();
    let createCount = 0;
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => rooms,
      getRoom: (roomId: string) => trees.get(roomId)?.room ?? null,
      http: { authedRequest: vi.fn(async () => []) },
      createRoom: vi.fn(async () => {
        const next = created[createCount];
        createCount += 1;
        rooms.push({ roomId: next.id });
        trees.set(next.id, next);
        return { room_id: next.id };
      }),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
    };
    const storage = storageForTest(client);

    const [first, second] = await Promise.all([
      storage.createTree("Same"),
      storage.createTree("Same"),
    ]);
    expect(first).toBe(created[0]);
    expect(second).toBe(created[1]);
    expect(first.id).not.toBe(second.id);
    expect(createCount).toBe(2);
  });

  it("creates and links same-name children using each returned ID", async () => {
    const children: TreeSpace[] = [];
    const parent = {
      ...tree("!parent:example.test", "Parent", true),
      getDirectories: () => children,
      room: {
        name: "Parent",
        currentState: storageRoomState(),
      },
    } as unknown as TreeSpace;
    const createdChildren = [
      tree("!child-one:example.test", "Child", false),
      tree("!child-two:example.test", "Child", false),
    ];
    const rooms = [{ roomId: parent.id }];
    const trees = new Map([[parent.id, parent]]);
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => rooms,
      getRoom: (roomId: string) => trees.get(roomId)?.room ?? null,
      createRoom: vi.fn(async () => {
        const child = createdChildren[children.length];
        rooms.push({ roomId: child.id });
        trees.set(child.id, child);
        return { room_id: child.id };
      }),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      sendStateEvent: vi.fn(async (_roomId: string, type: string, _content: unknown, stateKey: string) => {
        const child = createdChildren.find((candidate) => candidate.id === stateKey);
        if (type === "m.space.child" && child && !children.includes(child)) {
          children.push(child);
        }
      }),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    const [first, second] = await Promise.all([
      storage.createSubtree(parent, "Child"),
      storage.createSubtree(parent, "Child"),
    ]);
    expect(first).toBe(createdChildren[0]);
    expect(second).toBe(createdChildren[1]);
    expect(first.id).not.toBe(second.id);
    expect(client.createRoom).toHaveBeenCalledTimes(2);
    expect(client.sendStateEvent).toHaveBeenCalledWith(
      parent.id,
      "m.space.child",
      { via: ["example.test"] },
      createdChildren[0].id,
      expect.objectContaining({ localTimeoutMs: 30000 }),
    );
  });

  it("reports incomplete cleanup after an ambiguous child link", async () => {
    const childRoom = { currentState: storageRoomState() };
    const child = { ...tree("!child-failed:example.test", "Child", false), room: childRoom } as unknown as TreeSpace;
    const parentRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$parent-link",
          getSender: () => "@alice:example.test",
        })),
    };
    const parent = {
      ...tree("!parent-failed:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const trees = new Map([[parent.id, parent], [child.id, child]]);
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? childRoom : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      sendStateEvent: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("parent link failed")),
      redactEvent: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    let caught: unknown;
    try {
      await storage.createSubtree(parent, "Child");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RoomCleanupIncompleteError);
    expect(caught).toMatchObject({ code: "ROOM_CLEANUP_INCOMPLETE", roomId: child.id });
    const cause = (caught as Error).cause as AggregateError;
    expect(cause.errors[0]).toMatchObject({ message: "parent link failed" });
    expect(cause.errors[1]).toMatchObject({ message: "child link rollback could not be verified" });
    expect(client.redactEvent).toHaveBeenCalledWith(parent.id, "$parent-link");
    expect(client.leave).toHaveBeenCalledWith(child.id);
    expect(client.forget).toHaveBeenCalledWith(child.id);
  });

  it("cleans up a new room after native authorization rejects its parent link", async () => {
    const childRoom = { currentState: storageRoomState() };
    const child = { ...tree("!child-forbidden:example.test", "Child", false), room: childRoom } as unknown as TreeSpace;
    const parentRoom = { currentState: storageRoomState() };
    const parent = {
      ...tree("!parent-forbidden:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const trees = new Map([[parent.id, parent], [child.id, child]]);
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@viewer:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? childRoom : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      sendStateEvent: vi.fn().mockRejectedValue(new MatrixError({ errcode: "M_FORBIDDEN" }, 403)),
      redactEvent: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    await expect(storage.createSubtree(parent, "Child")).rejects.toMatchObject({
      errcode: "M_FORBIDDEN",
      httpStatus: 403,
    });
    expect(client.redactEvent).not.toHaveBeenCalled();
    expect(client.leave).toHaveBeenCalledWith(child.id);
    expect(client.forget).toHaveBeenCalledWith(child.id);
  });

  it("redacts a parent link committed before an ambiguous send failure", async () => {
    const child = tree("!child-ambiguous:example.test", "Child", false);
    const parentRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$ambiguous-parent-link",
          getSender: () => "@alice:example.test",
        })),
    };
    const parent = {
      ...tree("!parent-ambiguous:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const trees = new Map([[parent.id, parent], [child.id, child]]);
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? child.room : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      // The server may have accepted this event even though the client saw a
      // transport failure and received no event_id.
      sendStateEvent: vi.fn().mockRejectedValue(new Error("ambiguous parent link failure")),
      redactEvent: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    await expect(storage.createSubtree(parent, "Child")).rejects.toThrow(
      "ambiguous parent link failure",
    );
    expect(client.http.authedRequest).toHaveBeenCalledWith(
      "GET",
      `/rooms/${encodeURIComponent(parent.id)}/state`,
      undefined,
      undefined,
      expect.any(Object),
    );
    expect(client.redactEvent).toHaveBeenCalledWith(parent.id, "$ambiguous-parent-link");
    expect(client.leave).toHaveBeenCalledWith(child.id);
    expect(client.forget).toHaveBeenCalledWith(child.id);
  });

  it("does not redact another actor's replacement relation during compensation", async () => {
    const child = tree("!child-foreign-link:example.test", "Child", false);
    const parentRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$foreign-parent-link",
          getSender: () => "@mallory:example.test",
        })),
    };
    const parent = {
      ...tree("!parent-foreign-link:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? child.room : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => (roomId === parent.id ? parent : child)),
      sendStateEvent: vi.fn().mockRejectedValue(new Error("ambiguous parent link failure")),
      redactEvent: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    let caught: unknown;
    try {
      await storage.createSubtree(parent, "Child");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      name: "RoomCleanupIncompleteError",
      code: "ROOM_CLEANUP_INCOMPLETE",
      roomId: child.id,
    });
    expect(client.redactEvent).not.toHaveBeenCalled();
    expect(client.leave).toHaveBeenCalledWith(child.id);
    expect(client.forget).toHaveBeenCalledWith(child.id);
  });

  it("rolls back a child-side parent link committed before an ambiguous send failure", async () => {
    const child = tree("!child-side-ambiguous:example.test", "Child", false);
    const parentRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$parent-side-link",
          getSender: () => "@alice:example.test",
        })),
    };
    const childRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$child-side-link",
          getSender: () => "@alice:example.test",
        })),
    };
    const parent = {
      ...tree("!parent-child-side:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const trees = new Map([[parent.id, parent], [child.id, child]]);
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? childRoom : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      sendStateEvent: vi.fn()
        .mockResolvedValueOnce({ event_id: "$parent-response-link" })
        .mockRejectedValueOnce(new Error("ambiguous child link failure")),
      redactEvent: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    await expect(storage.createSubtree(parent, "Child")).rejects.toThrow(
      "ambiguous child link failure",
    );
    expect(client.redactEvent).toHaveBeenCalledWith(parent.id, "$parent-response-link");
    expect(client.redactEvent).toHaveBeenCalledWith(child.id, "$child-side-link");
    expect(client.leave).toHaveBeenCalledWith(child.id);
    expect(client.forget).toHaveBeenCalledWith(child.id);
  });

  it("reports incomplete cleanup when child-side redaction leaves a live parent link", async () => {
    const child = tree("!child-side-stale:example.test", "Child", false);
    const parentRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$parent-link",
          getContent: () => ({}),
        })),
    };
    const childRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$child-link",
          getContent: () => ({ via: ["example.test"] }),
        })),
    };
    const parent = {
      ...tree("!parent-child-side-stale:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const trees = new Map([[parent.id, parent], [child.id, child]]);
    let refreshCount = 0;
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? childRoom : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => trees.get(roomId) ?? null),
      sendStateEvent: vi.fn()
        .mockResolvedValueOnce({ event_id: "$parent-link" })
        .mockResolvedValueOnce({ event_id: "$child-link" }),
      redactEvent: vi.fn().mockResolvedValue(undefined),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: {
        authedRequest: vi.fn(async () => {
          refreshCount += 1;
          if (refreshCount === 3) throw new Error("post-link refresh failed");
          return [];
        }),
      },
    };
    const storage = storageForTest(client);

    let caught: unknown;
    try {
      await storage.createSubtree(parent, "Child");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      name: "RoomCleanupIncompleteError",
      code: "ROOM_CLEANUP_INCOMPLETE",
      roomId: child.id,
    });
    expect(client.redactEvent).toHaveBeenCalledWith(child.id, "$child-link");
    expect(client.leave).toHaveBeenCalledWith(child.id);
    expect(client.forget).toHaveBeenCalledWith(child.id);
  });

  it("wraps a failed room cleanup with the original and cleanup errors", async () => {
    const childRoom = { currentState: storageRoomState() };
    const child = { ...tree("!child-redact-failed:example.test", "Child", false), room: childRoom } as unknown as TreeSpace;
    const parentRoom = {
      currentState: storageRoomState(() => ({
          getId: () => "$parent-link",
          getSender: () => "@alice:example.test",
        })),
    };
    const parent = {
      ...tree("!parent-redact-failed:example.test", "Parent", true),
      getDirectories: () => [],
      room: parentRoom,
    } as unknown as TreeSpace;
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getUserId: () => "@alice:example.test",
      getDomain: () => "example.test",
      getRooms: () => [{ roomId: parent.id }, { roomId: child.id }],
      getRoom: (roomId: string) => (roomId === parent.id ? parentRoom : roomId === child.id ? childRoom : null),
      createRoom: vi.fn(async () => ({ room_id: child.id })),
      unstableGetFileTreeSpace: vi.fn((roomId: string) => (roomId === parent.id ? parent : child)),
      sendStateEvent: vi.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(new Error("parent link failed")),
      redactEvent: vi.fn().mockRejectedValue(new Error("redaction failed")),
      leave: vi.fn().mockResolvedValue(undefined),
      forget: vi.fn().mockResolvedValue(undefined),
      http: { authedRequest: vi.fn(async () => []) },
    };
    const storage = storageForTest(client);

    let caught: unknown;
    try {
      await storage.createSubtree(parent, "Child");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(RoomCleanupIncompleteError);
    expect(caught).toMatchObject({ code: "ROOM_CLEANUP_INCOMPLETE", roomId: child.id });
    const cause = (caught as Error).cause as AggregateError;
    expect(cause.errors[0]).toMatchObject({ message: "parent link failed" });
    expect(cause.errors[1]).toBeInstanceOf(AggregateError);
    expect((cause.errors[1] as AggregateError).errors.map(String)).toContain("Error: redaction failed");
  });

  it.each(["leave", "forget"] as const)("surfaces %s cleanup failures", async (failedStep) => {
    const client = {
      getCrypto: () => ({ setDeviceIsolationMode: vi.fn() }),
      getRoom: vi.fn(() => ({ getMyMembership: () => "join" })),
      leave: vi.fn(async () => {
        if (failedStep === "leave") throw new Error("leave failed");
      }),
      forget: vi.fn(async () => {
        if (failedStep === "forget") throw new Error("forget failed");
      }),
    };
    const storage = storageForTest(client) as unknown as {
      cleanupCreatedRoom: (roomId: string) => Promise<void>;
    };

    await expect(storage.cleanupCreatedRoom("!created-cleanup-failed:example.test")).rejects.toMatchObject({
      name: "RoomCleanupIncompleteError",
      roomId: "!created-cleanup-failed:example.test",
    });
  });
});
