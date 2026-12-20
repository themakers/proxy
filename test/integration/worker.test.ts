// Against the real Worker under `wrangler dev`: run by test/integration/run.mjs.
import { once } from "node:events";
import tls from "node:tls";

import { afterEach, describe, expect, it } from "vitest";

import { ProxyClient } from "../../src/client/index.ts";
import { cert, startHTTPSTarget, startHTTPTarget, type Target } from "../client/harness.ts";

const url = process.env.PROXY_TEST_URL ?? "";
const token = process.env.PROXY_TEST_TOKEN ?? "";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function target(https: boolean): Promise<Target> {
  const started = https ? await startHTTPSTarget() : await startHTTPTarget();
  cleanups.push(() => started.close());
  return started;
}

async function open(withToken: string): Promise<ProxyClient> {
  expect(url, "PROXY_TEST_URL: run through test/integration/run.mjs").not.toBe("");
  const proxy = await ProxyClient.open({ url, token: withToken });
  cleanups.push(() => proxy.close());
  return proxy;
}

describe("the Worker", () => {
  it("carries fetch through the tunnel", async () => {
    const plain = await target(false);
    const proxy = await open(token);

    const response = await proxy.fetch(`${plain.url}/items`, { method: "POST", body: "hello" });

    expect(await response.text()).toBe("POST /items hello");
  });

  it("carries TLS end to end", async () => {
    const secure = await target(true);
    const proxy = await open(token);

    const socket = await proxy.connect("127.0.0.1", Number(new URL(secure.url).port));
    const session = tls.connect({ socket, ca: cert, servername: "localhost" });
    await once(session, "secureConnect");
    session.write("GET /secure HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
    const chunks: Buffer[] = [];
    for await (const chunk of session) {
      chunks.push(chunk as Buffer);
    }

    expect(Buffer.concat(chunks).toString()).toContain("GET /secure ");
  });

  it("relays a request without a WebSocket upgrade, on any path", async () => {
    const plain = await target(false);

    const response = await fetch(`${url}/any/path`, {
      method: "PUT",
      body: "relayed",
      headers: { "X-Proxy-Target": `${plain.url}/put`, "X-Proxy-Token": token },
    });

    expect(response.headers.get("X-Proxy-Upstream")).toBe("1");
    expect(await response.text()).toBe("PUT /put relayed");
  });

  it("refuses an unknown client", async () => {
    const proxy = await open("unknown");

    await expect(proxy.connect("127.0.0.1", 1)).rejects.toMatchObject({ code: "client_not_allowed" });
  });
});
