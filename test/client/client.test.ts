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

async function setup(options: { forbidden?: boolean; token?: string; https?: boolean; path?: string } = {}): Promise<{
  worker: FakeWorker;
  target: Target;
  proxy: ProxyClient;
}> {
  const target = options.https === true ? await startHTTPSTarget() : await startHTTPTarget();
  cleanups.push(() => target.close());
  const worker = await startFakeWorker(options.forbidden === true ? [target.authority] : []);
  cleanups.push(() => worker.close());
  const proxy = await ProxyClient.open({ url: worker.url + (options.path ?? ""), token: options.token ?? token });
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
    expect(await worker.tunnels()).toEqual([`/ ${target.authority}`]);
  });

  it("keeps the path of the deployment's address", async () => {
    const { worker, target, proxy } = await setup({ path: "/egress" });

    await (await proxy.fetch(`${target.url}/x`)).text();

    expect(await worker.tunnels()).toEqual([`/egress ${target.authority}`]);
  });

  it("gives other libraries an HTTPS tunnel with end-to-end TLS", async () => {
    const { worker, target, proxy } = await setup({ https: true });

    const response = await fetchThrough(proxy.url, `${target.url}/secure`);

    expect(await response.text()).toBe("GET /secure ");
    expect(await worker.tunnels()).toEqual([`/ ${target.authority}`]);
  });

  it("gives other libraries plain HTTP through the tunnel", async () => {
    const { worker, target, proxy } = await setup();

    const response = await fetchThrough(proxy.url, `${target.url}/plain`);

    expect(await response.text()).toBe("GET /plain ");
    expect(await worker.tunnels()).toEqual([`/ ${target.authority}`]);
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
    const failure = proxy.fetch(target.url);
    await expect(failure).rejects.toBeInstanceOf(ProxyError);
    await expect(failure).rejects.toMatchObject({ code: "client_not_allowed" });
  });

  it("reports a refused target as ProxyError, with no other way out", async () => {
    const { worker, target, proxy } = await setup({ forbidden: true });

    await expect(proxy.fetch(`${target.url}/x`)).rejects.toMatchObject({ code: "target_forbidden" });
    expect(await worker.tunnels()).toEqual([`/ ${target.authority}`]);
  });

  it("tells the platform's own errors", async () => {
    const { worker, proxy } = await setup();

    await worker.platformError();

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

  it("needs an http(s) address", async () => {
    await expect(ProxyClient.open({ url: "ftp://proxy.example.com" })).rejects.toThrow();
    await expect(ProxyClient.open({ url: "proxy.example.com" })).rejects.toThrow();
  });
});
