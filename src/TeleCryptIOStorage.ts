import {
  ClientEvent,
  createClient,
  EventType,
  MatrixClient,
  MatrixError,
  MatrixEvent,
  MsgType,
  Preset,
  Room,
  RoomCreateTypeField,
  SyncState,
} from "matrix-js-sdk";
import {
  EventShieldReason,
  OnlySignedDevicesIsolationMode,
} from "matrix-js-sdk/lib/crypto-api/index.js";
import { Method } from "matrix-js-sdk/lib/http-api/method.js";
import { ClientPrefix } from "matrix-js-sdk/lib/http-api/prefix.js";
import { decryptAttachment, encryptAttachment } from "matrix-encrypt-attachment";
import type { CryptoCallbacks } from "matrix-js-sdk/lib/crypto-api/index.js";
import type { TokenRefreshFunction } from "matrix-js-sdk/lib/http-api/index.js";
import {
  MAX_MEDIA_FILE_BYTES,
  validateCanonicalMatrixUserId,
  validateMatrixDeviceId,
  validateMatrixEventId,
  validateMatrixRoomId,
} from "./core/constants.js";
import { sanitizeDiagnosticError, sanitizeDiagnosticText } from "./core/diagnostics.js";
import {
  FileTooLargeError,
  MutationOutcomeUnknownError,
  RoomCreationAmbiguousError,
  StorageError,
  UndecryptableFileError,
  UploadPartialError,
} from "./core/errors.js";
import {
  cancelResponseBody,
  partialResponseBody,
  raceWithAbort,
  readMediaResponseBody,
  readResponseBody,
  ResponseBodyReadError,
} from "./core/http.js";
import { ConditionTimeoutError, waitForCondition } from "./core/poll.js";
import {
  isStorageVaultRoom,
  isValidPath,
  STORAGE_ROOM_ENCRYPTION_ALGORITHM,
  VAULT_ENABLED_KEY,
  VAULT_PURPOSE_KEY,
  VAULT_PURPOSE_TYPE,
  validateName,
  validatePath,
} from "./core/validation.js";
import { DecryptionKeySafe, type KeySafePersistenceOptions } from "./key-safe.js";
import { deleteOwnedMedia, redactFile } from "./media.js";

export interface UploadReceipt {
  treeId: string;
  mediaId: string;
  fileId?: string;
  metadataEventId?: string;
  transactionId?: string;
}

export type UploadReceiptWriter = (receipt: UploadReceipt | null) => void | Promise<void>;

export interface VaultFileEntry {
  id: string;
  roomId: string;
  sender: string;
  path: string;
  mimetype: string;
  size: number | null;
  file: Record<string, unknown>;
  createdTs: number | null;
  updatedTs: number | null;
  replacementIds: string[];
}

export interface CreateTeleCryptIOStorageOptions {
  baseUrl: string;
  serverName: string;
  userId: string;
  accessToken: string;
  deviceId: string;
  persistentCryptoStore?: boolean;
  cryptoDatabasePrefix?: string;
  onKeySafeStateChanged?: () => Promise<void>;
  initialSyncLimit?: number;
  startClient?: boolean;
  syncTimeoutMs?: number;
  initTimeoutMs?: number;
  onProgress?: (message: string) => void;
  signal?: AbortSignal;
  cryptoCallbacks?: CryptoCallbacks;
}

export interface CreateFromOidcOptions extends CreateTeleCryptIOStorageOptions {
  refreshToken?: string;
  tokenRefreshFunction?: TokenRefreshFunction;
}

export interface MatrixRequestOptions {
  signal?: AbortSignal;
  metadataEventId?: string;
  timeoutMs?: number;
  localTimeoutMs?: number;
  abortSignal?: AbortSignal;
}

const MATRIX_HTTP_TIMEOUT_MS = 30_000;
const MEDIA_TIMEOUT_MS = 30_000;
const RECOVERY_CRYPTO_TIMEOUT_MS = 60_000;
const ROOM_SYNC_TIMEOUT_MS = 15_000;

const mutationQueues = new WeakMap<MatrixClient, Promise<void>>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cloneCryptoCallbacks(callbacks?: CryptoCallbacks): CryptoCallbacks {
  return callbacks ? { ...callbacks } : {};
}

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function validateHomeserverUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("invalid Matrix homeserver URL");
  }
  const allowedProtocol = u.protocol === "https:" || (u.protocol === "http:" && isLoopbackHost(u.hostname));
  if (!allowedProtocol || u.username !== "" || u.password !== "") {
    throw new Error("invalid Matrix homeserver URL");
  }
  return u;
}

function validateMatrixToken(token: unknown): asserts token is string {
  if (typeof token !== "string" || token.length === 0 || /[\s\u0000-\u001f\u007f]/u.test(token)) {
    throw new Error("invalid Matrix access token");
  }
}

const MIME_TYPE_RE = /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(?:;[ \t]*[^\r\n\u0000-\u001f\u007f]+)*$/u;

function isValidMimetype(mimetype: string): boolean {
  return mimetype.length > 0 && MIME_TYPE_RE.test(mimetype);
}

function validateMimetype(mimetype: string): void {
  if (!isValidMimetype(mimetype)) {
    throw new StorageError("invalid MIME type");
  }
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function extractPathFromContent(content: Record<string, unknown>): string | null {
  const raw =
    typeof content["io.telecrypt.path"] === "string"
      ? content["io.telecrypt.path"]
      : typeof content.filename === "string"
        ? content.filename
        : typeof content.body === "string"
          ? content.body
          : null;
  if (!raw || !isValidPath(raw)) return null;
  return raw;
}

export function withMatrixMutationAbort<T>(
  operation: () => Promise<T>,
  signal?: AbortSignal,
  operationName = "Matrix mutation",
): Promise<T> {
  if (!signal) return operation();
  if (signal.aborted) return Promise.reject(new StorageError("operation cancelled"));
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let cancelled = false;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = (): void => {
      cancelled = true;
    };
    signal.addEventListener("abort", onAbort, { once: true });
    let pending: Promise<T>;
    try {
      pending = operation();
    } catch (error) {
      finish(() => reject(cancelled ? new MutationOutcomeUnknownError(operationName, { cause: error }) : error));
      return;
    }
    pending.then(
      (value) => finish(() => (cancelled ? reject(new MutationOutcomeUnknownError(operationName)) : resolve(value))),
      (error: unknown) => finish(() => reject(cancelled ? new MutationOutcomeUnknownError(operationName, { cause: error }) : error)),
    );
  });
}

export function withTreeMutation<T>(
  client: MatrixClient,
  operation: (signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (signal?.aborted) return Promise.reject(new StorageError("operation cancelled"));
  const previous = mutationQueues.get(client) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  mutationQueues.set(client, previous.catch(() => undefined).then(() => gate));
  return previous
    .catch(() => undefined)
    .then(async () => {
      if (signal?.aborted) throw new StorageError("operation cancelled");
      try {
        return await operation(signal);
      } finally {
        release();
      }
    });
}

export function boundedMatrixFetch(fetchFn: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const response = await fetchFn(input, init);
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const body = await readResponseBody(response, signal);
    if (!response.body) return response;
    if (response.status === 204 || response.status === 205 || response.status === 304) {
      if (body.bytes.byteLength !== 0) {
        throw new Error("Matrix response body is invalid for a bodyless status");
      }
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
    return new Response(body.bytes, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }) as typeof fetch;
}

/**
 * Pure single-encrypted-room-per-vault Matrix storage client.
 * Wire-compatible 1-to-1 with TeleCrypt's standalone pure-Rust CLI.
 */
export class TeleCryptIOStorage {
  readonly keySafe: DecryptionKeySafe;
  private syncStarted = false;
  private readonly initialSyncLimit: number;
  private readonly syncTimeoutMs: number;

  constructor(
    private readonly client: MatrixClient,
    keySafeOptions: KeySafePersistenceOptions = {},
    syncOptions: { initialSyncLimit?: number; syncTimeoutMs?: number } = {},
  ) {
    this.initialSyncLimit = syncOptions.initialSyncLimit ?? 10;
    this.syncTimeoutMs = syncOptions.syncTimeoutMs ?? 15_000;
    const crypto = client.getCrypto();
    if (!crypto) {
      throw new StorageError("encryption is not initialized");
    }
    crypto.setDeviceIsolationMode(new OnlySignedDevicesIsolationMode());
    this.keySafe = new DecryptionKeySafe(
      client,
      (key, fn, signal) => this.withSecretStorageKey(key, fn, signal),
      keySafeOptions,
      (signal) => this.startSync(signal),
    );
  }

  getClient(): MatrixClient {
    return this.client;
  }

  static async create(opts: CreateTeleCryptIOStorageOptions): Promise<TeleCryptIOStorage> {
    const baseUrl = validateHomeserverUrl(opts.baseUrl).toString();
    validateCanonicalMatrixUserId(opts.userId, opts.serverName);
    validateMatrixDeviceId(opts.deviceId);
    validateMatrixToken(opts.accessToken);
    if (opts.signal?.aborted) throw new Error("storage bootstrap cancelled");
    const client = createClient({
      baseUrl,
      userId: opts.userId,
      accessToken: opts.accessToken,
      deviceId: opts.deviceId,
      fetchFn: boundedMatrixFetch(globalThis.fetch.bind(globalThis)),
      cryptoCallbacks: cloneCryptoCallbacks(opts.cryptoCallbacks),
    });
    return TeleCryptIOStorage.bootstrap(client, opts);
  }

  static async createFromOidc(opts: CreateFromOidcOptions): Promise<TeleCryptIOStorage> {
    const baseUrl = validateHomeserverUrl(opts.baseUrl).toString();
    validateCanonicalMatrixUserId(opts.userId, opts.serverName);
    validateMatrixDeviceId(opts.deviceId);
    validateMatrixToken(opts.accessToken);
    if (opts.refreshToken !== undefined) validateMatrixToken(opts.refreshToken);
    if (opts.signal?.aborted) throw new Error("storage bootstrap cancelled");
    const client = createClient({
      baseUrl,
      userId: opts.userId,
      accessToken: opts.accessToken,
      deviceId: opts.deviceId,
      refreshToken: opts.refreshToken,
      tokenRefreshFunction:
        opts.refreshToken && opts.tokenRefreshFunction ? opts.tokenRefreshFunction : undefined,
      fetchFn: boundedMatrixFetch(globalThis.fetch.bind(globalThis)),
      cryptoCallbacks: cloneCryptoCallbacks(opts.cryptoCallbacks),
    });
    return TeleCryptIOStorage.bootstrap(client, opts);
  }

  private static async bootstrap(
    client: MatrixClient,
    opts: CreateTeleCryptIOStorageOptions,
  ): Promise<TeleCryptIOStorage> {
    const progress = opts.onProgress ?? (() => {});
    const persistent = opts.persistentCryptoStore ?? true;
    let syncOwnsCleanup = false;
    try {
      progress("Loading encryption engine (WASM)…");
      await TeleCryptIOStorage.withTimeout(
        client.initRustCrypto({
          useIndexedDB: persistent,
          cryptoDatabasePrefix:
            opts.cryptoDatabasePrefix ?? `telecrypt-io-storage::${opts.userId}::${opts.deviceId}`,
        }),
        opts.initTimeoutMs ?? 60_000,
        "crypto init",
        opts.signal,
      );
      progress("Encryption ready — opening secure store…");
      const storage = new TeleCryptIOStorage(client, opts, opts);
      if (opts.startClient === false) {
        const crypto = client.getCrypto();
        if (crypto) {
          await TeleCryptIOStorage.withTimeout(
            crypto.checkKeyBackupAndEnable(),
            opts.syncTimeoutMs ?? 15_000,
            "crypto backup check",
            opts.signal,
          );
        }
      } else {
        syncOwnsCleanup = true;
        await storage.startSync(opts.signal);
      }
      return storage;
    } catch (error) {
      if (!syncOwnsCleanup) {
        try {
          client.stopClient();
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "storage bootstrap and client cleanup failed", {
            cause: error,
          });
        }
      }
      throw error;
    }
  }

  async startSync(signal?: AbortSignal): Promise<void> {
    if (this.syncStarted) return;
    if (signal?.aborted) throw new Error("storage bootstrap cancelled");
    this.syncStarted = true;
    try {
      await TeleCryptIOStorage.withTimeout(
        Promise.resolve().then(() => this.client.startClient({ initialSyncLimit: this.initialSyncLimit })),
        this.syncTimeoutMs,
        "client start",
        signal,
      );
      await TeleCryptIOStorage.waitForFirstSync(this.client, this.syncTimeoutMs, signal);
    } catch (error) {
      this.syncStarted = false;
      this.client.stopClient();
      throw error;
    }
  }

  private static withTimeout<T>(
    promise: Promise<T>,
    ms: number,
    label: string,
    signal?: AbortSignal,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onAbort = () => finish(() => reject(new Error("storage bootstrap cancelled")));
      const timer = setTimeout(() => finish(() => reject(new Error(`${label} timeout after ${ms}ms`))), ms);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      promise.then(
        (v) => finish(() => resolve(v)),
        (e) => finish(() => reject(e)),
      );
    });
  }

  private static waitForFirstSync(client: MatrixClient, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const ready = (state: SyncState | null) => state === SyncState.Prepared || state === SyncState.Syncing;
    if (ready(client.getSyncState())) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.removeListener(ClientEvent.Sync, onSync);
        signal?.removeEventListener("abort", onAbort);
        fn();
      };
      const onSync = (state: SyncState) => {
        if (ready(state)) finish(() => resolve());
      };
      const onAbort = () => finish(() => reject(new Error("storage bootstrap cancelled")));
      const timer = setTimeout(() => finish(() => reject(new Error("sync timeout"))), timeoutMs);
      client.on(ClientEvent.Sync, onSync);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private async withSecretStorageKey<T>(
    privateKey: Uint8Array<ArrayBuffer>,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const crypto = this.client.getCrypto();
    if (!crypto) throw new StorageError("encryption is not initialized");
    const status = await TeleCryptIOStorage.withTimeout(
      crypto.getSecretStorageStatus(),
      RECOVERY_CRYPTO_TIMEOUT_MS,
      "secret-storage status",
      signal,
    );
    let selectedKeyId = status?.defaultKeyId ?? undefined;
    const callbacks = this.client.cryptoCallbacks;
    const prevGet = callbacks.getSecretStorageKey;
    const prevCache = callbacks.cacheSecretStorageKey;
    callbacks.getSecretStorageKey = async ({ keys }) => {
      const ids = Object.keys(keys);
      if (ids.length === 0) return null;
      if (selectedKeyId === undefined) {
        if (ids.length !== 1) return null;
        selectedKeyId = ids[0];
      }
      if (!Object.prototype.hasOwnProperty.call(keys, selectedKeyId)) return null;
      return [selectedKeyId, privateKey] as [string, Uint8Array<ArrayBuffer>];
    };
    callbacks.cacheSecretStorageKey = () => {};
    try {
      return await fn();
    } finally {
      callbacks.getSecretStorageKey = prevGet;
      callbacks.cacheSecretStorageKey = prevCache;
    }
  }

  getVaultRoom(vaultId: string): Room | null {
    const room = this.client.getRoom(vaultId);
    if (!room || room.getMyMembership() !== "join" || !isStorageVaultRoom(room)) return null;
    return room;
  }

  listVaultRooms(): Room[] {
    return this.client
      .getRooms()
      .filter((room) => room.getMyMembership() === "join" && isStorageVaultRoom(room))
      .sort((a, b) => a.roomId.localeCompare(b.roomId));
  }

  listInvitedVaultRooms(): Room[] {
    return this.client
      .getRooms()
      .filter((room) => room.getMyMembership() === "invite" && isStorageVaultRoom(room))
      .sort((a, b) => a.roomId.localeCompare(b.roomId));
  }

  async refreshRoomState(roomId: string, options?: MatrixRequestOptions): Promise<void> {
    const room = this.client.getRoom(roomId);
    if (!room) throw new StorageError("vault room is not visible on this device");
    if (!this.client.http || typeof this.client.http.authedRequest !== "function") {
      throw new StorageError("Matrix HTTP transport unavailable");
    }
    const stateEvents = await this.client.http.authedRequest<unknown>(
      Method.Get,
      `/rooms/${encodeURIComponent(roomId)}/state`,
      undefined,
      undefined,
      {
        prefix: ClientPrefix.V3,
        localTimeoutMs: options?.timeoutMs ?? options?.localTimeoutMs ?? MATRIX_HTTP_TIMEOUT_MS,
        abortSignal: options?.signal ?? options?.abortSignal,
      },
    );
    if (!Array.isArray(stateEvents)) {
      throw new StorageError("invalid Matrix room state response");
    }
    const seenTuples = new Set<string>();
    const refreshed: MatrixEvent[] = [];
    for (const raw of stateEvents) {
      if (
        !isRecord(raw) ||
        typeof raw.type !== "string" ||
        typeof raw.state_key !== "string" ||
        !isRecord(raw.content)
      ) {
        throw new StorageError("invalid Matrix room state response");
      }
      seenTuples.add(`${raw.type}\0${raw.state_key}`);
      refreshed.push(new MatrixEvent({ room_id: roomId, ...raw } as never));
    }
    const existing = (room.currentState as { events?: Map<string, Map<string, MatrixEvent>> }).events;
    if (existing instanceof Map) {
      for (const [type, byKey] of existing.entries()) {
        if (!(byKey instanceof Map)) continue;
        for (const stateKey of byKey.keys()) {
          if (!seenTuples.has(`${type}\0${stateKey}`)) {
            refreshed.push(
              new MatrixEvent({
                room_id: roomId,
                type,
                state_key: stateKey,
                content: {},
              } as never),
            );
          }
        }
      }
    }
    if (typeof room.currentState.setStateEvents === "function") {
      room.currentState.setStateEvents(refreshed);
    }
  }

  async getRoomMembership(roomId: string, userId = this.client.getUserId(), options?: MatrixRequestOptions): Promise<string | null> {
    if (!userId) return null;
    const body = await this.client.http.authedRequest<{ chunk?: Array<{ state_key?: string; content?: { membership?: string } }> }>(
      Method.Get,
      `/rooms/${encodeURIComponent(roomId)}/members`,
      undefined,
      undefined,
      {
        prefix: ClientPrefix.V3,
        localTimeoutMs: options?.timeoutMs ?? options?.localTimeoutMs ?? MATRIX_HTTP_TIMEOUT_MS,
        abortSignal: options?.signal ?? options?.abortSignal,
      },
    );
    const entry = (body?.chunk ?? []).find((e) => e.state_key === userId);
    return entry?.content?.membership ?? null;
  }

  /** Creates a single encrypted Matrix vault room matching rust-cli vault::create_content 1-to-1. */
  async createVaultRoom(name: string, signal?: AbortSignal): Promise<{ id: string; name: string }> {
    validateName(name, "vault name");
    return withTreeMutation(this.client, async (s) => {
      const payload = {
        name,
        visibility: "private",
        preset: Preset.PrivateChat,
        creation_content: { [RoomCreateTypeField]: VAULT_PURPOSE_KEY },
        initial_state: [
          {
            type: EventType.RoomEncryption,
            state_key: "",
            content: { algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM },
          },
          {
            type: VAULT_PURPOSE_TYPE,
            state_key: VAULT_PURPOSE_KEY,
            content: { [VAULT_ENABLED_KEY]: true },
          },
        ],
        power_level_content_override: {
          users_default: 0,
          events_default: 50,
          state_default: 100,
          invite: 100,
          kick: 100,
          ban: 100,
          redact: 50,
          events: {
            "m.room.message": 50,
            "m.room.encrypted": 50,
            "m.room.redaction": 50,
          },
        },
      };
      let response: { room_id?: unknown };
      try {
        response = await this.client.http.authedRequest<{ room_id?: unknown }>(
          Method.Post,
          "/createRoom",
          undefined,
          payload,
          { prefix: ClientPrefix.V3, abortSignal: s, localTimeoutMs: MATRIX_HTTP_TIMEOUT_MS },
        );
      } catch (error) {
        if (error instanceof MatrixError && error.errcode === "M_FORBIDDEN") throw error;
        throw new RoomCreationAmbiguousError("create vault", error);
      }
      let roomId: string;
      try {
        roomId = validateMatrixRoomId(response?.room_id, "room creation response");
      } catch (error) {
        throw new RoomCreationAmbiguousError("create vault", error);
      }
      await waitForCondition(() => this.getVaultRoom(roomId), {
        timeoutMs: ROOM_SYNC_TIMEOUT_MS,
        signal: s,
      });
      return { id: roomId, name };
    }, signal);
  }

  /** Lists active encrypted files in a vault by folding room history oldest-to-newest (matching rust-cli files.rs). */
  async listVaultFiles(vaultId: string, signal?: AbortSignal): Promise<VaultFileEntry[]> {
    validateMatrixRoomId(vaultId, "vault ID");
    const room = this.getVaultRoom(vaultId);
    if (!room) throw new StorageError("vault not found");

    const rawEvents: Array<Record<string, unknown>> = [];
    let fromToken: string | undefined;
    for (;;) {
      if (signal?.aborted) throw new StorageError("operation cancelled");
      const query: Record<string, string> = { dir: "f", limit: "200" };
      if (fromToken) query.from = fromToken;
      const page = await this.client.http.authedRequest<{
        chunk?: Array<Record<string, unknown>>;
        end?: string;
      }>(Method.Get, `/rooms/${encodeURIComponent(vaultId)}/messages`, query, undefined, {
        prefix: ClientPrefix.V3,
        abortSignal: signal,
        localTimeoutMs: MATRIX_HTTP_TIMEOUT_MS,
      });
      const chunk = Array.isArray(page?.chunk) ? page.chunk : [];
      rawEvents.push(...chunk);
      if (!page?.end || chunk.length === 0 || page.end === fromToken) break;
      fromToken = page.end;
    }

    const redacted = new Set<string>();
    const decrypted: MatrixEvent[] = [];
    const mapper = this.client.getEventMapper();
    const crypto = this.client.getCrypto();

    for (const raw of rawEvents) {
      const eventId = typeof raw.event_id === "string" ? raw.event_id : undefined;
      if (isRecord(raw.unsigned) && isRecord(raw.unsigned.redacted_because) && eventId) {
        redacted.add(eventId);
      }
      if (raw.type === EventType.RoomRedaction) {
        const target =
          typeof raw.redacts === "string"
            ? raw.redacts
            : isRecord(raw.content) && typeof raw.content.redacts === "string"
              ? raw.content.redacts
              : undefined;
        if (target) redacted.add(target);
        continue;
      }
      if (raw.type !== EventType.RoomMessageEncrypted) continue;
      const ev = mapper(raw as never);
      await this.client.decryptEventIfNeeded(ev);
      if (ev.isDecryptionFailure() || ev.isRedacted()) continue;
      if (crypto) {
        const encInfo = await crypto.getEncryptionInfoForEvent(ev);
        if (encInfo?.shieldReason === EventShieldReason.MISMATCHED_SENDER) continue;
      }
      decrypted.push(ev);
    }

    const entries = new Map<string, VaultFileEntry>();
    for (const ev of decrypted) {
      const eventId = ev.getId();
      const sender = ev.getSender();
      if (!eventId || !sender || redacted.has(eventId)) continue;
      if (ev.getType() !== EventType.RoomMessage) continue;
      const content = ev.getContent();
      if (!isRecord(content)) continue;

      const relates = isRecord(content["m.relates_to"]) ? content["m.relates_to"] : undefined;
      if (relates?.rel_type === "m.replace") {
        const targetId = typeof relates.event_id === "string" ? relates.event_id : undefined;
        const next = isRecord(content["m.new_content"]) ? content["m.new_content"] : undefined;
        if (!targetId || !next || next.msgtype !== MsgType.File) continue;
        const orig = entries.get(targetId);
        if (!orig || orig.sender !== sender) continue;
        if (!isRecord(next.file) || canonicalJson(next.file) !== canonicalJson(orig.file)) continue;
        const nextPath = extractPathFromContent(next);
        if (!nextPath) continue;
        orig.path = nextPath;
        orig.updatedTs = ev.getTs() || orig.updatedTs;
        orig.replacementIds.push(eventId);
        continue;
      }

      if (content.msgtype !== MsgType.File || !isRecord(content.file) || typeof content.file.url !== "string") {
        continue;
      }
      const path = extractPathFromContent(content);
      if (!path) continue;
      const info = isRecord(content.info) ? content.info : undefined;
      const mimetype = typeof info?.mimetype === "string" ? info.mimetype : "application/octet-stream";
      const size = typeof info?.size === "number" && Number.isSafeInteger(info.size) && info.size >= 0 ? info.size : null;
      const ts = ev.getTs() || null;
      entries.set(eventId, {
        id: eventId,
        roomId: vaultId,
        sender,
        path,
        mimetype,
        size,
        file: content.file,
        createdTs: ts,
        updatedTs: ts,
        replacementIds: [],
      });
    }

    return [...entries.values()]
      .filter((entry) => !redacted.has(entry.id))
      .sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id));
  }

  /** Pre-allocates media, uploads encrypted bytes, refreshes room membership, and sends encrypted m.file event. */
  async uploadVaultFile(
    vaultId: string,
    path: string,
    data: ArrayBuffer,
    mimetype: string,
    signal?: AbortSignal,
    onReceipt?: UploadReceiptWriter,
  ): Promise<{ eventId: string; receipt: UploadReceipt }> {
    if (signal?.aborted) throw new StorageError("operation cancelled");
    validateMatrixRoomId(vaultId, "vault ID");
    validatePath(path, "file path");
    validateMimetype(mimetype);
    if (data.byteLength > MAX_MEDIA_FILE_BYTES) throw new FileTooLargeError();

    const encrypted = await encryptAttachment(data);
    if (signal?.aborted) throw new StorageError("operation cancelled");

    return withTreeMutation(this.client, async (s) => {
      await this.refreshRoomState(vaultId, { signal: s });
      if (!this.getVaultRoom(vaultId)) throw new StorageError("vault not found");

      const allocated = await this.client.http.authedRequest<{ content_uri?: string }>(
        Method.Post,
        "/create",
        undefined,
        {},
        { prefix: "/_matrix/media/v1", abortSignal: s, localTimeoutMs: MEDIA_TIMEOUT_MS },
      );
      const rawUri = allocated?.content_uri;
      const mxcMatch = typeof rawUri === "string" ? /^mxc:\/\/([^/]+)\/([A-Za-z]{24})$/u.exec(rawUri) : null;
      if (!mxcMatch || typeof rawUri !== "string") throw new StorageError("media preallocation returned invalid content URI");
      const mediaUri: string = rawUri;

      const txnId = this.client.makeTxnId();
      const receipt: UploadReceipt = { treeId: vaultId, mediaId: mediaUri, transactionId: txnId };
      await onReceipt?.(receipt);

      const uploadUrl = new URL(
        `/_matrix/media/v3/upload/${encodeURIComponent(mxcMatch[1])}/${encodeURIComponent(mxcMatch[2])}`,
        this.client.getHomeserverUrl(),
      );
      let token = this.client.getAccessToken();
      validateMatrixToken(token);
      let putRes: Response;
      let retriedAuth = false;
      while (true) {
        try {
          putRes = await fetch(uploadUrl, {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/octet-stream",
            },
            body: new Uint8Array(encrypted.data),
            redirect: "manual",
            signal: s,
          });
        } catch (error) {
          throw new UploadPartialError("incomplete", receipt, error);
        }
        if (putRes.ok) break;
        const errBody = await putRes.text().catch(() => "");
        if (putRes.status === 401 && !retriedAuth) {
          let expired = false;
          try {
            const parsed = JSON.parse(errBody) as { errcode?: unknown };
            expired = parsed?.errcode === "M_UNKNOWN_TOKEN";
          } catch {
            expired = false;
          }
          if (expired) {
            retriedAuth = true;
            await this.client.whoami();
            if (s?.aborted) throw new StorageError("operation cancelled");
            token = this.client.getAccessToken();
            validateMatrixToken(token);
            continue;
          }
        }
        if (putRes.status >= 400 && putRes.status < 500) {
          await deleteOwnedMedia(this.client, mediaUri).catch(() => undefined);
          await onReceipt?.(null);
          throw new MatrixError({ errcode: putRes.status === 413 ? "M_TOO_LARGE" : "M_UNKNOWN", error: sanitizeDiagnosticText(errBody) || `HTTP ${putRes.status}` }, putRes.status);
        }
        throw new UploadPartialError("incomplete", receipt, new Error(`media upload failed (${putRes.status})`));
      }

      // Refresh membership immediately before encrypting attachment descriptor so removed members are excluded.
      await this.refreshRoomState(vaultId, { signal: s });
      const fileInfo: Record<string, unknown> = {
        ...(encrypted.info as unknown as Record<string, unknown>),
        url: mediaUri,
      };
      const content = {
        msgtype: MsgType.File,
        body: path,
        filename: path,
        "io.telecrypt.path": path,
        info: { mimetype, size: data.byteLength },
        file: fileInfo,
      };

      let sendRes: { event_id?: unknown };
      try {
        sendRes = await withMatrixMutationAbort(
          () => this.client.sendEvent(vaultId, EventType.RoomMessage, content as never, txnId),
          s,
          "file upload",
        );
      } catch (error) {
        throw new UploadPartialError("incomplete", receipt, error);
      }
      const eventId = validateMatrixEventId(sendRes?.event_id, "file upload event ID");
      receipt.fileId = eventId;
      receipt.metadataEventId = eventId;
      await onReceipt?.(receipt);
      return { eventId, receipt };
    }, signal);
  }

  async renameVaultFile(vaultId: string, fileId: string, newPath: string, signal?: AbortSignal): Promise<string> {
    validateMatrixRoomId(vaultId, "vault ID");
    validateMatrixEventId(fileId, "file event ID");
    validatePath(newPath, "file path");
    return withTreeMutation(this.client, async (s) => {
      await this.refreshRoomState(vaultId, { signal: s });
      const files = await this.listVaultFiles(vaultId, s);
      const entry = files.find((f) => f.id === fileId);
      if (!entry) throw new StorageError("file not found");
      if (entry.sender !== this.client.getUserId()) {
        throw new StorageError("only the file uploader can rename this file");
      }
      const nextBody = {
        msgtype: MsgType.File,
        body: newPath,
        filename: newPath,
        "io.telecrypt.path": newPath,
        info: { mimetype: entry.mimetype, ...(entry.size !== null ? { size: entry.size } : {}) },
        file: entry.file,
      };
      const editContent = {
        ...nextBody,
        "m.new_content": nextBody,
        "m.relates_to": { rel_type: "m.replace", event_id: fileId },
      };
      const res = await withMatrixMutationAbort(
        () => this.client.sendEvent(vaultId, EventType.RoomMessage, editContent as never),
        s,
        "rename file",
      );
      return validateMatrixEventId(res?.event_id, "rename file event ID");
    }, signal);
  }

  async cleanupFileUpload(
    vaultId: string,
    mediaId: string,
    fileId?: string,
    options?: MatrixRequestOptions,
  ): Promise<void> {
    const signal = options?.signal ?? options?.abortSignal;
    if (signal?.aborted) throw new StorageError("operation cancelled");
    await deleteOwnedMedia(this.client, mediaId, signal);
    if (fileId) {
      validateMatrixRoomId(vaultId, "vault ID");
      validateMatrixEventId(fileId, "file event ID");
      await withMatrixMutationAbort(() => redactFile(this.client, vaultId, fileId, signal), signal, "cleanup upload");
    }
  }

  async downloadVaultFile(
    entry: VaultFileEntry,
    signal?: AbortSignal,
  ): Promise<{ data: ArrayBuffer; mimetype: string }> {
    if (signal?.aborted) throw new StorageError("operation cancelled");
    if (!isValidMimetype(entry.mimetype)) {
      throw new StorageError("media metadata is invalid");
    }
    if (entry.size !== null) {
      if (!Number.isSafeInteger(entry.size) || entry.size < 0) {
        throw new StorageError("media metadata is invalid");
      }
      if (entry.size > MAX_MEDIA_FILE_BYTES) {
        throw new FileTooLargeError();
      }
    }
    const mxcUrl = entry.file.url;
    if (typeof mxcUrl !== "string" || !mxcUrl.startsWith("mxc://")) {
      throw new StorageError("encrypted file message is invalid or unavailable");
    }

    let accessToken = this.client.getAccessToken();
    validateMatrixToken(accessToken);
    const trustedOrigin = validateHomeserverUrl(this.client.getHomeserverUrl()).origin;
    const downloadUrl = this.client.mxcUrlToHttp(mxcUrl, undefined, undefined, undefined, false, true, true);
    if (!downloadUrl) throw new Error("failed to build media URL");
    let currentUrl = new URL(downloadUrl);
    if (currentUrl.origin !== trustedOrigin || currentUrl.username !== "" || currentUrl.password !== "") {
      throw new Error("media download failed: untrusted origin");
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), MEDIA_TIMEOUT_MS);
    const onAbort = () => controller.abort(signal?.reason);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });

    const deadlineError = (): Error =>
      signal?.aborted ? new StorageError("operation cancelled") : new Error("media download timed out");

    let ciphertext: ArrayBuffer;
    let retriedAuth = false;
    let redirects = 0;
    try {
      for (;;) {
        const res = await raceWithAbort(
          fetch(currentUrl, {
            redirect: "manual",
            signal: controller.signal,
            headers: { Authorization: `Bearer ${accessToken}` },
          }),
          controller.signal,
          deadlineError,
        );
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          const location = res.headers.get("location");
          cancelResponseBody(res);
          if (!location) throw new Error("media download failed: redirect missing location");
          const next = new URL(location, currentUrl);
          if (next.origin !== trustedOrigin || next.username !== "" || next.password !== "") {
            throw new Error("media download failed", { cause: new Error("media download redirect crossed origin") });
          }
          if (++redirects > 5) {
            throw new Error("media download failed", { cause: new Error("media download exceeded redirect limit") });
          }
          currentUrl = next;
          continue;
        }
        if (!res.ok) {
          const body = await readResponseBody(res, controller.signal).catch((e) => {
            if (e instanceof ResponseBodyReadError) {
              throw new Error(sanitizeDiagnosticText(new TextDecoder().decode(partialResponseBody(e))) || `media download failed: ${res.status}`);
            }
            throw e;
          });
          const text = new TextDecoder().decode(body.bytes);
          if (res.status === 401 && !retriedAuth) {
            let expired = false;
            try {
              const parsed = JSON.parse(text) as { errcode?: unknown };
              expired = parsed?.errcode === "M_UNKNOWN_TOKEN";
            } catch {
              expired = false;
            }
            if (expired) {
              retriedAuth = true;
              await raceWithAbort(this.client.whoami(), controller.signal, deadlineError);
              if (signal?.aborted) throw new StorageError("operation cancelled");
              accessToken = this.client.getAccessToken();
              validateMatrixToken(accessToken);
              continue;
            }
          }
          throw new Error(`media download failed: ${res.status}${text ? `: ${sanitizeDiagnosticText(text)}` : ""}`);
        }
        if (!res.body) {
          throw new Error("media download failed: empty response body");
        }
        const body = await readMediaResponseBody(res, MAX_MEDIA_FILE_BYTES, controller.signal);
        ciphertext = body.bytes.buffer;
        break;
      }
    } catch (error) {
      if (signal?.aborted) throw new StorageError("operation cancelled", { cause: sanitizeDiagnosticError(error) });
      if (error instanceof FileTooLargeError) throw error;
      throw error instanceof Error ? error : new Error("media download failed");
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
    }

    let plaintext: ArrayBuffer;
    try {
      plaintext = await decryptAttachment(ciphertext, entry.file as never);
    } catch (error) {
      throw new Error("media decryption failed", { cause: error });
    }
    if (plaintext.byteLength > MAX_MEDIA_FILE_BYTES) throw new FileTooLargeError();
    if (entry.size !== null && plaintext.byteLength !== entry.size) {
      throw new StorageError("media metadata size does not match decrypted file");
    }
    return { data: plaintext, mimetype: entry.mimetype };
  }

  async listMembers(vaultId: string, options?: MatrixRequestOptions): Promise<{ userId: string; role: string; membership: string }[]> {
    const reqOpts = {
      prefix: ClientPrefix.V3,
      localTimeoutMs: options?.timeoutMs ?? options?.localTimeoutMs ?? MATRIX_HTTP_TIMEOUT_MS,
      abortSignal: options?.signal ?? options?.abortSignal,
    };
    const [membersBody, plsRaw] = await Promise.all([
      this.client.http.authedRequest<{ chunk?: Array<{ state_key: string; content: { membership: string } }> }>(
        Method.Get,
        `/rooms/${encodeURIComponent(vaultId)}/members`,
        undefined,
        undefined,
        reqOpts,
      ),
      this.client.http.authedRequest<{
        users?: Record<string, number>;
        users_default?: number;
        events_default?: number;
        events?: Record<string, number>;
      }>(Method.Get, `/rooms/${encodeURIComponent(vaultId)}/state/m.room.power_levels/`, undefined, undefined, reqOpts),
    ]);
    const viewLevel = plsRaw?.users_default ?? 0;
    const editLevel = plsRaw?.events_default || 50;
    const adminLevel = plsRaw?.events?.["m.room.power_levels"] ?? 100;
    const room = this.client.getRoom(vaultId);
    const roleFor = (uid: string): string => {
      if (room?.currentState.getMember(uid)?.powerLevel === Number.POSITIVE_INFINITY) return "owner";
      const level = plsRaw?.users?.[uid] ?? viewLevel;
      if (level >= adminLevel) return "owner";
      if (level >= editLevel) return "editor";
      return "viewer";
    };
    return (membersBody?.chunk ?? [])
      .filter((e) => e.content?.membership === "join" || e.content?.membership === "invite" || e.content?.membership === "knock")
      .map((e) => ({
        userId: e.state_key,
        membership: e.content.membership,
        role: roleFor(e.state_key),
      }));
  }

  /** Waits until the Megolm session(s) for committed file/rename event(s) are present in active server key backup. */
  async waitForKeyBackup(
    vaultId: string,
    fileId?: string,
    options?: MatrixRequestOptions,
  ): Promise<"backed_up" | "deleted"> {
    validateMatrixRoomId(vaultId, "vault ID");
    const signal = options?.signal ?? options?.abortSignal;
    if (signal?.aborted) throw new StorageError("operation cancelled");

    const targets: string[] = [];
    if (fileId) {
      validateMatrixEventId(fileId, "event ID");
      targets.push(fileId);
    }
    if (options?.metadataEventId && options.metadataEventId !== fileId) {
      validateMatrixEventId(options.metadataEventId, "event ID");
      targets.push(options.metadataEventId);
    }
    if (targets.length === 0) return "backed_up";

    const timeoutMs = options?.timeoutMs ?? options?.localTimeoutMs ?? 20_000;
    const crypto = this.client.getCrypto();
    if (!crypto) throw new StorageError("crypto is not initialized");

    const verifiedSessions = new Set<string>();
    let deleted = false;
    try {
      await waitForCondition(async (s) => {
        const version = await crypto.getActiveSessionBackupVersion();
        if (!version) return null;
        for (const eventId of targets) {
          const raw = await this.client.fetchRoomEvent(vaultId, eventId);
          const ev = this.client.getEventMapper()(raw);
          if (ev.isRedacted()) {
            deleted = true;
            return true;
          }
          await this.client.decryptEventIfNeeded(ev);
          if (ev.isDecryptionFailure()) {
            throw new UndecryptableFileError();
          }
          const wire = ev.getWireContent();
          if (
            wire.algorithm !== STORAGE_ROOM_ENCRYPTION_ALGORITHM ||
            typeof wire.session_id !== "string" ||
            !wire.session_id
          ) {
            throw new UndecryptableFileError();
          }
          const sessionId = wire.session_id;
          if (verifiedSessions.has(sessionId)) continue;
          try {
            const backup = await this.client.http.authedRequest<unknown>(
              Method.Get,
              `/room_keys/keys/${encodeURIComponent(vaultId)}/${encodeURIComponent(sessionId)}`,
              { version },
              undefined,
              { prefix: ClientPrefix.V3, abortSignal: s },
            );
            const sessionData = isRecord(backup) ? backup.session_data : undefined;
            if (
              !isRecord(backup) ||
              !isRecord(sessionData) ||
              ["ciphertext", "ephemeral", "mac"].some((k) => typeof sessionData[k] !== "string" || !sessionData[k])
            ) {
              throw new StorageError("server key backup session is invalid");
            }
            verifiedSessions.add(sessionId);
          } catch (error) {
            if (error instanceof MatrixError && error.httpStatus === 404 && error.errcode === "M_NOT_FOUND") {
              return null;
            }
            throw error;
          }
        }
        return true;
      }, { timeoutMs, signal });
    } catch (error) {
      if (signal?.aborted) throw new StorageError("operation cancelled", { cause: error });
      if (error instanceof ConditionTimeoutError) {
        throw new StorageError("key backup did not settle before timeout; retry key backup", { cause: error });
      }
      throw error;
    }
    return deleted ? "deleted" : "backed_up";
  }
}
