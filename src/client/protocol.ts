// The client side of PROTOCOL.md: header names and failures.

export const targetHeader = "X-Roundproxy-Target";
export const tokenHeader = "X-Roundproxy-Token";
export const redirectHeader = "X-Roundproxy-Redirect";
export const errorHeader = "X-Roundproxy-Error";
export const upstreamHeader = "X-Roundproxy-Upstream";

// A failure of roundproxy itself, as opposed to a response of the target.
// `code` is a code from PROTOCOL.md or `relay_unrecognized`: a response that
// did not come from roundproxy (an error of the Cloudflare platform).
export class RoundproxyError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(code: string, status?: number) {
    super(status === undefined ? `roundproxy failed: ${code}` : `roundproxy failed: status ${status}, code ${code}`);
    this.name = "RoundproxyError";
    this.code = code;
    this.status = status;
  }
}

export const targetForbidden = "target_forbidden";
