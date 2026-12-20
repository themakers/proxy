# roundproxy

A universal proxy on Cloudflare Workers, with clients for Go and for
Node.js/Bun.

A Worker has two ways out to the internet, and roundproxy uses both:

* **tunnel** (`connect()`): any TCP connection, TLS end to end — the client
  talks TLS to the target itself; HTTP/2, gRPC, WebSocket, any port, IP
  addresses as targets;
* **relay** (`fetch()`): HTTP(S) requests, also to sites behind Cloudflare,
  which the tunnel cannot reach.

The clients go through the tunnel and switch a target to the relay when the
tunnel refuses it. The wire protocol is in [PROTOCOL.md](PROTOCOL.md).

## Deploy your own

Needs a Cloudflare account; the tunnel needs Workers Paid (see Limits).

```sh
git clone https://github.com/themakers/roundproxy && cd roundproxy
npm install
cp wrangler.example.jsonc wrangler.jsonc   # set account_id, name
printf '{"ALLOWED_CLIENT_IPS":"203.0.113.10","CLIENT_TOKENS":"alice:%s"}' \
  "$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=')" > secrets.json
npx wrangler deploy --secrets-file secrets.json && rm secrets.json
```

Access (both may be used together, either admits):

* `ALLOWED_CLIENT_IPS` — comma-separated client IP addresses: servers;
* `CLIENT_TOKENS` — comma-separated `name:token` pairs, one per person or
  program; tokens are `[A-Za-z0-9_-]+`. The name appears in the Worker's logs,
  the token never does.

With neither set, nobody is admitted. To add or revoke a token, deploy again
with the new list.

Or deploy from your own repository: depend on
`"@themakers/roundproxy": "github:themakers/roundproxy#v0.1.0"` and point
`main` at a file with `export { default } from "@themakers/roundproxy/worker";`.

## Go

```go
client, err := roundproxy.New(roundproxy.Options{
	BaseURL: "https://roundproxy.example.workers.dev",
	Token:   token, // not needed when admitted by IP
})
httpClient := &http.Client{Transport: client}   // HTTP(S), tunnel or relay
conn, err := client.DialContext(ctx, "tcp", "db.example.com:5432") // TCP
```

`Options.TLSClientConfig` sets TLS to targets reached through the tunnel
(custom roots, client certificates). A failure of roundproxy itself is a
`roundproxy.RelayError` with a code from PROTOCOL.md or one of
`relay_unrecognized` (a response of the Cloudflare platform, not of
roundproxy), `tunnel_unavailable` (no WebSocket to the Worker),
`protocol_error`.

## Node.js and Bun

```json
"dependencies": { "@themakers/roundproxy": "github:themakers/roundproxy#v0.1.0" },
"trustedDependencies": ["@themakers/roundproxy"]
```

The package is built on install (`prepare`); Bun runs it only for packages in
`trustedDependencies`.

```ts
import { Roundproxy } from "@themakers/roundproxy";

const proxy = await Roundproxy.open({ url: "https://roundproxy.example.workers.dev", token });
const response = await proxy.fetch("https://api.example.com/items");  // tunnel or relay
const socket = await proxy.connect("db.example.com", 5432);           // TCP, a Duplex
proxy.url;  // a local HTTP proxy for other libraries and HTTPS_PROXY of child processes
await proxy.close();
```

`Roundproxy.open` starts a proxy on `127.0.0.1` with random credentials:
`fetch` of Bun and undici (on Node.js) go through it. Through `proxy.url`
targets behind Cloudflare are reachable over plain HTTP only — HTTPS through a
proxy is end-to-end TLS, which the relay cannot carry. Failures of roundproxy
are `RoundproxyError` with the codes listed for Go.

## Limits

These come from the platform:

* **Workers Paid for the tunnel.** Every tunnel message costs CPU time; Free
  allows 10 ms per request. The example config raises the limit to 5 min.
* **Targets behind Cloudflare** are reachable over HTTP(S) only, through the
  relay, where TLS ends in the Worker and Cloudflare sees the request.
* **Refused by the platform:** port 25, private networks, `localhost`; no UDP.
* **No half-close** in the tunnel: the end of either direction ends both.
* **Long connections end** when Cloudflare updates its runtime (up to 20 min
  of grace) and after 100 s idle; clients reconnect.
* **Egress addresses** are Cloudflare's; the relay adds a `CF-Worker` header.
* **No backpressure** from the target to the client inside the Worker: a fast
  target and a slow client buffer in the Worker's memory (128 MB).

## Development

```sh
npm install
npm run typecheck
npm test                       # Worker (workerd) and Node.js client
npm run test:bun               # the client under Bun
go test ./...
npm run test:integration       # the real Worker under wrangler dev, both clients
```
