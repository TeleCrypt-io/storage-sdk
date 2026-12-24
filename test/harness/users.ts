import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { inspect, promisify } from "node:util";
import {
  discoverOidcIssuer,
  whoAmI,
} from "../../src/core/oidc.js";
import { approveDeviceCodeViaHttp } from "./oidcApproval.js";

const execFileAsync = promisify(execFile);
const HOMESERVER = "http://localhost:8008";
const PROVISIONING_RETRIES = 3;
const PROVISIONING_RETRY_DELAY_MS = 300;

export interface TestUser {
  userId: string;
  accessToken: string;
  deviceId: string;
  password: string;
}

function randomSuffix(): string {
  return Math.random().toString(36).slice(2, 8);
}

export function newTestDeviceId(prefix: string): string {
  // MAS requires device IDs to use its restricted character set and contain
  // at least ten characters.
  return `${prefix}${randomBytes(8).toString("hex").toUpperCase()}`;
}

/** Creates a throwaway MAS account through the local disposable stack. */
export async function registerUserInMas(username: string, password: string): Promise<void> {
  const email = `${username}@example.com`;
  const diagnostic = (value: unknown): string => {
    let text = typeof value === "string" ? value : inspect(value, { depth: null, maxStringLength: null, maxArrayLength: null });
    for (const secret of [password, email, username]) {
      if (secret) text = text.split(secret).join("<redacted>");
    }
    return text;
  };
  const args = [
    "exec",
    "throwaway-mas",
    "mas-cli",
    "manage",
    "register-user",
    username,
    "--password",
    password,
    "--email",
    email,
    "--yes",
    "--ignore-password-complexity",
    "-c",
    "/data/config.yaml",
  ];

  // Immediately after the disposable stack starts, MAS can briefly fail to
  // resolve its Postgres hostname. Retry only that transient failure.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const result = await execFileAsync("podman", args, { maxBuffer: Number.POSITIVE_INFINITY });
      if (process.env.HARNESS_SECRET_FREE_EVIDENCE !== "1") {
        process.stdout.write(diagnostic(result.stdout));
        process.stderr.write(diagnostic(result.stderr));
      }
      return;
    } catch (err) {
      const e = err as { stdout?: unknown; stderr?: unknown };
      const output = [e.stderr, e.stdout].filter((value): value is string => typeof value === "string").join("\n");
      const detail = diagnostic(err);
      process.stderr.write(`${detail}\n`);
      if (!output.includes("Temporary failure in name resolution") || attempt === 3) {
        throw new Error(`mas-cli register-user failed: ${detail}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
}

interface DeviceLogin {
  userId: string;
  accessToken: string;
  deviceId: string;
}

function localpartFromUserId(userId: string): string {
  const match = userId.match(/^@([^:]+):(.+)$/);
  if (!match) throw new Error(`invalid Matrix user id returned by MAS: ${userId}`);
  return match[1];
}

function isProvisioningRace(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:failed to provision(?: device)?|user not found|failed to create device)/i.test(message);
}

export async function loginViaDeviceCode(
  username: string,
  password: string,
  deviceId: string,
): Promise<DeviceLogin> {
  const authMetadata = await discoverOidcIssuer(HOMESERVER);
  if (!authMetadata.device_authorization_endpoint) {
    throw new Error("throwaway MAS does not advertise device_authorization_endpoint");
  }
  const regRes = await fetch(authMetadata.registration_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "TeleCrypt.io disposable test",
      client_uri: "http://localhost:1234/",
      application_type: "native",
      redirect_uris: ["http://localhost:1234/callback"],
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (!regRes.ok) throw new Error(`test OIDC client registration failed (${regRes.status})`);
  const { client_id: clientId } = (await regRes.json()) as { client_id: string };

  const devRes = await fetch(authMetadata.device_authorization_endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      scope: `urn:matrix:client:api:* urn:matrix:client:device:${deviceId}`,
    }),
  });
  if (!devRes.ok) throw new Error(`test device authorization failed (${devRes.status})`);
  const session = (await devRes.json()) as {
    device_code: string;
    user_code: string;
    interval?: number;
    expires_in: number;
  };

  const pollToken = async (): Promise<{ access_token: string }> => {
    const deadline = Date.now() + session.expires_in * 1000;
    const stepMs = Math.max(500, (session.interval ?? 1) * 1000);
    while (Date.now() < deadline) {
      const tokRes = await fetch(authMetadata.token_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          device_code: session.device_code,
          client_id: clientId,
        }),
      });
      const body = (await tokRes.json()) as { access_token?: string; error?: string; error_description?: string };
      if (tokRes.ok && body.access_token) return { access_token: body.access_token };
      if (body.error !== "authorization_pending" && body.error !== "slow_down") {
        throw new Error(`device-code login failed (${body.error ?? tokRes.status}): ${body.error_description ?? "no description"}`);
      }
      await new Promise((resolve) => setTimeout(resolve, stepMs));
    }
    throw new Error("device-code login timed out");
  };

  const [result] = await Promise.all([
    pollToken(),
    approveDeviceCodeViaHttp(username, password, session.user_code),
  ]);

  const identity = await whoAmI(HOMESERVER, result.access_token, "localhost:8008");
  if (identity.deviceId !== deviceId) {
    throw new Error(
      `device-code login returned device ${identity.deviceId ?? "none"}, expected ${deviceId}`,
    );
  }
  return { userId: identity.userId, accessToken: result.access_token, deviceId };
}

/**
 * MAS creates the Matrix-side account asynchronously. The device-code grant
 * already polls its token endpoint; retry the whole grant only if MAS reports
 * the specific provisioning race, never for an authentication or approval
 * failure.
 */
async function loginAfterProvisioning(
  username: string,
  password: string,
  deviceId: string,
): Promise<DeviceLogin> {
  for (let attempt = 1; attempt <= PROVISIONING_RETRIES; attempt++) {
    try {
      return await loginViaDeviceCode(username, password, deviceId);
    } catch (error) {
      if (!isProvisioningRace(error) || attempt === PROVISIONING_RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, PROVISIONING_RETRY_DELAY_MS));
    }
  }
  throw new Error("device-code provisioning retry exhausted");
}

export async function registerTestUser(prefix: string): Promise<TestUser> {
  const suffix = randomSuffix();
  const username = `${prefix}_${suffix}`.toLowerCase();
  const password = `pwd_${suffix}`;
  const deviceId = newTestDeviceId("TC");

  await registerUserInMas(username, password);
  const data = await loginAfterProvisioning(username, password, deviceId);
  return { ...data, password };
}

/** Registers a user and obtains a device-code session to confirm provisioning. */
export async function registerAndWaitForMasProvisioning(
  username: string,
  password: string,
): Promise<void> {
  await registerUserInMas(username, password);
  await loginAfterProvisioning(username, password, newTestDeviceId("TCWAIT"));
}

/** Obtains a second explicit Matrix device through MAS's OIDC flow. */
export async function loginNewDevice(user: TestUser): Promise<TestUser> {
  const data = await loginAfterProvisioning(
    localpartFromUserId(user.userId),
    user.password,
    newTestDeviceId("TCNEW"),
  );
  if (data.deviceId === user.deviceId) {
    throw new Error(`loginNewDevice returned the original device ${data.deviceId}`);
  }
  return { ...data, password: user.password };
}
