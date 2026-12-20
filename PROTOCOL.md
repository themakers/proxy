# proxy protocol

A proxy deployment is one Cloudflare Worker at one address. The path plays no
part: the request itself tells the mode.

* **Tunnel** — a WebSocket handshake. Carries any TCP byte stream; the client
  talks TLS (or anything else) to the target itself, end to end.
* **Relay** — any other request. Carries one HTTP(S) request; TLS to the target
  ends in the Worker. For clients that can only make HTTP requests.

The tunnel leaves the Worker one of two ways. `connect()` inside the Worker is
the cheap one, but the platform refuses it Cloudflare's own addresses — and
many services sit behind Cloudflare. The egress container (a Cloudflare
Container run by a Durable Object) reaches any address. The deployment's
`CONTAINER_EGRESS` decides:

| `CONTAINER_EGRESS` | Tunnels |
|---|---|
| `forbidden` (default) | through `connect()`; those it refuses — through the container |
| `all` | all through the container: one, predictable egress region |
| `none` | through `connect()` only; refused addresses fail with `target_forbidden` (no containers, e.g. the Workers Free plan) |

`CONTAINER_LOCATION` is the container's location hint (`weur`, `enam`, …): the
region tunnels through the container leave from.

## Compatibility

The protocol only grows: new headers and codes are added, the meaning of
existing ones never changes. Clients of v0.1 address `/tunnel` and `/proxy`:
both are just paths now, and reach the same modes.

## Access

Every request is admitted when either holds:

* the client IP (`CF-Connecting-IP`) is in the Worker secret
  `ALLOWED_CLIENT_IPS` — comma-separated addresses;
* `X-Proxy-Token` equals one of the tokens in the Worker secret
  `CLIENT_TOKENS` — comma-separated `name:token` pairs; `name` is
  `[a-z0-9-]+`, `token` is `[A-Za-z0-9_-]+`.

With neither secret set, nobody is admitted. `X-Proxy-Token` is never
passed on to a target.

## Errors

A failure of the proxy itself carries a code from this list. In the relay the
code is the value of the response header `X-Proxy-Error` (and the plain text
body); in the tunnel it is the first text message (see below).

| Code | HTTP status | Meaning |
|---|---|---|
| `client_not_allowed` | 403 | neither the IP nor a token admits the client |
| `config_invalid` | 500 | `ALLOWED_CLIENT_IPS`, `CLIENT_TOKENS` or `CONTAINER_EGRESS` is malformed, or the container binding is missing |
| `method_not_allowed` | 405 | `CONNECT` to the relay |
| `target_missing` | 400 | no `X-Proxy-Target` |
| `target_invalid` | 400 | the target does not parse |
| `target_scheme_not_allowed` | 400 | the relay's target is not `http:` or `https:` |
| `redirect_invalid` | 400 | `X-Proxy-Redirect` is not `manual`, `follow` or `error` |
| `recursive_target` | 400 | the target is this Worker |
| `target_forbidden` | 403 | `connect()` refuses the address (Cloudflare, private networks, port 25) and `CONTAINER_EGRESS` is `none` |
| `connect_failed` | 502 | the TCP connection to the target failed: DNS, refused, timeout |
| `egress_unavailable` | 502 | the egress container did not take the tunnel |
| `upstream_unavailable` | 502 | the relay's HTTP request to the target failed |

## Relay

Request: any method except `CONNECT`, without `Upgrade: websocket`.

* `X-Proxy-Target` — the absolute target URL (`http:` or `https:`).
* `X-Proxy-Redirect` — optional: `manual` (default), `follow` or `error`,
  as in the Fetch API.
* The method, the body and all other headers go to the target as they are,
  except hop-by-hop headers (`Connection` and the headers it lists,
  `Keep-Alive`, `TE`, `Trailer`, `Transfer-Encoding`, `Upgrade`,
  `Proxy-Authorization`, `Proxy-Connection`), `Host`, `Content-Length`,
  `X-Forwarded-*`, `X-Real-IP`, `CF-*` and the proxy's own headers.

Response:

* the target's response: its status, body and headers (without hop-by-hop
  headers) plus `X-Proxy-Upstream: 1`;
* or a proxy failure: `X-Proxy-Error: <code>`.

A response with neither header did not come from the proxy: it is an error of
the Cloudflare platform (for example error 1102).

```sh
curl -H "X-Proxy-Token: $TOKEN" -H "X-Proxy-Target: https://api.example.com/v1/items" \
  https://proxy.example.workers.dev
```

## Tunnel

Request: a WebSocket handshake (`wss:`).

* `X-Proxy-Target` — `host:port`; an IPv6 host is written in brackets.

Every outcome comes inside the WebSocket:

1. The proxy sends exactly one text message: `ok`, or a failure code. After a
   failure code it closes the WebSocket with status 1008.
2. After `ok`, binary messages carry the byte stream in both directions. Text
   messages after `ok` are a protocol error (close status 1003).
3. Either side closing ends the tunnel: the client closing the WebSocket closes
   the TCP connection; the target closing the TCP connection closes the
   WebSocket with status 1000, a TCP error closes it with status 1011.
   There is no half-close.
