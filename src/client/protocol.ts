// The client side of PROTOCOL.md: header names and failures.

export const targetHeader = "X-Proxy-Target";
export const tokenHeader = "X-Proxy-Token";
export const redirectHeader = "X-Proxy-Redirect";
export const errorHeader = "X-Proxy-Error";
export const upstreamHeader = "X-Proxy-Upstream";

// A failure of the proxy itself, as opposed to a response of the target.
// `code` is a code from PROTOCOL.md or `relay_unrecognized`: a response that
// did not come from the proxy (an error of the Cloudflare platform).
export class ProxyError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(code: string, status?: number) {
    super(status === undefined ? `proxy failed: ${code}` : `proxy failed: status ${status}, code ${code}`);
    this.name = "ProxyError";
    this.code = code;
    this.status = status;
  }
}

export const targetForbidden = "target_forbidden";
