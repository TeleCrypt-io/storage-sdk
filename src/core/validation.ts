import {
  EventType,
  RoomCreateTypeField,
  UNSTABLE_MSC3088_ENABLED,
  UNSTABLE_MSC3088_PURPOSE,
  UNSTABLE_MSC3089_TREE_SUBTYPE,
} from "matrix-js-sdk";

export const STORAGE_ROOM_ENCRYPTION_ALGORITHM = "m.megolm.v1.aes-sha2";
export const VAULT_PURPOSE_TYPE = UNSTABLE_MSC3088_PURPOSE.name;
export const VAULT_PURPOSE_KEY = UNSTABLE_MSC3089_TREE_SUBTYPE.name;
export const VAULT_ENABLED_KEY = UNSTABLE_MSC3088_ENABLED.name;

const CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;

/** Validates a vault display name (matches rust-cli vault::validate_name). */
export function isValidName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    !CONTROL_OR_BIDI_RE.test(value)
  );
}

export function validateName(value: unknown, label = "name"): asserts value is string {
  if (!isValidName(value)) {
    throw new Error(`invalid ${label}`);
  }
}

/**
 * Validates a clean relative POSIX file path inside a single-room vault
 * (matches rust-cli files::validate_path 1-to-1).
 */
export function isValidPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  if (value.includes("\\") || CONTROL_OR_BIDI_RE.test(value)) return false;
  const parts = value.split("/");
  return parts.every((part) => part.trim().length > 0 && part !== "." && part !== "..");
}

export function validatePath(value: unknown, label = "file path"): asserts value is string {
  if (!isValidPath(value)) {
    throw new Error(`invalid ${label}`);
  }
}

interface StorageRoomLike {
  getMyMembership?: () => string;
  currentState?: {
    getStateEvents?: (eventType: string, stateKey?: string) => unknown;
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStateContent(room: StorageRoomLike | null | undefined, eventType: string, stateKey: string): unknown {
  const raw = room?.currentState?.getStateEvents?.(eventType, stateKey);
  const event = Array.isArray(raw) ? raw[0] : raw;
  if (typeof event !== "object" || event === null) return undefined;
  const getContent = (event as { getContent?: unknown }).getContent;
  return typeof getContent === "function" ? getContent.call(event) : undefined;
}

/**
 * Matches rust-cli vault::is_vault 1-to-1:
 * - Joined room: m.room.encryption == m.megolm.v1.aes-sha2 AND purpose enabled == true.
 * - Invited room: m.room.encryption == m.megolm.v1.aes-sha2 AND (purpose enabled == true OR create.type == data_tree).
 */
export function isStorageVaultRoom(room: StorageRoomLike | null | undefined): boolean {
  if (!room) return false;
  const enc = readStateContent(room, EventType.RoomEncryption, "");
  if (!isRecord(enc) || enc.algorithm !== STORAGE_ROOM_ENCRYPTION_ALGORITHM) return false;
  const purpose = readStateContent(room, VAULT_PURPOSE_TYPE, VAULT_PURPOSE_KEY);
  if (isRecord(purpose) && purpose[VAULT_ENABLED_KEY] === true) return true;
  if (room.getMyMembership?.() === "invite") {
    const create = readStateContent(room, EventType.RoomCreate, "");
    if (isRecord(create) && create[RoomCreateTypeField] === VAULT_PURPOSE_KEY) return true;
  }
  return false;
}

/** Alias retained for readability across callers checking encrypted vault room markers. */
export const isStorageTreeRoom = isStorageVaultRoom;

export function hasStorageVaultMarkersRoom(room: StorageRoomLike | null | undefined): boolean {
  if (!room) return false;
  const purpose = readStateContent(room, VAULT_PURPOSE_TYPE, VAULT_PURPOSE_KEY);
  if (isRecord(purpose) && purpose[VAULT_ENABLED_KEY] === true) return true;
  const create = readStateContent(room, EventType.RoomCreate, "");
  return isRecord(create) && create[RoomCreateTypeField] === VAULT_PURPOSE_KEY;
}
