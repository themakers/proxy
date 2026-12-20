// /proxy: one HTTP request through the Worker's fetch().
import {
  errorHeader,
  redirectHeader,
  RoundproxyError,
  targetHeader,
  tokenHeader,
  upstreamHeader,
} from "./protocol.js";

export interface RelayRequest {
  target: URL;
  method: string;
  headers: Headers;
  body: NonNullable<RequestInit["body"]> | null;
  redirect: NonNullable<RequestInit["redirect"]>;
  signal: AbortSignal | null;
}

// Resolves with the target's response; rejects with RoundproxyError when the
// relay itself failed.
export async function relay(endpoint: URL, token: string | undefined, request: RelayRequest): Promise<Response> {
  const headers = new Headers(request.headers);
  headers.set(targetHeader, request.target.href);
  headers.set(redirectHeader, request.redirect);
  if (token !== undefined) {
    headers.set(tokenHeader, token);
  } else {
    // admitted by IP
  }

  const response = await fetch(endpoint, {
    method: request.method,
    headers,
    body: request.body,
    redirect: "manual",
    signal: request.signal,
    // a stream body needs it; other bodies ignore it
    duplex: "half",
  } as RequestInit);

  const code = response.headers.get(errorHeader);
  if (response.headers.get(upstreamHeader) === "1") {
    return response;
  } else if (code !== null) {
    await response.body?.cancel();
    throw new RoundproxyError(code, response.status);
  } else {
    await response.body?.cancel();
    throw new RoundproxyError("relay_unrecognized", response.status);
  }
}
