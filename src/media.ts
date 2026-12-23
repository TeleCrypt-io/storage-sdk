import { MatrixError, type MatrixClient } from "matrix-js-sdk";
import { Method } from "matrix-js-sdk/lib/http-api/method.js";
import { ClientPrefix } from "matrix-js-sdk/lib/http-api/prefix.js";
import { StorageError } from "./core/errors.js";

/** One physical deletion path for normal deletes and cancelled uploads.
 * The server acknowledges only after original bytes and thumbnails are gone.
 * A missing media object is an idempotent success, including retries after redaction failure.
 */
export async function deleteOwnedMedia(client: MatrixClient, mediaUri: string, signal?: AbortSignal): Promise<void> {
  const match = /^mxc:\/\/([^/]+)\/([A-Za-z]{24})$/u.exec(mediaUri);
  if (!match) throw new StorageError("invalid media identifier");
  if (match[1] !== client.getDomain()) throw new StorageError("cannot delete remote media");
  try {
    await client.http.authedRequest(Method.Delete, `/media/${encodeURIComponent(match[2])}`, undefined, undefined,
      { prefix: "/_matrix/client/unstable/io.telecrypt", abortSignal: signal });
  } catch (error) {
    if (!(error instanceof MatrixError && error.httpStatus === 404 && error.errcode === "M_NOT_FOUND")) {
      throw error;
    }
  }
}

export async function redactFile(client: MatrixClient, roomId: string, fileId: string, signal?: AbortSignal): Promise<void> {
  const path = `/rooms/${encodeURIComponent(roomId)}/redact/${encodeURIComponent(fileId)}/${encodeURIComponent(client.makeTxnId())}`;
  await client.http.authedRequest(Method.Put, path, undefined, {}, { prefix: ClientPrefix.V3, abortSignal: signal });
}
