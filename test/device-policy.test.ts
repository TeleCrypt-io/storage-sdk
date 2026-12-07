import { afterEach, describe, expect, it, vi } from "vitest";
import { createClient, type MatrixClient } from "matrix-js-sdk";
import { AllDevicesIsolationMode, OnlySignedDevicesIsolationMode } from "matrix-js-sdk/lib/crypto-api/index.js";
import { TeleCryptIOStorage } from "../src/TeleCryptIOStorage.js";

const clients: MatrixClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.stopClient();
});

describe("public constructor device policy", () => {
  it("rejects a client whose crypto has not been initialized", () => {
    const client = createClient({ baseUrl: "https://matrix.example.test" });
    clients.push(client);
    expect(() => new TeleCryptIOStorage(client)).toThrow("encryption is not initialized");
  });

  it.each(["default", "explicit all devices"])("restricts initialized crypto with %s policy to owner-signed devices", async (policy) => {
    const client = createClient({
      baseUrl: "https://matrix.example.test", userId: "@alice:example.test", deviceId: "DEVICE",
      accessToken: "fixture-token",
      fetchFn: async () => Response.json({ errcode: "M_NOT_FOUND" }, { status: 404 }),
    });
    clients.push(client);
    await client.initRustCrypto({ useIndexedDB: false });
    const crypto = client.getCrypto()!;
    if (policy === "explicit all devices") crypto.setDeviceIsolationMode(new AllDevicesIsolationMode(false));
    const applyPolicy = vi.spyOn(crypto, "setDeviceIsolationMode");

    const storage = new TeleCryptIOStorage(client);

    expect(storage.getClient()).toBe(client);
    expect(applyPolicy).toHaveBeenCalledExactlyOnceWith(expect.any(OnlySignedDevicesIsolationMode));
    await crypto.checkKeyBackupAndEnable();
  });
});
