import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildTokenRefreshFunction,
  discoverOidcIssuer,
  registerClient,
  startDeviceCodeLogin,
  waitForDeviceCodeLogin,
  whoAmI,
  type OidcClientConfig,
} from "../src/core/oidc.js";

const REFRESH_METADATA = {
  issuer: "https://auth.example.test/",
  token_endpoint: "https://auth.example.test/token",
  revocation_endpoint: "https://auth.example.test/revoke",
} as const;

function refreshWithNoopPersistence(): (refreshToken: string, signal?: AbortSignal) => Promise<{
  accessToken: string;
  refreshToken?: string;
  expiry?: Date;
}> {
  return buildTokenRefreshFunction(REFRESH_METADATA, "client", async () => {}, "DEVICE123");
}

function response(body: unknown, status = 200, extraHeaders?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: extraHeaders ?? { "Content-Type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OIDC token refresh response validation", () => {
  it.each(["token_endpoint", "revocation_endpoint"])("rejects %s outside the issuer before sending credentials", (field) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(() => buildTokenRefreshFunction({ ...REFRESH_METADATA, [field]: "https://untrusted.test/endpoint" }, "client", async () => {}, "DEVICE123"))
      .toThrow("does not match issuer origin");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["headers", "body"])("settles a cancelled grant at the %s boundary before revoking its credentials", async (boundary) => {
    const controller = new AbortController();
    let deliver!: () => void;
    const issued = {
      access_token: "next-access", refresh_token: "next-refresh", token_type: "Bearer",
      scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
    };
    const lateResponse = boundary === "headers"
      ? new Promise<Response>((resolve) => { deliver = () => resolve(response(issued)); })
      : Promise.resolve(new Response(new ReadableStream({ start(stream) {
        deliver = () => { stream.enqueue(new TextEncoder().encode(JSON.stringify(issued))); stream.close(); };
      } }), { headers: { "Content-Type": "application/json" } }));
    const fetchMock = vi.fn().mockReturnValueOnce(lateResponse).mockImplementation(() => Promise.resolve(new Response(null, { status: 200 })));
    vi.stubGlobal("fetch", fetchMock);
    const persist = vi.fn();
    const refresh = buildTokenRefreshFunction(REFRESH_METADATA, "client", persist, "DEVICE123");
    const pending = refresh("old-refresh", controller.signal);
    controller.abort();
    deliver();
    await expect(pending).rejects.toThrow("OIDC token persistence failed");
    expect(persist).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.slice(1).map((call) => new URLSearchParams((call[1] as RequestInit).body as string).get("token")))
      .toEqual([issued.access_token, issued.refresh_token]);
    for (const call of fetchMock.mock.calls.slice(1)) expect((call[1] as RequestInit).signal?.aborted).toBe(false);
  });

  it("bounds a cancelled credential request even when its transport never settles", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
      const controller = new AbortController();
      const pending = refreshWithNoopPersistence()("old-refresh", controller.signal);
      const assertion = expect(pending).rejects.toThrow("OIDC token refresh timed out");
      controller.abort();
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally { vi.useRealTimers(); }
  });

  it("preserves the prior refresh token when the provider omits it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          access_token: "next-access",
          token_type: "Bearer",
          scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
        }),
      ),
    );
    await expect(refreshWithNoopPersistence()("prior-refresh")).resolves.toMatchObject({
      accessToken: "next-access",
      refreshToken: "prior-refresh",
    });
  });

  it("accepts the current MSC2967 scope returned by MAS", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          access_token: "next-access",
          token_type: "Bearer",
          scope:
            "openid urn:matrix:org.matrix.msc2967.client:api:* " +
            "urn:matrix:org.matrix.msc2967.client:device:DEVICE123",
        }),
      ),
    );
    await expect(refreshWithNoopPersistence()("prior-refresh")).resolves.toMatchObject({
      accessToken: "next-access",
      refreshToken: "prior-refresh",
    });
  });

  it("rejects a refresh scope bound to a different Matrix device", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          access_token: "next-access",
          token_type: "Bearer",
          scope: "urn:matrix:client:api:* urn:matrix:client:device:OTHER",
        }),
      ),
    );
    const refresh = buildTokenRefreshFunction(
      REFRESH_METADATA,
      "client",
      async () => {},
      "DEVICE123",
    );
    await expect(refresh("prior-refresh")).rejects.toThrow("unexpected granted scope");
  });

  it("rejects a refresh response without a device-bound scope", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ access_token: "next-access", token_type: "Bearer" })),
    );
    await expect(refreshWithNoopPersistence()("prior-refresh")).rejects.toThrow(
      "no device-bound scope",
    );
  });

  it("requires a non-empty access token", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({ refresh_token: "next" })));

    await expect(refreshWithNoopPersistence()("refresh")).rejects.toThrow(
      "OIDC token refresh returned no access token",
    );
  });

  it("rejects malformed optional token fields", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response({
          access_token: "access",
          token_type: "Bearer",
          refresh_token: 42,
          scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
        }))
        .mockResolvedValueOnce(response({
          access_token: "access",
          token_type: "Bearer",
          expires_in: -1,
          scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
        })),
    );

    await expect(refreshWithNoopPersistence()("refresh")).rejects.toThrow(
      "OIDC token refresh returned an invalid refresh token",
    );
    await expect(refreshWithNoopPersistence()("refresh")).rejects.toThrow(
      "OIDC token refresh returned an invalid expiry",
    );
  });

  it("preserves a complete sanitized provider response as the error cause", async () => {
    const secret = "refresh-secret-value";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            error: "invalid_grant",
            error_description: `refresh_token=${secret}; authorization: Bearer bearer-secret-value; contact alice@example.test; account @alice:example.test; request 01ARZ3NDEKTSV4RRFFQ69G5FAV`,
            error_uri: "https://auth.example.test/errors/invalid_grant",
            ignored_secret: "must-not-appear",
          },
          400,
        ),
      ),
    );

    let caught: unknown;
    try {
      await refreshWithNoopPersistence()("refresh");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("(400)");
    expect(message).toContain("invalid_grant");
    expect(message).not.toContain(secret);
    expect((caught as Error).cause).toMatchObject({ name: "OidcResponseError", status: 400 });
    const causeMessage = ((caught as Error).cause as Error).message;
    expect(causeMessage).toContain("error_description");
    expect(causeMessage).toContain("error_uri");
    expect(causeMessage).toContain("ignored_secret");
    expect(causeMessage).not.toContain(secret);
    expect(causeMessage).not.toContain("bearer-secret-value");
    expect(causeMessage).not.toContain("must-not-appear");
    expect(causeMessage).not.toContain("alice@example.test");
    expect(causeMessage).not.toContain("@alice:example.test");
    expect(causeMessage).not.toContain("01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(causeMessage).toContain('refresh_token=\\"<redacted>\\"');
  });

  it("redacts decoded sensitive keys throughout provider JSON without losing safe fields", async () => {
    const body = String.raw`{"error":"invalid_grant","\u0072efresh_token":"escaped-refresh-secret","data":[{"\u0063lient_secret":"nested-client-secret","status":"useful","children":[{"\u0061ccess_token":"array-access-secret","title":"kept"}]}],"request_id":"req-123"}`;
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(body, {
        status: 400,
        headers: { "Content-Type": "application/json" },
      })),
    );

    let caught: unknown;
    try {
      await refreshWithNoopPersistence()("refresh");
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.cause).toMatchObject({ name: "OidcResponseError", status: 400 });
    const causeMessage = (error.cause as Error).message;
    expect(causeMessage).toContain('"error":"invalid_grant"');
    expect(causeMessage).toContain('"refresh_token":"<redacted>"');
    expect(causeMessage).toContain('"client_secret":"<redacted>"');
    expect(causeMessage).toContain('"access_token":"<redacted>"');
    expect(causeMessage).toContain('"status":"useful"');
    expect(causeMessage).toContain('"title":"kept"');
    expect(causeMessage).toContain('"request_id":"req-123"');
    expect(causeMessage).not.toContain("escaped-refresh-secret");
    expect(causeMessage).not.toContain("nested-client-secret");
    expect(causeMessage).not.toContain("array-access-secret");
  });

  it("retains provider error classification and redacts its token", async () => {
    const secret = "refresh-secret-value";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({
      error: "invalid_grant",
      error_description: `refresh_token=${secret}`,
    }, 400)));

    let caught: unknown;
    try {
      await refreshWithNoopPersistence()("refresh");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("invalid_grant");
    expect(message).not.toContain(secret);
    expect((caught as Error).cause).toMatchObject({ name: "OidcResponseError", status: 400 });
  });

  it("does not replace an error-body read failure with a provider error", async () => {
    const bodyError = new Error("response body read failed");
    const reader = {
      read: vi.fn().mockRejectedValue(bodyError),
      cancel: vi.fn().mockResolvedValue(undefined),
      releaseLock: vi.fn(),
    };
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        headers: new Headers(),
        body: { getReader: () => reader },
        redirected: false,
        type: "basic",
        url: "",
      } as unknown as Response),
    );

    let caught: unknown;
    try {
      await refreshWithNoopPersistence()("refresh");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ message: "OIDC token refresh error response could not be read" });
  });

  it("aborts a refresh that exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal(
        "fetch",
        vi.fn((_url: string, options: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            options.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
        ),
      );
      const pending = refreshWithNoopPersistence()("refresh");
      const assertion = expect(pending).rejects.toThrow("OIDC token refresh timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles a refresh deadline when fetch ignores AbortSignal", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => undefined)));
      const pending = refreshWithNoopPersistence()("refresh");
      const assertion = expect(pending).rejects.toThrow("OIDC token refresh timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a persistence adapter that ignores its cancellation signal", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(response({
          access_token: "next-access",
          refresh_token: "next-refresh",
          token_type: "Bearer",
          scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
        }))
        .mockResolvedValueOnce(response({}))
        .mockResolvedValueOnce(response({}));
      vi.stubGlobal("fetch", fetchMock);
      let persistenceSignal: AbortSignal | undefined;
      const refresh = buildTokenRefreshFunction(
        REFRESH_METADATA,
        "client",
        async (_tokens, signal) => {
          persistenceSignal = signal;
          await new Promise<void>(() => undefined);
        },
        "DEVICE123",
      );
      const pending = refresh("old-refresh");
      const assertion = expect(pending).rejects.toThrow("persistence failed; discard");
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(persistenceSignal?.aborted).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes refreshed tokens after persistence cancellation using a live cleanup signal", async () => {
    const controller = new AbortController();
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({
        access_token: "next-access",
        refresh_token: "next-refresh",
        token_type: "Bearer",
        scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
      }))
      .mockResolvedValue(response({}));
    vi.stubGlobal("fetch", fetchMock);
    let persistenceSignal: AbortSignal | undefined;
    const refresh = buildTokenRefreshFunction(
      REFRESH_METADATA,
      "client",
      async (_tokens, signal) => {
        persistenceSignal = signal;
        await new Promise<void>(() => undefined);
      },
      "DEVICE123",
    );
    const pending = refresh("old-refresh", controller.signal);
    await vi.waitFor(() => expect(persistenceSignal).toBeDefined());
    controller.abort();

    await expect(pending).rejects.toThrow("persistence failed; discard");
    expect(persistenceSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls.slice(1)) {
      const cleanupSignal = (call[1] as RequestInit).signal;
      expect(cleanupSignal).toBeDefined();
      expect(cleanupSignal).not.toBe(controller.signal);
      expect(cleanupSignal?.aborted).toBe(false);
    }
  });

  it.each([302, 307, 308])("rejects a token-endpoint %s redirect without following it", async (status) => {
    const fetchMock = vi.fn().mockResolvedValue(
      response("", status, { location: "https://evil.example.test/token" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(refreshWithNoopPersistence()("refresh")).rejects.toThrow(
      "OIDC token refresh rejected an untrusted redirect",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("rejects a token endpoint with a query or fragment", () => {
    expect(() =>
      buildTokenRefreshFunction(
        {
          ...REFRESH_METADATA,
          token_endpoint: "https://auth.example.test/token?redirect=https://evil.example.test",
        },
        "client",
        async () => {},
        "DEVICE123",
      ),
    ).toThrow("invalid token endpoint");
  });

  it("refreshes through a separately hosted endpoint advertised by Matrix auth metadata", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({
      access_token: "next-access",
      token_type: "Bearer",
      scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
    }));
    vi.stubGlobal("fetch", fetchMock);
    const refresh = buildTokenRefreshFunction(
      {
        ...REFRESH_METADATA,
        issuer: "https://auth.example.test/issuer",
        token_endpoint: "https://auth.example.test/v2/token",
        revocation_endpoint: "https://auth.example.test/v2/revoke",
      },
      "client",
      async () => {},
      "DEVICE123",
    );

    await expect(refresh("refresh")).resolves.toMatchObject({ accessToken: "next-access" });
    expect(fetchMock).toHaveBeenCalledWith(
      "https://auth.example.test/v2/token",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("revokes rotated tokens when persistence fails", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({
        access_token: "next-access",
        refresh_token: "next-refresh",
        token_type: "Bearer",
        scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
      }))
      .mockResolvedValueOnce(response({}, 200))
      .mockResolvedValueOnce(response({}, 200));
    vi.stubGlobal("fetch", fetchMock);
    const refresh = buildTokenRefreshFunction(
      REFRESH_METADATA,
      "client",
      async () => {
        throw new Error("stale session");
      },
      "DEVICE123",
    );

    await expect(refresh("old-refresh")).rejects.toThrow("persistence failed; discard");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new URL(fetchMock.mock.calls[1]?.[0] as string).pathname).toBe("/revoke");
    expect((fetchMock.mock.calls[1]?.[1] as RequestInit).body).toContain("next-access");
    expect((fetchMock.mock.calls[2]?.[1] as RequestInit).body).toContain("next-refresh");
  });

  it("attempts both token revocations and preserves persistence plus cleanup failures", async () => {
    const persistenceError = new Error("stale session");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response({
        access_token: "next-access",
        refresh_token: "next-refresh",
        token_type: "Bearer",
        scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
      }))
      .mockResolvedValueOnce(response({}, 503))
      .mockResolvedValueOnce(response({}, 503));
    vi.stubGlobal("fetch", fetchMock);
    const refresh = buildTokenRefreshFunction(
      REFRESH_METADATA,
      "client",
      async () => {
        throw persistenceError;
      },
      "DEVICE123",
    );

    let caught: unknown;
    try {
      await refresh("old-refresh");
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({
      message: "OIDC token persistence failed and session cleanup was incomplete",
    });
    const cause = (caught as Error).cause as AggregateError;
    expect(cause.errors).toHaveLength(3);
    expect(cause.errors[0]).toBe(persistenceError);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

const OAUTH_METADATA: OidcClientConfig = {
  issuer: "https://auth.example.test/",
  authorization_endpoint: "https://auth.example.test/authorize",
  device_authorization_endpoint: "https://auth.example.test/device",
  registration_endpoint: "https://auth.example.test/register",
  token_endpoint: "https://auth.example.test/token",
  revocation_endpoint: "https://auth.example.test/revoke",
  response_modes_supported: ["query", "fragment"],
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
  code_challenge_methods_supported: ["S256"],
};

describe("Matrix 42 OAuth migration", () => {
  it("accepts discovery metadata without an optional revocation endpoint", async () => {
    const withoutRevocation = { ...OAUTH_METADATA, revocation_endpoint: undefined };
    vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve(response(withoutRevocation))));

    await expect(discoverOidcIssuer("https://homeserver.example.test")).resolves.toMatchObject({
      issuer: OAUTH_METADATA.issuer,
      token_endpoint: OAUTH_METADATA.token_endpoint,
    });
    const result = await discoverOidcIssuer("https://homeserver.example.test");
    expect(result.revocation_endpoint).toBeUndefined();
  });

  it("uses the exact stable auth-metadata endpoint without the raw Matrix HTTP client", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(OAUTH_METADATA));
    vi.stubGlobal("fetch", fetchMock);

    await discoverOidcIssuer("https://homeserver.example.test");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://homeserver.example.test/_matrix/client/v1/auth_metadata",
      expect.objectContaining({
        method: "GET",
        redirect: "manual",
      }),
    );
  });

  it("accepts auth endpoints hosted on a separate service advertised by the homeserver", async () => {
    const advertised: OidcClientConfig = {
      ...OAUTH_METADATA,
      issuer: "https://auth.example.test/issuer",
      authorization_endpoint: "https://auth.example.test/authorize",
      registration_endpoint: "https://auth.example.test/register",
      token_endpoint: "https://auth.example.test/token",
      revocation_endpoint: "https://auth.example.test/revoke",
      device_authorization_endpoint: "https://auth.example.test/device",
    };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response(advertised)));

    await expect(discoverOidcIssuer("https://homeserver.example.test")).resolves.toMatchObject({
      issuer: advertised.issuer,
      authorization_endpoint: advertised.authorization_endpoint,
      token_endpoint: advertised.token_endpoint,
    });
  });

  it("starts CLI device login at the separately advertised device endpoint", async () => {
    const advertised: OidcClientConfig = {
      ...OAUTH_METADATA,
      issuer: "https://auth.example.test/issuer",
      device_authorization_endpoint: "https://auth.example.test/device",
      token_endpoint: "https://auth.example.test/token",
    };
    const fetchMock = vi.fn().mockResolvedValue(response({
      device_code: "device-code",
      user_code: "ABCD",
      verification_uri: "https://auth.example.test/device",
      expires_in: 300,
      interval: 5,
    }));
    vi.stubGlobal("fetch", fetchMock);

    await startDeviceCodeLogin(advertised, "client-id", "DEVICE123");
    expect(fetchMock).toHaveBeenCalledWith(
      "https://auth.example.test/device",
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("appends discovery to a homeserver path without replacing that path", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response(OAUTH_METADATA));
    vi.stubGlobal("fetch", fetchMock);

    await discoverOidcIssuer("https://homeserver.example.test/matrix/");

    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "https://homeserver.example.test/matrix/_matrix/client/v1/auth_metadata",
    );
  });

  it("keeps refresh persistence cleanup opportunistic when revocation is absent", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({
        access_token: "next-access",
        token_type: "Bearer",
        scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123",
      })),
    );
    const refresh = buildTokenRefreshFunction(
      { ...REFRESH_METADATA, revocation_endpoint: undefined },
      "client",
      async () => {
        throw new Error("stale session");
      },
      "DEVICE123",
    );

    await expect(refresh("old-refresh")).rejects.toThrow(
      "OIDC token persistence failed; discard the refreshed session",
    );
  });

  it("rejects remote cleartext homeservers before discovery", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(discoverOidcIssuer("http://homeserver.example.test")).rejects.toThrow(
      "invalid homeserver URL",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("redacts tokens from discovery provider diagnostics", async () => {
    const secret = "discovery-refresh-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            error: `refresh_token=${secret}`,
          },
          502,
        ),
      ),
    );

    let caught: unknown;
    try {
      await discoverOidcIssuer("https://homeserver.example.test");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("OIDC discovery failed (502)");
    expect(message).toBe("OIDC discovery failed (502)");
    expect(message).not.toContain(secret);
    expect((caught as Error).cause).toMatchObject({ name: "OidcResponseError", status: 502 });
  });

  it("keeps status and sanitized body when successful discovery JSON is invalid", async () => {
    const secret = "discovery-access-secret";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({
      ...OAUTH_METADATA,
      token_endpoint: "http://other.example.test/token",
      access_token: secret,
    })));

    let caught: unknown;
    try {
      await discoverOidcIssuer("https://homeserver.example.test");
    } catch (error) {
      caught = error;
    }

    const diagnostic = (caught as Error).cause as Error;
    expect(diagnostic).toMatchObject({ name: "OidcResponseError", status: 200 });
    expect(diagnostic.message).toContain('"token_endpoint"');
    expect(diagnostic.message).toContain('"access_token":"<redacted>"');
    expect(diagnostic.message).not.toContain(secret);
  });

  it("preserves a sanitized registration error body as the cause", async () => {
    const secret = "registration-client-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            error: `client_secret=${secret}`,
          },
          400,
        ),
      ),
    );

    let caught: unknown;
    try {
      await registerClient(OAUTH_METADATA, {
        clientUri: "https://telecrypt.io/",
        redirectUris: ["https://telecrypt.io/callback"],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toBe("OIDC dynamic client registration failed");
    expect(message).not.toContain(secret);
    expect((caught as Error).cause).toMatchObject({ name: "OidcResponseError", status: 400 });
    expect(((caught as Error).cause as Error).message).not.toContain(secret);
  });

  it("rejects invalid client and device IDs before a request", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(startDeviceCodeLogin(OAUTH_METADATA, "client id", "DEVICE123")).rejects.toThrow(
      "invalid client ID",
    );
    await expect(startDeviceCodeLogin(OAUTH_METADATA, "client-id", "DEVICE 123")).rejects.toThrow(
      "invalid device ID",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("aborts a device authorization request that exceeds its deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn((_url: string, options: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        }),
      );
      vi.stubGlobal("fetch", fetchMock);
      const pending = startDeviceCodeLogin(OAUTH_METADATA, "client-id", "DEVICE123");
      const assertion = expect(pending).rejects.toThrow("OIDC device authorization timed out");
      await vi.advanceTimersByTimeAsync(30_000);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["headers", "body"])("hands a late cancelled device grant to its caller at the %s boundary", async (boundary) => {
    const controller = new AbortController();
    let deliver!: () => void;
    const issued = { access_token: "issued-access", refresh_token: "issued-refresh", token_type: "Bearer",
      scope: "urn:matrix:client:api:* urn:matrix:client:device:DEVICE123" };
    const late = boundary === "headers"
      ? new Promise<Response>((resolve) => { deliver = () => resolve(response(issued)); })
      : Promise.resolve(new Response(new ReadableStream({ start(stream) {
        deliver = () => { stream.enqueue(new TextEncoder().encode(JSON.stringify(issued))); stream.close(); };
      } })));
    vi.stubGlobal("fetch", vi.fn(() => late));
    const pending = waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", {
      device_code: "device-code", user_code: "ABCD", verification_uri: "https://auth.example.test/device",
      expires_in: 60, interval: 1,
    }, controller.signal, "DEVICE123");
    controller.abort();
    deliver();
    await expect(pending).resolves.toMatchObject(issued);
  });

  it("classifies a provider device polling error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ error: "invalid_grant" }, 400),
      ),
    );

    let caught: Error;
    try {
      await waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", {
        device_code: "device-code",
        user_code: "ABCD",
        verification_uri: "https://auth.example.test/device",
        expires_in: 1,
        interval: 1,
      }, undefined, "DEVICE123");
      throw new Error("expected device polling to reject");
    } catch (error) {
      caught = error as Error;
    }
    expect(caught).toMatchObject({
      message: "OIDC device authorization returned an unknown provider error",
      cause: expect.objectContaining({ name: "OidcResponseError", status: 400 }),
    });
  });

  it("rejects a device token granted for a different device", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({
        device_code: "device-code",
        user_code: "ABCD",
        verification_uri: "https://auth.example.test/device",
        expires_in: 60,
        interval: 1,
      }))
      .mockResolvedValueOnce(response({
        access_token: "access",
        token_type: "Bearer",
        scope: "urn:matrix:client:api:* urn:matrix:client:device:OTHER",
      }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await startDeviceCodeLogin(OAUTH_METADATA, "client-id", "DEVICE123");
    await expect(waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", session)).rejects.toThrow(
      "unexpected granted scope",
    );
  });

  it("accepts the current MSC2967 scope for a device token", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({
        device_code: "device-code",
        user_code: "ABCD",
        verification_uri: "https://auth.example.test/device",
        expires_in: 60,
        interval: 1,
      }))
      .mockResolvedValueOnce(response({
        access_token: "access",
        token_type: "Bearer",
        scope:
          "openid urn:matrix:org.matrix.msc2967.client:api:* " +
          "urn:matrix:org.matrix.msc2967.client:device:DEVICE123",
      }));
    vi.stubGlobal("fetch", fetchMock);
    const session = await startDeviceCodeLogin(OAUTH_METADATA, "client-id", "DEVICE123");
    await expect(waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", session)).resolves.toMatchObject({
      access_token: "access",
      scope: expect.stringContaining("urn:matrix:org.matrix.msc2967.client:device:DEVICE123"),
    });
  });

  it("rejects a reconstructed device session without an expected device binding", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", {
        device_code: "device-code",
        user_code: "ABCD",
        verification_uri: "https://auth.example.test/device",
        expires_in: 60,
      }),
    ).rejects.toThrow("requires an expected device ID");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("fails closed on an unknown device authorization error", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ error: "provider_added_error" }, 400));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", {
        device_code: "device-code",
        user_code: "ABCD",
        verification_uri: "https://auth.example.test/device",
        expires_in: 60,
        interval: 300,
      },
      undefined,
      "DEVICE123",
      ),
    ).rejects.toMatchObject({
      message: "OIDC device authorization returned an unknown provider error",
      cause: expect.objectContaining({ name: "OidcResponseError", status: 400 }),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("supports cancelling device polling during its delay", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const fetchMock = vi.fn().mockResolvedValue(
        response({ error: "authorization_pending" }, 400),
      );
      vi.stubGlobal("fetch", fetchMock);
      const pending = waitForDeviceCodeLogin(
        OAUTH_METADATA,
        "client-id",
        {
          device_code: "device-code",
          user_code: "ABCD",
          verification_uri: "https://auth.example.test/device",
          expires_in: 60,
          interval: 30,
        },
        controller.signal,
        "DEVICE123",
      );
      await vi.advanceTimersByTimeAsync(0);
      controller.abort();
      await expect(pending).rejects.toThrow("OIDC device authorization cancelled");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sanitizes terminal device errors before returning them", async () => {
    const secret = "device-refresh-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({
          error: "access_denied",
          error_description: `refresh_token=${secret}`,
          error_uri: "https://auth.example.test/errors/access_denied",
          session_state: "must-not-be-returned",
          ignored_secret: "must-not-be-returned",
        }, 400),
      ),
    );

    const result = await waitForDeviceCodeLogin(OAUTH_METADATA, "client-id", {
      device_code: "device-code",
      user_code: "ABCD",
      verification_uri: "https://auth.example.test/device",
      expires_in: 60,
      interval: 1,
    }, undefined, "DEVICE123");

    expect(result).toEqual({ error: "access_denied" });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain("must-not-be-returned");
  });

  it("sanitizes homeserver identity errors", async () => {
    const secret = "whoami-access-secret";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response(
          {
            error: `access_token=${secret}`,
          },
          401,
        ),
      ),
    );

    let caught: unknown;
    try {
      await whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const message = (caught as Error).message;
    expect(message).toContain("OIDC identity confirmation failed (401)");
    expect(message).toBe("OIDC identity confirmation failed (401)");
    expect(message).not.toContain(secret);
  });

  it("binds whoami identity to the requested homeserver and device grammar", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ user_id: "@alice:other.example.test", device_id: "DEVICE123" }),
      ),
    );
    await expect(
      whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test"),
    ).rejects.toThrow("foreign user ID");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ user_id: "@alice:homeserver.example.test", device_id: "bad device" }),
      ),
    );
    await expect(
      whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test"),
    ).rejects.toThrow("invalid device ID");

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ user_id: "@alice:homeserver.example.test", device_id: "DEVICE123" }),
      ),
    );
    await expect(
      whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test"),
    ).resolves.toEqual({ userId: "@alice:homeserver.example.test", deviceId: "DEVICE123" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ user_id: "@alice+storage:homeserver.example.test", device_id: "DEVICE123" }),
      ),
    );
    await expect(
      whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test"),
    ).resolves.toMatchObject({ userId: "@alice+storage:homeserver.example.test" });

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        response({ user_id: "@alice:homeserver.example.test", device_id: "DEVICE123" }),
      ),
    );
    await expect(
      whoAmI("https://homeserver.example.test:8448", "access-token", "homeserver.example.test:8448"),
    ).rejects.toThrow("foreign user ID");
  });

  it("keeps status and sanitized body when a successful whoami response has a foreign identity", async () => {
    const secret = "whoami-access-secret";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response({
      user_id: "@alice:other.example.test",
      device_id: "DEVICE123",
      access_token: secret,
    })));

    let caught: unknown;
    try {
      await whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test");
    } catch (error) {
      caught = error;
    }

    const diagnostic = (caught as Error).cause as Error;
    expect(diagnostic).toMatchObject({ name: "OidcResponseError", status: 200 });
    expect(diagnostic.message).toContain('"user_id":"<redacted>"');
    expect(diagnostic.message).toContain('"access_token":"<redacted>"');
    expect(diagnostic.message).not.toContain(secret);
  });

  it.each([
    ["https://backend.telecrypt.io", "telecrypt.io", "@alice:telecrypt.io"],
    ["https://backend.stage.telecrypt.io", "stage.telecrypt.io", "@alice:stage.telecrypt.io"],
  ])("accepts the explicit %s Matrix server name", async (homeserver, serverName, userId) => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(response({ user_id: userId, device_id: "DEVICE123" })),
    );
    await expect(whoAmI(homeserver, "access-token", serverName)).resolves.toEqual({
      userId,
      deviceId: "DEVICE123",
    });
  });

  it("rejects a homeserver identity redirect without following it", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response("", 302),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test")).rejects.toThrow(
      "rejected an untrusted redirect",
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("preserves the Matrix HTTP caller signal while bounding identity confirmation", async () => {
    const controller = new AbortController();
    const fetchMock = vi.fn((_url: string, options: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        options.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
          once: true,
        });
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const pending = whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test", controller.signal);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    controller.abort();
    await expect(pending).rejects.toThrow("OIDC identity confirmation cancelled");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("cancels a pending identity response body", async () => {
    const controller = new AbortController();
    const cancel = vi.fn().mockResolvedValue(undefined);
    const reader = {
      read: vi.fn(() => new Promise<never>(() => undefined)),
      cancel,
      releaseLock: vi.fn(),
    };
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: new Headers(),
      body: { getReader: () => reader },
      redirected: false,
      type: "basic",
      url: "https://homeserver.example.test/_matrix/client/v3/account/whoami",
    } as unknown as Response);
    vi.stubGlobal("fetch", fetchMock);

    const pending = whoAmI("https://homeserver.example.test", "access-token", "homeserver.example.test", controller.signal);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    controller.abort();

    await expect(pending).rejects.toThrow("OIDC identity confirmation cancelled");
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("maps TeleCrypt's registration contract to stable OAuth DCR", async () => {
    const fetchMock = vi.fn().mockResolvedValue(response({ client_id: "client-id" }));
    vi.stubGlobal("fetch", fetchMock);

    await registerClient(OAUTH_METADATA, {
      clientName: "TeleCrypt test",
      clientUri: "https://telecrypt.io/",
      applicationType: "web",
      redirectUris: ["https://telecrypt.io/callback"],
      contacts: ["unused@example.test"],
    });

    const request = fetchMock.mock.calls[0][1] as RequestInit;
    expect(JSON.parse(String(request.body))).toMatchObject({
      client_name: "TeleCrypt test",
      client_uri: "https://telecrypt.io/",
      application_type: "web",
      redirect_uris: ["https://telecrypt.io/callback"],
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:device_code"],
      token_endpoint_auth_method: "none",
    });
  });

  it("uses Matrix 42's stable device scope", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      response({
        device_code: "device-code",
        user_code: "ABCD",
        verification_uri: "https://auth.example.test/device",
        expires_in: 600,
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await startDeviceCodeLogin(OAUTH_METADATA, "client-id", "DEVICE123");

    const request = fetchMock.mock.calls[0][1] as RequestInit;
    const body = new URLSearchParams(String(request.body));
    expect(body.get("scope")).toBe("urn:matrix:client:api:* urn:matrix:client:device:DEVICE123");
  });
});
