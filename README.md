# proxy

A universal proxy on Cloudflare Workers, with clients for Go and for
Node.js/Bun.

One address, two modes:

* **tunnel** — any TCP connection, TLS end to end: the client talks TLS to the
  target itself. HTTP/2, gRPC, WebSocket, any port, IP addresses as targets.
  The clients use the tunnel for everything.
* **relay** — one HTTP(S) request per call, for clients that can only make HTTP
  requests (curl, edge runtimes). TLS to the target ends in the Worker.

`connect()` inside a Worker may not reach Cloudflare's own addresses — and many
services sit behind Cloudflare. Tunnels the platform refuses leave through an
egress container instead (a Cloudflare Container run by a Durable Object), so
every address is reachable with TLS end to end. The wire protocol is in
[PROTOCOL.md](PROTOCOL.md).

## Deploy your own

Needs a Cloudflare account on Workers Paid (tunnels and containers) and Docker
where you deploy from: wrangler builds the container image.

```sh
git clone https://github.com/themakers/proxy && cd proxy
npm install
cp wrangler.example.jsonc wrangler.jsonc   # set account_id, name, CONTAINER_LOCATION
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

Egress (variables in `wrangler.jsonc`):

* `CONTAINER_EGRESS` — `forbidden` (default): the container takes the tunnels
  `connect()` refuses; `all`: every tunnel goes through the container (one
  egress region for everything); `none`: no container — drop the
  `containers`, `durable_objects` and `exports` sections; targets behind
  Cloudflare are then reachable through the relay only.
* `CONTAINER_LOCATION` — where the container runs, hence the egress region of
  its tunnels: `weur`, `eeur`, `enam`, `wnam`, `apac`, `oc`, … Services that
  allow some countries only see this region.

The container sleeps after 10 minutes without tunnels; the first tunnel after
that waits for it to start (a few seconds).

Or deploy from your own repository: depend on
`"@themakers/proxy": "git+https://github.com/themakers/proxy.git#v0.2.0"`, point
`main` at a file with `export { default, Egress } from "@themakers/proxy/worker";`
and the container's `dockerfile` at
`node_modules/@themakers/proxy/egress/Dockerfile`.

## Go

```go
client, err := proxy.New(proxy.Options{
	URL:   "https://proxy.example.workers.dev",
	Token: token, // not needed when admitted by IP
})
httpClient := &http.Client{Transport: client}                      // HTTP(S)
conn, err := client.DialContext(ctx, "tcp", "db.example.com:5432") // TCP
```

`Options.TLSClientConfig` sets TLS to the targets (custom roots, client
certificates). A failure of the proxy itself is a `proxy.Error` with a code
from PROTOCOL.md or one of `tunnel_unavailable` (no WebSocket to the Worker),
`protocol_error`.

## Node.js and Bun

```json
"dependencies": { "@themakers/proxy": "git+https://github.com/themakers/proxy.git#v0.2.0" },
"trustedDependencies": ["@themakers/proxy"]
```

The package is built on install (`prepare`); Bun runs it only for packages in
`trustedDependencies`.

```ts
import { ProxyClient } from "@themakers/proxy";

const proxy = await ProxyClient.open({ url: "https://proxy.example.workers.dev", token });
const response = await proxy.fetch("https://api.example.com/items");
const socket = await proxy.connect("db.example.com", 5432);  // TCP, a Duplex
proxy.url;  // a local HTTP proxy: other libraries, HTTPS_PROXY of child processes
await proxy.close();
```

`ProxyClient.open` starts an HTTP proxy on `127.0.0.1` with random credentials;
`fetch` of Bun and undici (on Node.js) go through it. It takes `CONNECT` and
plain HTTP alike, both through the tunnel, so any program that honors
`HTTPS_PROXY` works through it with TLS end to end — for example
`HTTPS_PROXY=$url NO_PROXY=localhost,127.0.0.1 claude`. Failures of the proxy
are `ProxyError` with the codes listed for Go.

## Relay from anything that speaks HTTP

```sh
curl -H "X-Proxy-Token: $TOKEN" -H "X-Proxy-Target: https://api.example.com/items" \
  https://proxy.example.workers.dev
```

## Limits

These come from the platform:

* **Workers Paid.** Every tunnel message costs CPU time; Free allows 10 ms
  per request and has no containers. The example config raises the limit to
  5 min.
* **Refused by `connect()`:** port 25, private networks, `localhost`;
  Cloudflare's addresses go through the container. No UDP.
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
go test ./... && (cd egress && go test ./...)
npm run test:integration       # the real Worker under wrangler dev, both clients;
                               # the egress container too (needs Docker)
```
