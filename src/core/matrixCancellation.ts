import type { MatrixClient } from "matrix-js-sdk";
import { StorageError } from "./errors.js";

const metadataRequestSignals = new WeakMap<MatrixClient, Map<string, { signal: AbortSignal; timeoutMs: number }>>();
const metadataSchedulers = new WeakMap<NonNullable<MatrixClient["scheduler"]>, Map<string, AbortSignal>>();

/** Matrix 42 sendEvent accepts no AbortSignal and scheduler.queueEvent has no
 * cancellation hook. Bind only this transaction's native HTTP abortSignal and
 * remove queued sends on abort; never abort the shared client's other requests. */
export function registerMetadataRequest(client: MatrixClient, transactionId: string, signal: AbortSignal, timeoutMs: number): () => void {
  let signals = metadataRequestSignals.get(client);
  if (!signals) {
    signals = new Map();
    const transport = client.http;
    const original = transport.authedRequest.bind(transport);
    const registered = signals;
    transport.authedRequest = (method, path, query, body, options) => {
      const key = path.split("/").at(-1);
      const request = key ? registered.get(decodeURIComponent(key)) : undefined;
      return original(method, path, query, body,
        request ? { ...options, abortSignal: request.signal, localTimeoutMs: request.timeoutMs } : options);
    };
    metadataRequestSignals.set(client, signals);
  }
  const scheduler = client.scheduler;
  let queuedSignals = scheduler && metadataSchedulers.get(scheduler);
  if (scheduler && !queuedSignals) {
    queuedSignals = new Map();
    const registered = queuedSignals;
    const queueEvent = scheduler.queueEvent.bind(scheduler);
    scheduler.queueEvent = (event) => {
      const pending = queueEvent(event);
      const transaction = event.getTxnId();
      const requestSignal = transaction ? registered.get(transaction) : undefined;
      if (!pending || !requestSignal) return pending;
      return new Promise((resolve, reject) => {
        const abort = () => {
          const queue = scheduler.getQueueForEvent(event);
          if (queue && queue.findIndex((candidate) => candidate.getId() === event.getId()) > 0 &&
              scheduler.removeEventFromQueue(event)) {
            requestSignal.removeEventListener("abort", abort);
            reject(new StorageError("operation cancelled"));
          }
        };
        requestSignal.addEventListener("abort", abort, { once: true });
        if (requestSignal.aborted) queueMicrotask(abort);
        pending.then(resolve, reject).finally(() => requestSignal.removeEventListener("abort", abort));
      });
    };
    metadataSchedulers.set(scheduler, queuedSignals);
  }
  signals.set(transactionId, { signal, timeoutMs });
  queuedSignals?.set(transactionId, signal);
  return () => { signals.delete(transactionId); queuedSignals?.delete(transactionId); };
}

