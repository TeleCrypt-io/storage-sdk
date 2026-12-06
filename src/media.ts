import type { MatrixClient } from "matrix-js-sdk";
import { Method } from "matrix-js-sdk/lib/http-api/method.js";
import { ClientPrefix } from "matrix-js-sdk/lib/http-api/prefix.js";
import { StorageError } from "./core/errors.js";

/** redactEvent only forwards reason/with_rel_types, so use the standard API
 * directly to preserve the controller's media ID in redaction content. */
export async function redactFile(
  client: MatrixClient,
  roomId: string,
  fileId: string,
  mediaUri: string,
  signal?: AbortSignal,
): Promise<void> {
  const match = /^mxc:\/\/[^/]+\/([^/?#]+)$/u.exec(mediaUri);
  if (!match) throw new StorageError("invalid media identifier");
  const path = `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(fileId)}/${encodeURIComponent(client.makeTxnId())}`;
  await client.http.authedRequest(
    Method.Put, path, undefined,
    { "io.telecrypt.media_id": match[1] },
    { prefix: ClientPrefix.V3, abortSignal: signal },
  );
}
