// The client side of PROTOCOL.md: header names and failures.

export const targetHeader = "X-Proxy-Target";
export const tokenHeader = "X-Proxy-Token";
// Set by the local proxy on its own failures.
export const errorHeader = "X-Proxy-Error";

// A failure of the proxy itself, as opposed to one of the target. `code` is a
// code from PROTOCOL.md, `tunnel_unavailable` (no WebSocket to the Worker) or
// `protocol_error`.
export class ProxyError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`proxy failed: ${code}`);
    this.name = "ProxyError";
    this.code = code;
  }
}
