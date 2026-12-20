import { once } from "node:events";
import http from "node:http";

import { afterEach, describe, expect, it } from "vitest";

import { ProxyClient, ProxyError } from "../../src/client/index.ts";
import {
  cert,
  startEchoTarget,
  startFakeWorker,
  startHTTPSTarget,
  startHTTPTarget,
  token,
  type FakeWorker,
  type Target,
} from "./harness.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function setup(options: { forbidden?: (target: Target) => boolean; token?: string; https?: boolean } = {}): Promise<{
  worker: FakeWorker;
  target: Target;
  proxy: ProxyClient;
}> {
  const target = options.https === true ? await startHTTPSTarget() : await startHTTPTarget();
  cleanups.push(() => target.close());
  const worker = await startFakeWorker(options.forbidden?.(target) === true ? [target.authority] : []);
  cleanups.push(() => worker.close());
  const proxy = await ProxyClient.open({ url: worker.url, token: options.token ?? token });
  cleanups.push(() => proxy.close());
  return { worker, target, proxy };
}

// fetch through proxy.url as another library would, trusting the test CA
async function fetchThrough(proxyURL: string, url: string): Promise<Response> {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    return fetch(url, { proxy: proxyURL, tls: { ca: cert } } as RequestInit);
  } else {
    const undici = await import("undici");
    const agent = new undici.ProxyAgent({ uri: proxyURL, requestTls: { ca: cert } });
    cleanups.push(() => agent.close());
    return (await undici.fetch(url, { dispatcher: agent })) as unknown as Response;
  }
}

describe("ProxyClient", () => {
  it("fetches through the tunnel", async () => {
    const { worker, target, proxy } = await setup();

    const response = await proxy.fetch(`${target.url}/items?q=1`, { method: "POST", body: "hello" });

    expect(await response.text()).toBe("POST /items?q=1 hello");
    expect(await worker.calls()).toEqual({ tunnels: [target.authority], relays: [] });
  });

  it("gives other libraries an HTTPS tunnel with end-to-end TLS", async () => {
    const { worker, target, proxy } = await setup({ https: true });

    const response = await fetchThrough(proxy.url, `${target.url}/secure`);

    expect(await response.text()).toBe("GET /secure ");
    expect((await worker.calls()).tunnels).toEqual([target.authority]);
  });

  it("serves its local proxy to its own credentials only", async () => {
    const { proxy } = await setup();
    const { port } = new URL(proxy.url);

    const request = http.request({ host: "127.0.0.1", port, method: "GET", path: "http://example.com/" });
    request.end();
    const [response] = (await once(request, "response")) as [http.IncomingMessage];
    response.resume();

    expect(response.statusCode).toBe(407);
  });

  it("goes by the relay to HTTPS targets the tunnel refuses, and remembers it", async () => {
    const { worker, target, proxy } = await setup({ https: true, forbidden: () => true });

    const first = await proxy.fetch(`${target.url}/one`, { method: "PUT", body: "first" });
    const second = await proxy.fetch(`${target.url}/two`, { method: "PUT", body: "second" });

    expect(await first.text()).toBe("PUT /one first");
    expect(await second.text()).toBe("PUT /two second");
    expect(await worker.calls()).toEqual({
      tunnels: [target.authority],
      relays: [`${target.url}/one`, `${target.url}/two`],
    });
  });

  it("goes by the relay to plain HTTP targets the tunnel refuses, also through proxy.url", async () => {
    const { worker, target, proxy } = await setup({ forbidden: () => true });

    const response = await fetchThrough(proxy.url, `${target.url}/plain`);

    expect(await response.text()).toBe("GET /plain ");
    expect(await worker.calls()).toEqual({ tunnels: [target.authority], relays: [`${target.url}/plain`] });
  });

  it("cannot repeat a stream body through the relay", async () => {
    const { worker, target, proxy } = await setup({ https: true, forbidden: () => true });
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stream"));
        controller.close();
      },
    });

    const failure = proxy.fetch(target.url, { method: "POST", body, duplex: "half" } as RequestInit);

    await expect(failure).rejects.toMatchObject({ code: "target_forbidden" });
    expect((await worker.calls()).relays).toEqual([]);
  });

  it("carries TCP", async () => {
    const echo = await startEchoTarget();
    cleanups.push(() => echo.close());
    const { proxy } = await setup();

    const socket = await proxy.connect("127.0.0.1", Number(new URL(echo.url).port));
    socket.write("ping");
    const [reply] = (await once(socket, "data")) as [Buffer];
    socket.destroy();

    expect(reply.toString()).toBe("ping");
  });

  it("reports the proxy's refusals as ProxyError", async () => {
    const { target, proxy } = await setup({ token: "wrong" });

    await expect(proxy.connect("127.0.0.1", 1)).rejects.toMatchObject({ code: "client_not_allowed" });
    await expect(proxy.fetch(target.url)).rejects.toMatchObject({ code: "client_not_allowed", status: 403 });
  });

  it("tells the platform's own errors from the target's responses", async () => {
    const { worker, target, proxy } = await setup({ https: true, forbidden: () => true });
    await (await proxy.fetch(target.url)).text();

    await worker.platformError();

    const failure = proxy.fetch(target.url);
    await expect(failure).rejects.toBeInstanceOf(ProxyError);
    await expect(failure).rejects.toMatchObject({ code: "relay_unrecognized", status: 503 });
    await expect(proxy.connect("127.0.0.1", 1)).rejects.toMatchObject({ code: "tunnel_unavailable" });
  });

  it("closes its tunnels on close", async () => {
    const { worker, target, proxy } = await setup({ https: true });
    const plain = await startHTTPTarget();
    cleanups.push(() => plain.close());
    // a kept-alive CONNECT tunnel of another library, and a tunnel of fetch
    await (await fetchThrough(proxy.url, `${target.url}/kept`)).text();
    await (await proxy.fetch(`${plain.url}/own`)).text();
    expect(await worker.openTunnels()).toBeGreaterThan(0);

    await proxy.close();

    // the Worker's side closes as the close frames arrive: looked at until it holds
    while ((await worker.openTunnels()) > 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  });

  it("needs the Worker's origin", async () => {
    await expect(ProxyClient.open({ url: "https://proxy.example.com/prefix" })).rejects.toThrow();
    await expect(ProxyClient.open({ url: "ftp://proxy.example.com" })).rejects.toThrow();
  });
});
