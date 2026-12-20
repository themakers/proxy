import { describe, expect, it, vi } from "vitest";

import {
  createWorker,
  errorHeader,
  redirectHeader,
  targetHeader,
  tokenHeader,
  upstreamHeader,
  type Env,
  type Upstream,
} from "../../src/worker/worker";

const env: Env = {
  ALLOWED_CLIENT_IPS: "203.0.113.10, 2001:DB8::10",
  CLIENT_TOKENS: "sveta:token-sveta,anton:token-anton",
  CONTAINER_EGRESS: "none",
};

// The binding's presence is all the Worker checks; the container is Upstream.egress.
const withContainer = (mode: string): Env => ({
  ...env,
  CONTAINER_EGRESS: mode,
  EGRESS: {} as DurableObjectNamespace,
});

const noEgress: Upstream["egress"] = () => Promise.reject(new Error("egress is not expected"));

const base = "https://proxy.example.workers.dev";

function request(path: string, init: { ip?: string; headers?: Record<string, string>; method?: string; body?: string } = {}): Request {
  const headers = new Headers(init.headers);
  headers.set("CF-Connecting-IP", init.ip ?? "203.0.113.10");
  return new Request(`${base}${path}`, { method: init.method, headers, body: init.body });
}

function fetchOnly(fetch: Upstream["fetch"]): Upstream {
  return {
    fetch,
    connect: () => {
      throw new Error("connect is not expected");
    },
    egress: noEgress,
  };
}

async function call(upstream: Upstream, req: Request, environment: Env = env): Promise<Response> {
  const handler = createWorker(upstream).fetch!;
  return handler(req as Request<unknown, IncomingRequestCfProperties>, environment, {} as ExecutionContext);
}

const ok = vi.fn<Upstream["fetch"]>(async () => new Response("upstream body"));

describe("access", () => {
  it("admits a listed IP, in any case", async () => {
    const byIPv4 = await call(fetchOnly(ok), request("/proxy", { headers: { [targetHeader]: "https://example.com" } }));
    const byIPv6 = await call(fetchOnly(ok), request("/proxy", {
      ip: "2001:db8::10",
      headers: { [targetHeader]: "https://example.com" },
    }));

    expect(byIPv4.headers.get(upstreamHeader)).toBe("1");
    expect(byIPv6.headers.get(upstreamHeader)).toBe("1");
  });

  it("admits a known token from any IP", async () => {
    const response = await call(fetchOnly(ok), request("/proxy", {
      ip: "198.51.100.20",
      headers: { [targetHeader]: "https://example.com", [tokenHeader]: "token-anton" },
    }));

    expect(response.headers.get(upstreamHeader)).toBe("1");
  });

  it("refuses an unknown IP without a valid token", async () => {
    const attempts: Array<Record<string, string>> = [{}, { [tokenHeader]: "token-unknown" }, { [tokenHeader]: "" }];
    for (const headers of attempts) {
      const response = await call(fetchOnly(ok), request("/proxy", { ip: "198.51.100.20", headers }));
      expect(response.status).toBe(403);
      expect(response.headers.get(errorHeader)).toBe("client_not_allowed");
    }
  });

  it("refuses everyone when nothing is configured", async () => {
    const response = await call(fetchOnly(ok), request("/proxy", { headers: { [tokenHeader]: "token-anton" } }), {});

    expect(response.headers.get(errorHeader)).toBe("client_not_allowed");
  });

  it("reports malformed tokens configuration", async () => {
    for (const CLIENT_TOKENS of ["sveta", "sveta:a b", "Sveta:token", "sveta:one,sveta:two"]) {
      const response = await call(fetchOnly(ok), request("/proxy"), { ...env, CLIENT_TOKENS });
      expect(response.status).toBe(500);
      expect(response.headers.get(errorHeader)).toBe("config_invalid");
    }
  });

  it("tells the mode by the request, not the path", async () => {
    for (const path of ["/", "/other", "/tunnel"]) {
      const response = await call(fetchOnly(ok), request(path, { headers: { [targetHeader]: "https://example.com" } }));
      expect(response.headers.get(upstreamHeader), path).toBe("1");
    }

    for (const path of ["/", "/proxy"]) {
      const peer = await openTunnel(fakeTarget().upstream, "example.com:443", env, path);
      expect(await peer.next(), path).toBe("ok");
    }
  });
});

describe("relay", () => {
  it("passes the request on and marks the target's response", async () => {
    const fetch = vi.fn<Upstream["fetch"]>(async (input, init) => {
      const headers = new Headers(init.headers);
      expect(input.href).toBe("https://api.example.com/v1/items?q=1");
      expect(init.method).toBe("POST");
      expect(init.redirect).toBe("manual");
      expect(await new Response(init.body).text()).toBe('{"ok":true}');
      expect(headers.get("authorization")).toBe("Bearer secret");
      expect(headers.get("cf-access-client-id")).toBe("access-client");
      for (const name of ["cf-connecting-ip", "x-forwarded-for", "x-custom-hop", "connection", targetHeader, tokenHeader, redirectHeader]) {
        expect(headers.has(name), name).toBe(false);
      }

      return new Response("created", {
        status: 201,
        headers: { "X-Upstream": "yes", Connection: "x-reply-hop", "X-Reply-Hop": "1", [errorHeader]: "client_not_allowed" },
      });
    });

    const response = await call(fetchOnly(fetch), request("/proxy", {
      method: "POST",
      body: '{"ok":true}',
      headers: {
        [targetHeader]: "https://api.example.com/v1/items?q=1",
        [tokenHeader]: "token-anton",
        Authorization: "Bearer secret",
        "CF-Access-Client-Id": "access-client",
        "X-Forwarded-For": "198.51.100.1",
        Connection: "x-custom-hop",
        "X-Custom-Hop": "1",
      },
    }));

    expect(fetch).toHaveBeenCalledOnce();
    expect(response.status).toBe(201);
    expect(await response.text()).toBe("created");
    expect(response.headers.get(upstreamHeader)).toBe("1");
    expect(response.headers.get("X-Upstream")).toBe("yes");
    expect(response.headers.has("X-Reply-Hop")).toBe(false);
    // the target cannot pose as the proxy
    expect(response.headers.has(errorHeader)).toBe(false);
  });

  it("sends no body with GET", async () => {
    const fetch = vi.fn<Upstream["fetch"]>(async (_input, init) => {
      expect(init.body).toBeUndefined();
      return new Response(null, { status: 204 });
    });

    const response = await call(fetchOnly(fetch), request("/proxy", { headers: { [targetHeader]: "https://example.com" } }));

    expect(response.status).toBe(204);
  });

  it("follows redirects as asked", async () => {
    for (const mode of ["follow", "error", "manual"] as const) {
      const fetch = vi.fn<Upstream["fetch"]>(async (_input, init) => {
        expect(init.redirect).toBe(mode);
        return new Response(null, { status: 204 });
      });
      await call(fetchOnly(fetch), request("/proxy", { headers: { [targetHeader]: "https://example.com", [redirectHeader]: mode } }));
      expect(fetch).toHaveBeenCalledOnce();
    }
  });

  it("refuses requests it cannot relay", async () => {
    const cases: Array<[Record<string, string>, string, number]> = [
      [{}, "target_missing", 400],
      [{ [targetHeader]: "not a url" }, "target_invalid", 400],
      [{ [targetHeader]: "ftp://example.com/file" }, "target_scheme_not_allowed", 400],
      [{ [targetHeader]: `${base}/other` }, "recursive_target", 400],
      [{ [targetHeader]: "https://example.com", [redirectHeader]: "sometimes" }, "redirect_invalid", 400],
    ];
    for (const [headers, code, status] of cases) {
      const response = await call(fetchOnly(ok), request("/proxy", { headers }));
      expect(response.headers.get(errorHeader), code).toBe(code);
      expect(response.status).toBe(status);
    }
  });

  it("tells a failed target request from the target's response", async () => {
    const response = await call(
      fetchOnly(async () => {
        throw new Error("network failed");
      }),
      request("/proxy", { headers: { [targetHeader]: "https://example.com" } }),
    );

    expect(response.status).toBe(502);
    expect(response.headers.get(errorHeader)).toBe("upstream_unavailable");
    expect(response.headers.has(upstreamHeader)).toBe(false);
  });
});

//
// Tunnel
//

interface FakeTarget {
  upstream: Upstream;
  addresses: SocketAddress[];
  // bytes the Worker wrote to the target
  received: ReadableStreamDefaultReader<Uint8Array>;
  // writes bytes as the target
  send(bytes: string): Promise<void>;
  // the target closes its side
  end(): Promise<void>;
  closed: Promise<void>;
}

function fakeTarget(failure?: Error): FakeTarget {
  const toTarget = new TransformStream<Uint8Array, Uint8Array>();
  const fromTarget = new TransformStream<Uint8Array, Uint8Array>();
  const writer = fromTarget.writable.getWriter();
  const addresses: SocketAddress[] = [];
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });

  const socket = {
    opened: failure === undefined ? Promise.resolve({}) : Promise.reject(failure),
    closed,
    readable: fromTarget.readable,
    writable: toTarget.writable,
    close: async () => {
      markClosed();
    },
  } as unknown as Socket;
  void socket.opened.catch(() => {});

  return {
    upstream: {
      fetch: () => Promise.reject(new Error("fetch is not expected")),
      connect: (address) => {
        addresses.push(address);
        return socket;
      },
      egress: noEgress,
    },
    addresses,
    received: toTarget.readable.getReader(),
    send: (bytes) => writer.write(new TextEncoder().encode(bytes)),
    end: () => writer.close(),
    closed,
  };
}

interface Peer {
  socket: WebSocket;
  next(): Promise<string | ArrayBuffer | Blob>;
  closing: Promise<CloseEvent>;
}

async function openTunnel(upstream: Upstream, target: string | undefined, environment: Env = env, path = "/"): Promise<Peer> {
  const headers: Record<string, string> = { Upgrade: "websocket" };
  if (target !== undefined) {
    headers[targetHeader] = target;
  }
  const response = await call(upstream, request(path, { headers }), environment);
  expect(response.status).toBe(101);

  const socket = response.webSocket!;
  const queue: Array<string | ArrayBuffer | Blob> = [];
  const waiting: Array<(message: string | ArrayBuffer | Blob) => void> = [];
  socket.addEventListener("message", (event) => {
    const data = event.data as string | ArrayBuffer | Blob;
    const waiter = waiting.shift();
    if (waiter === undefined) {
      queue.push(data);
    } else {
      waiter(data);
    }
  });
  const closing = new Promise<CloseEvent>((resolve) => socket.addEventListener("close", resolve));
  socket.accept();

  return {
    socket,
    next: () => {
      const message = queue.shift();
      return message === undefined ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(message);
    },
    closing,
  };
}

describe("tunnel", () => {
  it("refuses inside the WebSocket", async () => {
    const cases: Array<[string | undefined, string]> = [
      [undefined, "target_missing"],
      ["example.com", "target_invalid"],
      ["example.com:0", "target_invalid"],
      ["example.com:443/path", "target_invalid"],
      ["user@example.com:443", "target_invalid"],
      ["proxy.example.workers.dev:443", "recursive_target"],
    ];
    for (const [target, code] of cases) {
      const peer = await openTunnel(fakeTarget().upstream, target);
      expect(await peer.next(), String(target)).toBe(code);
      expect((await peer.closing).code).toBe(1008);
    }

    const stranger = await openTunnel(fakeTarget().upstream, "example.com:443", {});
    expect(await stranger.next()).toBe("client_not_allowed");
  });

  it("tells a refused address from a failed connection", async () => {
    const forbidden = fakeTarget(new Error("proxy request failed, cannot connect to the specified address"));
    const failed = fakeTarget(new Error("connection refused"));

    expect(await (await openTunnel(forbidden.upstream, "104.16.0.1:443")).next()).toBe("target_forbidden");
    expect(await (await openTunnel(failed.upstream, "example.com:443")).next()).toBe("connect_failed");
  });

  it("carries bytes both ways after ok", async () => {
    const target = fakeTarget();
    const peer = await openTunnel(target.upstream, "[2001:db8::1]:5432");

    expect(await peer.next()).toBe("ok");
    expect(target.addresses).toEqual([{ hostname: "2001:db8::1", port: 5432 }]);

    peer.socket.send(new TextEncoder().encode("ping"));
    const { value } = await target.received.read();
    expect(new TextDecoder().decode(value)).toBe("ping");

    await target.send("pong");
    // a binary message, as ArrayBuffer or Blob depending on the runtime
    expect(await new Response((await peer.next()) as ArrayBuffer | Blob).text()).toBe("pong");
  });

  it("closes the WebSocket when the target closes", async () => {
    const target = fakeTarget();
    const peer = await openTunnel(target.upstream, "example.com:443");
    expect(await peer.next()).toBe("ok");

    await target.end();

    expect((await peer.closing).code).toBe(1000);
  });

  it("closes the target when the client closes", async () => {
    const target = fakeTarget();
    const peer = await openTunnel(target.upstream, "example.com:443");
    expect(await peer.next()).toBe("ok");

    peer.socket.close(1000);

    await target.closed;
  });

  it("treats a text message after ok as a protocol error", async () => {
    const target = fakeTarget();
    const peer = await openTunnel(target.upstream, "example.com:443");
    expect(await peer.next()).toBe("ok");

    peer.socket.send("text");

    expect((await peer.closing).code).toBe(1003);
    await target.closed;
  });
});

//
// Container egress
//

// The container's side: answers every tunnel with "ok via container".
function fakeContainer(): { egress: Upstream["egress"]; requests: Request[] } {
  const requests: Request[] = [];
  return {
    requests,
    egress: async (req) => {
      requests.push(req);
      const pair = new WebSocketPair();
      pair[1].accept();
      pair[1].send("ok");
      pair[1].send("via container");
      return new Response(null, { status: 101, webSocket: pair[0] });
    },
  };
}

describe("container egress", () => {
  const forbidden = () => fakeTarget(new Error("proxy request failed, cannot connect to the specified address"));

  it("forbidden: hands the addresses connect() refuses to the container", async () => {
    const container = fakeContainer();
    const refused = { ...forbidden().upstream, egress: container.egress };
    const peer = await openTunnel(refused, "104.16.0.1:443", withContainer("forbidden"));

    expect(await peer.next()).toBe("ok");
    expect(await peer.next()).toBe("via container");
    expect(container.requests.map((req) => req.headers.get(targetHeader))).toEqual(["104.16.0.1:443"]);

    const target = fakeTarget();
    const direct = await openTunnel({ ...target.upstream, egress: container.egress }, "example.com:443", withContainer("forbidden"));
    expect(await direct.next()).toBe("ok");
    expect(target.addresses).toEqual([{ hostname: "example.com", port: 443 }]);
    expect(container.requests).toHaveLength(1);
  });

  it("is the default mode", async () => {
    const container = fakeContainer();
    const { CONTAINER_EGRESS: _, ...defaults } = withContainer("forbidden");
    const peer = await openTunnel({ ...forbidden().upstream, egress: container.egress }, "104.16.0.1:443", defaults);

    expect(await peer.next()).toBe("ok");
    expect(container.requests).toHaveLength(1);
  });

  it("all: every tunnel goes through the container", async () => {
    const container = fakeContainer();
    const target = fakeTarget();
    const peer = await openTunnel({ ...target.upstream, egress: container.egress }, "example.com:443", withContainer("all"));

    expect(await peer.next()).toBe("ok");
    expect(await peer.next()).toBe("via container");
    expect(target.addresses).toEqual([]);
  });

  it("none: a refused address stays refused", async () => {
    const peer = await openTunnel(forbidden().upstream, "104.16.0.1:443", { ...env, CONTAINER_EGRESS: "none" });

    expect(await peer.next()).toBe("target_forbidden");
  });

  it("refuses with egress_unavailable when the container fails", async () => {
    const failing = { ...forbidden().upstream, egress: () => Promise.reject(new Error("container did not start")) };
    const unexpected = { ...forbidden().upstream, egress: async () => new Response("no", { status: 500 }) };

    for (const upstream of [failing, unexpected]) {
      const peer = await openTunnel(upstream, "104.16.0.1:443", withContainer("forbidden"));
      expect(await peer.next()).toBe("egress_unavailable");
      expect((await peer.closing).code).toBe(1008);
    }
  });

  it("reports a misconfigured egress", async () => {
    const cases: Env[] = [
      { ...env, CONTAINER_EGRESS: "sometimes" },
      // forbidden is the default and needs the binding
      { ALLOWED_CLIENT_IPS: env.ALLOWED_CLIENT_IPS },
      { ...env, CONTAINER_EGRESS: "all" },
    ];
    for (const environment of cases) {
      const peer = await openTunnel(fakeTarget().upstream, "example.com:443", environment);
      expect(await peer.next(), JSON.stringify(environment)).toBe("config_invalid");
    }
  });
});
