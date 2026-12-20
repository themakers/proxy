// proxy Worker: one address, two modes — a WebSocket upgrade is a TCP tunnel,
// any other request is an HTTP relay. The protocol is described in
// PROTOCOL.md. The entry module is index.ts: a Worker's entry may export
// handlers and Durable Object classes only.

export interface Env {
  ALLOWED_CLIENT_IPS?: string;
  CLIENT_TOKENS?: string;
  // forbidden (default) | all | none: which tunnels leave through the container
  CONTAINER_EGRESS?: string;
  // locationHint of the container's Durable Object, e.g. weur
  CONTAINER_LOCATION?: string;
  EGRESS?: DurableObjectNamespace;
}

// The Worker's ways out, injectable for tests.
export interface Upstream {
  fetch(input: URL, init: RequestInit): Promise<Response>;
  connect(address: SocketAddress, options: SocketOptions): Socket;
  // Hands a tunnel request to the egress container; resolves with its answer.
  egress(request: Request, env: Env): Promise<Response>;
}

// Which tunnels leave through the egress container rather than connect():
// those the platform refuses to connect() (Cloudflare's addresses), all, none.
export type EgressMode = "forbidden" | "all" | "none";

export const targetHeader = "X-Proxy-Target";
export const tokenHeader = "X-Proxy-Token";
export const redirectHeader = "X-Proxy-Redirect";
export const errorHeader = "X-Proxy-Error";
export const upstreamHeader = "X-Proxy-Upstream";

export type ErrorCode =
  | "client_not_allowed"
  | "config_invalid"
  | "method_not_allowed"
  | "target_missing"
  | "target_invalid"
  | "target_scheme_not_allowed"
  | "redirect_invalid"
  | "recursive_target"
  | "target_forbidden"
  | "connect_failed"
  | "egress_unavailable"
  | "upstream_unavailable";

const errorStatus: Record<ErrorCode, number> = {
  client_not_allowed: 403,
  config_invalid: 500,
  method_not_allowed: 405,
  target_missing: 400,
  target_invalid: 400,
  target_scheme_not_allowed: 400,
  redirect_invalid: 400,
  recursive_target: 400,
  target_forbidden: 403,
  connect_failed: 502,
  egress_unavailable: 502,
  upstream_unavailable: 502,
};

// Headers that describe one connection, not the message (RFC 9110 §7.6.1),
// plus those that would leak the client or the proxy itself to the target.
const hopByHopHeaders = [
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

// Added by Cloudflare's edge on the way to this Worker, not by the client.
const edgeHeaders = [
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-connecting-o2o",
  "cf-ew-via",
  "cf-ipcountry",
  "cf-pseudo-ipv4",
  "cf-ray",
  "cf-visitor",
  "cf-worker",
  "cdn-loop",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
];

const requestOnlyHeaders = [
  ...edgeHeaders,
  "content-length",
  "host",
  targetHeader.toLowerCase(),
  tokenHeader.toLowerCase(),
  redirectHeader.toLowerCase(),
];

const responseOnlyHeaders = [
  "content-length",
  errorHeader.toLowerCase(),
  upstreamHeader.toLowerCase(),
];

type Client = { kind: "ip"; ip: string } | { kind: "token"; name: string };

class ConfigError extends Error {}

// The path plays no part: the request itself tells the mode.
export function createWorker(upstream: Upstream): ExportedHandler<Env> {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      const access = await admit(request, env);

      // the tunnel reports every outcome inside the WebSocket, refusals too
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        return tunnel(upstream, request, url, access, env);
      } else if (typeof access === "string") {
        return failure(access);
      } else {
        return relay(upstream, request, url, access);
      }
    },
  };
}

export function egressMode(env: Env): EgressMode {
  const mode = env.CONTAINER_EGRESS ?? "forbidden";
  if (mode !== "forbidden" && mode !== "all" && mode !== "none") {
    throw new ConfigError("CONTAINER_EGRESS: forbidden, all or none");
  } else if (mode !== "none" && env.EGRESS === undefined) {
    throw new ConfigError(`CONTAINER_EGRESS=${mode} needs the EGRESS Durable Object binding`);
  } else {
    return mode;
  }
}

//
// Access
//

async function admit(request: Request, env: Env): Promise<Client | "client_not_allowed" | "config_invalid"> {
  try {
    return (await authenticate(request, env)) ?? "client_not_allowed";
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(JSON.stringify({ event: "config_invalid", message: error.message }));
      return "config_invalid";
    } else {
      throw error;
    }
  }
}

async function authenticate(request: Request, env: Env): Promise<Client | undefined> {
  const allowedIPs = parseList(env.ALLOWED_CLIENT_IPS).map((ip) => ip.toLowerCase());
  const tokens = parseTokens(env.CLIENT_TOKENS);
  const ip = request.headers.get("CF-Connecting-IP")?.trim().toLowerCase();
  const token = request.headers.get(tokenHeader);

  if (ip !== undefined && allowedIPs.includes(ip)) {
    return { kind: "ip", ip };
  } else if (token !== null) {
    const name = await findToken(tokens, token);
    return name === undefined ? undefined : { kind: "token", name };
  } else {
    return undefined;
  }
}

function parseList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");
}

function parseTokens(value: string | undefined): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const pair of parseList(value)) {
    const match = /^([a-z0-9-]+):([A-Za-z0-9_-]+)$/.exec(pair);
    if (match === null) {
      throw new ConfigError("CLIENT_TOKENS: every entry must be name:token");
    } else if (tokens.has(match[1])) {
      throw new ConfigError(`CLIENT_TOKENS: duplicate name ${match[1]}`);
    } else {
      tokens.set(match[1], match[2]);
    }
  }
  return tokens;
}

// Compares digests, so every comparison takes the same time whatever the
// lengths and contents of the tokens.
async function findToken(tokens: Map<string, string>, token: string): Promise<string | undefined> {
  const presented = await digest(token);
  let found: string | undefined;
  for (const [name, expected] of tokens) {
    if (crypto.subtle.timingSafeEqual(presented, await digest(expected))) {
      found = name;
    } else {
      // keep comparing: the time must not depend on which token matched
    }
  }
  return found;
}

async function digest(value: string): Promise<ArrayBuffer> {
  return crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
}

function clientLabel(client: Client): string {
  switch (client.kind) {
    case "ip":
      return `ip:${client.ip}`;
    case "token":
      return `token:${client.name}`;
    default:
      return assertNever(client);
  }
}

//
// Relay: any request without a WebSocket upgrade
//

interface RelayRequest {
  target: URL;
  redirect: "manual" | "follow" | "error";
}

async function relay(upstream: Upstream, request: Request, url: URL, client: Client): Promise<Response> {
  const parsed = parseRelayRequest(request, url);
  if (typeof parsed === "string") {
    return failure(parsed);
  } else {
    return forward(upstream, request, parsed, client);
  }
}

function parseRelayRequest(request: Request, url: URL): RelayRequest | ErrorCode {
  const target = request.headers.get(targetHeader);
  const redirect = request.headers.get(redirectHeader) ?? "manual";

  if (request.method === "CONNECT") {
    return "method_not_allowed";
  } else if (target === null) {
    return "target_missing";
  } else if (!URL.canParse(target)) {
    return "target_invalid";
  } else if (redirect !== "manual" && redirect !== "follow" && redirect !== "error") {
    return "redirect_invalid";
  } else {
    const parsed = new URL(target);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "target_scheme_not_allowed";
    } else if (parsed.host === url.host) {
      return "recursive_target";
    } else {
      return { target: parsed, redirect };
    }
  }
}

async function forward(
  upstream: Upstream,
  request: Request,
  { target, redirect }: RelayRequest,
  client: Client,
): Promise<Response> {
  console.log(JSON.stringify({ event: "relay", client: clientLabel(client), target: target.origin }));

  const body = request.method === "GET" || request.method === "HEAD" ? undefined : request.body;
  try {
    const response = await upstream.fetch(target, {
      method: request.method,
      headers: cleanHeaders(request.headers, requestOnlyHeaders),
      body,
      redirect,
    });

    const headers = cleanHeaders(response.headers, responseOnlyHeaders);
    headers.set(upstreamHeader, "1");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  } catch (error) {
    console.error(JSON.stringify({
      event: "upstream_unavailable",
      client: clientLabel(client),
      target: target.origin,
      message: String(error),
    }));
    return failure("upstream_unavailable");
  }
}

function cleanHeaders(source: Headers, extra: string[]): Headers {
  const listed = (source.get("connection") ?? "")
    .split(",")
    .map((name) => name.trim().toLowerCase())
    .filter((name) => name !== "");
  const removed = new Set([...hopByHopHeaders, ...extra, ...listed]);

  const clean = new Headers();
  for (const [name, value] of source) {
    if (removed.has(name)) {
      // hop-by-hop, the edge's or the proxy's own
    } else {
      clean.append(name, value);
    }
  }
  return clean;
}

//
// Tunnel: a WebSocket upgrade
//

interface TunnelRequest {
  request: Request;
  env: Env;
  client: Client;
  target: SocketAddress;
  // host:port, for logs
  label: string;
}

async function tunnel(
  upstream: Upstream,
  request: Request,
  url: URL,
  access: Client | ErrorCode,
  env: Env,
): Promise<Response> {
  const target = parseTunnelTarget(request.headers.get(targetHeader), url);

  let mode: EgressMode;
  if (typeof access === "string") {
    return refusal(access);
  } else if (typeof target === "string") {
    return refusal(target);
  } else {
    try {
      mode = egressMode(env);
    } catch (error) {
      if (error instanceof ConfigError) {
        console.error(JSON.stringify({ event: "config_invalid", message: error.message }));
        return refusal("config_invalid");
      } else {
        throw error;
      }
    }
  }

  const host = target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
  const tunnelRequest: TunnelRequest = { request, env, client: access, target, label: `${host}:${target.port}` };
  switch (mode) {
    case "all":
      return throughContainer(upstream, tunnelRequest);
    case "forbidden":
    case "none":
      return throughConnect(upstream, tunnelRequest, mode);
    default:
      return assertNever(mode);
  }
}

async function throughConnect(upstream: Upstream, tunnelRequest: TunnelRequest, mode: "forbidden" | "none"): Promise<Response> {
  const { client, target, label } = tunnelRequest;

  let tcp: Socket;
  try {
    tcp = upstream.connect(target, { allowHalfOpen: false });
    await tcp.opened;
  } catch (error) {
    const code = connectFailure(error);
    if (code === "target_forbidden" && mode === "forbidden") {
      return throughContainer(upstream, tunnelRequest);
    } else {
      console.error(JSON.stringify({ event: code, client: clientLabel(client), target: label, message: String(error) }));
      return refusal(code);
    }
  }

  console.log(JSON.stringify({ event: "tunnel", via: "connect", client: clientLabel(client), target: label }));
  return upgraded((socket) => {
    socket.send("ok");
    pipeTunnel(socket, tcp, label);
  });
}

// The container speaks the same tunnel protocol: its answer is the client's.
async function throughContainer(upstream: Upstream, { request, env, client, label }: TunnelRequest): Promise<Response> {
  try {
    const response = await upstream.egress(request, env);
    if (response.status === 101 && response.webSocket !== null) {
      console.log(JSON.stringify({ event: "tunnel", via: "container", client: clientLabel(client), target: label }));
      return response;
    } else {
      await response.body?.cancel();
      throw new Error(`the container answered ${response.status}`);
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "egress_unavailable", client: clientLabel(client), target: label, message: String(error) }));
    return refusal("egress_unavailable");
  }
}

function upgraded(serve: (socket: WebSocket) => void): Response {
  const pair = new WebSocketPair();
  const [peer, socket] = [pair[0], pair[1]];
  socket.accept();
  serve(socket);
  return new Response(null, { status: 101, webSocket: peer });
}

function refusal(code: ErrorCode): Response {
  return upgraded((socket) => refuse(socket, code));
}

function parseTunnelTarget(value: string | null, url: URL): SocketAddress | ErrorCode {
  if (value === null) {
    return "target_missing";
  } else if (!URL.canParse(`tcp://${value}`)) {
    return "target_invalid";
  } else {
    const parsed = new URL(`tcp://${value}`);
    const port = Number(parsed.port);
    if (parsed.host !== value || parsed.username !== "" || !Number.isInteger(port) || port < 1 || port > 65535) {
      return "target_invalid";
    } else if (parsed.hostname === url.hostname && port === Number(url.port || (url.protocol === "https:" ? 443 : 80))) {
      return "recursive_target";
    } else {
      return { hostname: parsed.hostname.replace(/^\[(.*)\]$/, "$1"), port };
    }
  }
}

// The platform tells refused addresses by message only.
function connectFailure(error: unknown): ErrorCode {
  const message = String(error);
  if (/cannot connect to the specified address|port 25|prohibited/i.test(message)) {
    return "target_forbidden";
  } else {
    return "connect_failed";
  }
}

function refuse(socket: WebSocket, code: ErrorCode): void {
  socket.send(code);
  socket.close(1008, code);
}

function pipeTunnel(socket: WebSocket, tcp: Socket, label: string): void {
  const writer = tcp.writable.getWriter();
  let writes = Promise.resolve();

  socket.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      socket.close(1003, "text message in tunnel");
      void tcp.close();
    } else {
      const chunk = bytesOf(event.data);
      writes = writes
        .then(async () => writer.write(await chunk))
        .catch((error: unknown) => {
          console.error(JSON.stringify({ event: "tunnel_error", target: label, message: String(error) }));
          closeSocket(socket, 1011, "target error");
        });
    }
  });
  socket.addEventListener("close", () => {
    void tcp.close();
  });
  socket.addEventListener("error", () => {
    void tcp.close();
  });

  tcp.readable
    .pipeTo(new WritableStream<Uint8Array>({
      write(chunk) {
        socket.send(chunk);
      },
    }))
    .then(
      () => {
        closeSocket(socket, 1000, "target closed");
      },
      (error: unknown) => {
        console.error(JSON.stringify({ event: "tunnel_error", target: label, message: String(error) }));
        closeSocket(socket, 1011, "target error");
      },
    );
}

// Binary messages arrive as ArrayBuffer or, depending on the peer, as Blob.
function bytesOf(data: ArrayBuffer | Blob): Promise<Uint8Array> {
  if (data instanceof ArrayBuffer) {
    // a copy: the runtime may reuse the buffer once the handler returns
    return Promise.resolve(new Uint8Array(data.slice(0)));
  } else {
    return data.arrayBuffer().then((buffer) => new Uint8Array(buffer));
  }
}

function closeSocket(socket: WebSocket, code: number, reason: string): void {
  if (socket.readyState === WebSocket.READY_STATE_OPEN) {
    socket.close(code, reason);
  } else {
    // the client has closed already
  }
}

//
// Shared
//

function failure(code: ErrorCode): Response {
  return new Response(code, {
    status: errorStatus[code],
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      [errorHeader]: code,
    },
  });
}

function assertNever(value: never): never {
  throw new Error(`unexpected value: ${JSON.stringify(value)}`);
}
