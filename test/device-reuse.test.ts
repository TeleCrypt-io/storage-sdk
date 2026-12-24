// Empirical test: does MAS reuse a device when the SAME device_id is used
// for a second login?
import { describe, it, expect } from "vitest";
import { loginViaDeviceCode, registerTestUser } from "./harness/users";
import { whoAmI } from "../src/core/oidc";

const BASE_URL = "http://localhost:8008";

describe("MAS device_id reuse", () => {
  it("reuses the same device when the same device_id is presented twice", async () => {
    const user = await registerTestUser("devreuse");
    const STABLE = "STABLE12345";
    const first = await loginViaDeviceCode(user.userId, user.password, STABLE);
    expect(first.deviceId).toBe(STABLE);

    const second = await loginViaDeviceCode(user.userId, user.password, STABLE);
    expect(second.deviceId).toBe(STABLE);

    // Both tokens must be valid (same device, two sessions).
    const who1 = await whoAmI(BASE_URL, first.accessToken, "localhost:8008");
    const who2 = await whoAmI(BASE_URL, second.accessToken, "localhost:8008");
    expect(who1.deviceId).toBe(STABLE);
    expect(who2.deviceId).toBe(STABLE);
  });
});
