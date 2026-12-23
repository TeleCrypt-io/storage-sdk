import { StorageError } from "./errors.js";
import { applyRefreshedTokens, validateOidcEndpoint } from "./oidc.js";
import { sanitizeDiagnosticText as safeDiagnosticText, sanitizeDiagnosticError } from "./diagnostics.js";
import { cancelResponseBody, readResponseBody, ResponseBodyReadError, partialResponseBody } from "./http.js";
const isOpaqueValue = (value: unknown): value is string => typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/u.test(value);
async function consumeLogoutResponse(
  response: Response,
  readSignal: AbortSignal,
  operation: string,
): Promise<string> {
  try {
    const body = await readResponseBody(response, readSignal, {
      abortError: () => new StorageError(`${operation} response read cancelled`),
    });
    return new TextDecoder().decode(body.bytes);
  } catch (error) {
    if (!(error instanceof ResponseBodyReadError)) throw error;
    const partialText = safeDiagnosticText(new TextDecoder().decode(partialResponseBody(error)));
    throw new StorageError(`${operation} response body could not be read (HTTP ${response.status})`, {
      cause: new Error(
        `${operation} response body: ${partialText || "<empty>"}`,
        { cause: error.cause === undefined ? undefined : sanitizeDiagnosticError(error.cause) },
      ),
    });
  }
}

function responseBodyFailure(operation: string, status: number, text: string, cause?: unknown): StorageError {
  return new StorageError(`${operation} failed (HTTP ${status})`, {
    cause: text === ""
      ? (cause === undefined ? undefined : sanitizeDiagnosticError(cause))
      : new Error(`${operation} response body: ${safeDiagnosticText(text)}`, { cause: cause === undefined ? undefined : sanitizeDiagnosticError(cause) }),
  });
}

function parseLogoutJson(operation: string, status: number, text: string): unknown {
  if (text === "") throw responseBodyFailure(operation, status, text);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw responseBodyFailure(operation, status, text, error);
  }
}

function isUnknownAccessTokenResponse(status: number, body: unknown): boolean {
  return (
    status === 401 &&
    Boolean(body) &&
    typeof body === "object" &&
    (body as { errcode?: unknown }).errcode === "M_UNKNOWN_TOKEN"
  );
}

function safeLogoutRequestFailure(error: unknown): StorageError {
  const primary = error instanceof AggregateError ? error.errors[0] : undefined;
  const message = primary instanceof StorageError ? primary.message : "server logout request failed";
  return new StorageError(message, { cause: sanitizeDiagnosticError(error) });
}

export interface LogoutCredentials {
  homeserver: string;
  matrixServerName?: string;
  accessToken: string;
  oidcIssuer: string;
  refreshToken?: string;
  oidcClientId?: string;
  oidcTokenEndpoint?: string;
  oidcRevocationEndpoint?: string;
}

export type RefreshedLogoutCredentials = LogoutCredentials & {
  refreshToken: string;
  oidcClientId: string;
  oidcTokenEndpoint: string;
};

function refreshedCredentials(
  session: LogoutCredentials,
  body: unknown,
): RefreshedLogoutCredentials {
  if (!body || typeof body !== "object") throw new StorageError("OIDC refresh response is invalid");
  const response = body as { access_token?: unknown; refresh_token?: unknown };
  if (!isOpaqueValue(response.access_token)) {
    throw new StorageError("OIDC refresh response contained an invalid access token");
  }
  const nextRefresh = response.refresh_token ?? session.refreshToken;
  if (!isOpaqueValue(nextRefresh)) {
    throw new StorageError("OIDC refresh response contained an invalid refresh token");
  }
  if (!isOpaqueValue(session.oidcClientId) || typeof session.oidcTokenEndpoint !== "string") {
    throw new StorageError("persisted OIDC refresh state is incomplete");
  }
  return {
    ...applyRefreshedTokens(session, { accessToken: response.access_token, refreshToken: nextRefresh }),
    oidcIssuer: session.oidcIssuer,
    refreshToken: nextRefresh,
    oidcClientId: session.oidcClientId,
    oidcTokenEndpoint: session.oidcTokenEndpoint,
    oidcRevocationEndpoint: session.oidcRevocationEndpoint,
  };
}

/** Revokes the server session without ever including the access token in an
 * error. Local state must remain until this request succeeds. */
export async function requestServerLogout(
  session: LogoutCredentials,
  timeoutMs = 10_000,
  externalSignal?: AbortSignal,
  onRefreshed?: (credentials: RefreshedLogoutCredentials) => void | Promise<void>,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new StorageError("server logout timeout must be positive");
  }
  if (!isOpaqueValue(session.accessToken)) {
    throw new StorageError("server logout token is invalid");
  }

  const trustedHomeserver = validateOidcEndpoint(session.homeserver, "homeserver");
  validateOidcEndpoint(session.oidcIssuer, "OIDC issuer");
  const revocationEndpoint = session.oidcRevocationEndpoint !== undefined
    ? validateOidcEndpoint(session.oidcRevocationEndpoint, "OIDC revocation endpoint")
    : undefined;
  if (revocationEndpoint !== undefined && !isOpaqueValue(session.oidcClientId)) {
    throw new StorageError("persisted OIDC revocation state is incomplete: the original OAuth client ID is unavailable; end this session in account settings");
  }
  if (revocationEndpoint && new URL(revocationEndpoint).origin !== new URL(session.oidcIssuer).origin) throw new StorageError("OIDC revocation endpoint does not match issuer origin");
  const base = new URL(trustedHomeserver);
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const endpoint = validateOidcEndpoint(
    new URL("_matrix/client/v3/logout", base).toString(),
    "logout endpoint",
  );
  const controller = new AbortController();
  let boundaryError: StorageError | undefined;
  let acceptRefreshedCredentials = true;
  let rejectBoundary!: (error: StorageError) => void;
  const boundary = new Promise<never>((_, reject) => {
    rejectBoundary = reject;
  });
  const onExternalAbort = () => {
    if (boundaryError) return;
    acceptRefreshedCredentials = false;
    boundaryError = new StorageError("server logout cancelled");
    controller.abort(externalSignal?.reason);
    rejectBoundary(boundaryError);
  };
  externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
  if (externalSignal?.aborted) {
    externalSignal.removeEventListener("abort", onExternalAbort);
    throw new StorageError("server logout cancelled");
  }
  const timer = setTimeout(() => {
    if (boundaryError) return;
    acceptRefreshedCredentials = false;
    boundaryError = new StorageError("server logout request timed out");
    controller.abort(boundaryError);
    rejectBoundary(boundaryError);
  }, timeoutMs);
  const requestLogout = async (
    accessToken: string,
  ): Promise<{ status: number; bodyText: string }> => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}` },
      credentials: "omit",
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.url !== endpoint) {
      const error = new StorageError("server logout redirected unexpectedly");
      controller.abort(error);
      cancelResponseBody(response);
      throw error;
    }
    const bodyText = await consumeLogoutResponse(response, controller.signal, "server logout");
    return { status: response.status, bodyText };
  };
  const requestOidcRevocation = async (token: string, hint: string): Promise<void> => {
    const response = await fetchImpl(revocationEndpoint!, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        token,
        token_type_hint: hint,
        client_id: session.oidcClientId!,
      }),
      credentials: "omit",
      redirect: "manual",
      signal: controller.signal,
    });
    if (response.url !== revocationEndpoint) {
      const error = new StorageError("OIDC revocation redirected unexpectedly");
      controller.abort(error);
      cancelResponseBody(response);
      throw error;
    }
    if (response.status === 200) { cancelResponseBody(response); return; }
    const bodyText = await consumeLogoutResponse(response, controller.signal, "OIDC revocation");
    if (response.status !== 200) {
      throw responseBodyFailure("OIDC revocation", response.status, bodyText);
    }
  };
  const operation = (async () => {
    if (revocationEndpoint !== undefined) {
      const results = await Promise.allSettled([
        requestOidcRevocation(session.accessToken, "access_token"),
        ...(session.refreshToken ? [requestOidcRevocation(session.refreshToken, "refresh_token")] : []),
      ]);
      const failures = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (failures.length) throw new AggregateError(failures.map((r) => r.reason), "token revocation incomplete; retain credentials and retry logout");
      return;
    }
    let credentials: LogoutCredentials = session;
    let logoutResponse = await requestLogout(credentials.accessToken);
    if (logoutResponse.status === 200 || logoutResponse.status === 204) return;
    if (logoutResponse.status !== 401) {
      throw responseBodyFailure("server logout", logoutResponse.status, logoutResponse.bodyText);
    }
    const logoutBody = parseLogoutJson("server logout", logoutResponse.status, logoutResponse.bodyText);
    if (!isUnknownAccessTokenResponse(logoutResponse.status, logoutBody)) {
      throw responseBodyFailure("server logout", logoutResponse.status, logoutResponse.bodyText);
    }

    if (!credentials.refreshToken) return;
    if (!credentials.oidcClientId || !credentials.oidcTokenEndpoint) {
      throw new StorageError("access token is no longer valid but live refresh state is incomplete");
    }
    const tokenEndpoint = validateOidcEndpoint(
      credentials.oidcTokenEndpoint,
      "OIDC token endpoint",
    );
    if (new URL(tokenEndpoint).origin !== new URL(credentials.oidcIssuer).origin) throw new StorageError("OIDC token endpoint does not match issuer origin");
    const refreshResponse = await fetchImpl(tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: credentials.refreshToken,
        client_id: credentials.oidcClientId,
      }),
      credentials: "omit",
      redirect: "manual",
      signal: controller.signal,
    });
    if (refreshResponse.url !== tokenEndpoint) {
      const error = new StorageError("OIDC token refresh redirected unexpectedly");
      controller.abort(error);
      cancelResponseBody(refreshResponse);
      throw error;
    }
    const refreshText = await consumeLogoutResponse(refreshResponse, controller.signal, "OIDC token refresh");
    if (refreshResponse.status === 400 && refreshText !== "") {
      try {
        const body = JSON.parse(refreshText) as unknown;
        if (body && typeof body === "object" &&
            (body as { error?: unknown }).error === "invalid_grant") return;
      } catch {
        // The ordinary HTTP error below includes the malformed body and status.
      }
    }
    if (refreshResponse.status !== 200) {
      throw responseBodyFailure("OIDC token refresh", refreshResponse.status, refreshText);
    }
    const refreshBody = parseLogoutJson("OIDC token refresh", refreshResponse.status, refreshText);
    try {
      credentials = refreshedCredentials(credentials, refreshBody);
    } catch (error) {
      throw responseBodyFailure("OIDC token refresh", refreshResponse.status, refreshText, error);
    }
    if (acceptRefreshedCredentials) {
      await onRefreshed?.(credentials as RefreshedLogoutCredentials);
    }
    logoutResponse = await requestLogout(credentials.accessToken);
    if (logoutResponse.status !== 200 && logoutResponse.status !== 204) {
      throw responseBodyFailure("server logout", logoutResponse.status, logoutResponse.bodyText);
    }
  })();
  try {
    await Promise.race([operation, boundary]);
    if (boundaryError) throw boundaryError;
    if (externalSignal?.aborted) throw new StorageError("server logout cancelled");
  } catch (error) {
    if (boundaryError) {
      acceptRefreshedCredentials = false;
      throw boundaryError;
    }
    if (externalSignal?.aborted) {
      throw new StorageError("server logout cancelled", { cause: error });
    }
    if (error instanceof StorageError) throw error;
    throw safeLogoutRequestFailure(error);
  } finally {
    clearTimeout(timer);
    acceptRefreshedCredentials = false;
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }
}
