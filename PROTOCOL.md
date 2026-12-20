# roundproxy protocol

A roundproxy deployment is one Cloudflare Worker with two endpoints. They exist
because a Worker has two ways out to the internet, and neither covers the other:

| | `/tunnel` — `connect()` | `/proxy` — `fetch()` |
|---|---|---|
| What passes | any TCP byte stream | HTTP(S) requests |
| TLS | end to end: the client talks TLS to the target | ends in the Worker |
| Targets behind Cloudflare | refused (`target_forbidden`) | reachable |
| IP address as a target | yes | no |
| HTTP/2, gRPC, WebSocket to the target | yes (the client speaks them) | no |

Clients use the tunnel first and fall back to the relay for HTTP(S) targets the
tunnel refuses with `target_forbidden`.

## Compatibility

The protocol only grows: new headers, codes and endpoints are added, the
meaning of existing ones never changes. An incompatible change gets a new
endpoint name.

## Access

Every request is admitted when either holds:

* the client IP (`CF-Connecting-IP`) is in the Worker secret
  `ALLOWED_CLIENT_IPS` — comma-separated addresses;
* `X-Roundproxy-Token` equals one of the tokens in the Worker secret
  `CLIENT_TOKENS` — comma-separated `name:token` pairs; `name` is
  `[a-z0-9-]+`, `token` is `[A-Za-z0-9_-]+`.

With neither secret set, nobody is admitted. `X-Roundproxy-Token` is never
passed on to a target.

## Errors

A failure of roundproxy itself carries a code from this list. On `/proxy` the
code is the value of the response header `X-Roundproxy-Error` (and the plain
text body); on `/tunnel` it is the first text message (see below).

| Code | HTTP status | Meaning |
|---|---|---|
| `client_not_allowed` | 403 | neither the IP nor a token admits the client |
| `config_invalid` | 500 | `ALLOWED_CLIENT_IPS` or `CLIENT_TOKENS` is malformed |
| `not_found` | 404 | unknown endpoint |
| `method_not_allowed` | 405 | `CONNECT` on `/proxy` |
| `upgrade_required` | 426 | `/tunnel` without `Upgrade: websocket` |
| `target_missing` | 400 | no `X-Roundproxy-Target` |
| `target_invalid` | 400 | the target does not parse |
| `target_scheme_not_allowed` | 400 | `/proxy` target is not `http:` or `https:` |
| `redirect_invalid` | 400 | `X-Roundproxy-Redirect` is not `manual`, `follow` or `error` |
| `recursive_target` | 400 | the target is this Worker |
| `target_forbidden` | 403 | the platform refuses the address: Cloudflare, private networks, port 25 |
| `connect_failed` | 502 | the TCP connection to the target failed: DNS, refused, timeout |
| `upstream_unavailable` | 502 | the HTTP request to the target failed |

## `/proxy` — HTTP relay

Request: any method except `CONNECT`, to `<base>/proxy`.

* `X-Roundproxy-Target` — the absolute target URL (`http:` or `https:`).
* `X-Roundproxy-Redirect` — optional: `manual` (default), `follow` or `error`,
  as in the Fetch API.
* The method, the body and all other headers go to the target as they are,
  except hop-by-hop headers (`Connection` and the headers it lists,
  `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`,
  `Proxy-Authorization`, `Proxy-Connection`), `Host`, `Content-Length`,
  `X-Forwarded-*`, `X-Real-IP`, `CF-*` and roundproxy's own headers.

Response:

* the target's response: its status, body and headers (without hop-by-hop
  headers) plus `X-Roundproxy-Upstream: 1`;
* or a roundproxy failure: `X-Roundproxy-Error: <code>`.

A response with neither header did not come from roundproxy: it is an error of
the Cloudflare platform (for example error 1102), and clients treat it as the
failure `relay_unrecognized`.

## `/tunnel` — TCP tunnel

Request: a WebSocket handshake to `<base>/tunnel` (`wss:`).

* `X-Roundproxy-Target` — `host:port`; an IPv6 host is written in brackets.

A request without `Upgrade: websocket` gets `426 upgrade_required`. Every other
outcome comes inside the WebSocket:

1. The Worker sends exactly one text message: `ok`, or a failure code. After a
   failure code it closes the WebSocket with status 1008.
2. After `ok`, binary messages carry the byte stream in both directions. Text
   messages after `ok` are a protocol error (close status 1003).
3. Either side closing ends the tunnel: the client closing the WebSocket closes
   the TCP connection; the target closing the TCP connection closes the
   WebSocket with status 1000, a TCP error closes it with status 1011.
   There is no half-close.
