import { describe, expect, it } from "vitest";
import { EventType } from "matrix-js-sdk";
import {
  isStorageVaultRoom,
  isValidName,
  isValidPath,
  STORAGE_ROOM_ENCRYPTION_ALGORITHM,
  VAULT_ENABLED_KEY,
  VAULT_PURPOSE_KEY,
  VAULT_PURPOSE_TYPE,
} from "../src/core/validation.js";

function makeRoom(
  events: Record<string, Record<string, Record<string, unknown>>>,
  membership = "join",
) {
  return {
    getMyMembership: () => membership,
    currentState: {
      getStateEvents: (type: string, stateKey = "") => {
        const content = events[type]?.[stateKey];
        return content ? { getContent: () => content } : null;
      },
    },
  };
}

describe("validation (single-room vault)", () => {
  it("validates vault names and clean relative POSIX paths matching rust-cli", () => {
    expect(isValidName("My Vault")).toBe(true);
    expect(isValidName("   ")).toBe(false);
    expect(isValidName("bad\nname")).toBe(false);

    expect(isValidPath("notes.txt")).toBe(true);
    expect(isValidPath("docs/2026/report.pdf")).toBe(true);
    expect(isValidPath("/leading/slash.txt")).toBe(false);
    expect(isValidPath("trailing/slash/")).toBe(false);
    expect(isValidPath("a//b.txt")).toBe(false);
    expect(isValidPath("a/../b.txt")).toBe(false);
    expect(isValidPath("a/./b.txt")).toBe(false);
    expect(isValidPath("win\\path.txt")).toBe(false);
    expect(isValidPath("dir/   /file.txt")).toBe(false);
  });

  it("classifies encrypted TeleCrypt vault rooms cleanly", () => {
    const validJoined = makeRoom({
      [EventType.RoomEncryption]: { "": { algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM } },
      [VAULT_PURPOSE_TYPE]: { [VAULT_PURPOSE_KEY]: { [VAULT_ENABLED_KEY]: true } },
    });
    expect(isStorageVaultRoom(validJoined)).toBe(true);

    const unencrypted = makeRoom({
      [VAULT_PURPOSE_TYPE]: { [VAULT_PURPOSE_KEY]: { [VAULT_ENABLED_KEY]: true } },
    });
    expect(isStorageVaultRoom(unencrypted)).toBe(false);

    const validInvite = makeRoom(
      {
        [EventType.RoomEncryption]: { "": { algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM } },
        [EventType.RoomCreate]: { "": { type: VAULT_PURPOSE_KEY } },
      },
      "invite",
    );
    expect(isStorageVaultRoom(validInvite)).toBe(true);

    const plainChat = makeRoom({
      [EventType.RoomEncryption]: { "": { algorithm: STORAGE_ROOM_ENCRYPTION_ALGORITHM } },
    });
    expect(isStorageVaultRoom(plainChat)).toBe(false);
  });
});
