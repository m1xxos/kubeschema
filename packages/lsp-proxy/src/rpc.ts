import {
  CancellationToken,
  ParameterStructures,
  type MessageConnection,
} from 'vscode-jsonrpc/node.js';

export type RawParams = unknown[] | object | undefined;

/**
 * Re-send a request exactly as it arrived.
 *
 * vscode-jsonrpc re-encodes parameters on the way out: an object is sent by name, anything else
 * is wrapped in a positional array. Forwarding a message we received therefore has to restore the
 * original structure explicitly, or `custom/schema/request` — whose parameter is a bare string —
 * would arrive at the other side double-wrapped.
 */
export function forwardRequest(
  connection: MessageConnection,
  method: string,
  params: RawParams,
  token: CancellationToken,
): Promise<unknown> {
  if (params === undefined) return connection.sendRequest(method, token);
  if (Array.isArray(params)) {
    return connection.sendRequest(method, ParameterStructures.byPosition, ...params, token);
  }
  return connection.sendRequest(method, ParameterStructures.byName, params, token);
}

/** Notification counterpart of {@link forwardRequest}. */
export function forwardNotification(connection: MessageConnection, method: string, params: RawParams): void {
  if (params === undefined) {
    void connection.sendNotification(method);
    return;
  }
  if (Array.isArray(params)) {
    void connection.sendNotification(method, ParameterStructures.byPosition, ...params);
    return;
  }
  void connection.sendNotification(method, ParameterStructures.byName, params);
}

/**
 * Unwrap a parameter that may arrive either bare or positionally wrapped.
 *
 * yaml-language-server sends `custom/schema/request` with a bare string, which vscode-jsonrpc
 * puts on the wire as a one-element array. Accepting both keeps us honest against other clients
 * and future versions.
 */
export function firstParam(params: RawParams): unknown {
  return Array.isArray(params) ? params[0] : params;
}
