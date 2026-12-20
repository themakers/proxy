// proxy client for Node.js and Bun: every connection goes through the tunnel.
import type { Duplex } from "node:stream";

import { LocalProxy, normalizeAuthority } from "./local-proxy.js";
import { errorHeader, ProxyError } from "./protocol.js";
import { openTunnel } from "./tunnel.js";

export { ProxyError } from "./protocol.js";

export interface ProxyClientOptions {
  // The deployment's address, e.g. https://proxy.example.workers.dev
  url: string | URL;
  // Not needed when the deployment admits this machine by IP.
  token?: string;
}

// fetch() of the runtime, pointed at the local proxy.
interface ProxiedFetch {
  fetch(url: URL, init: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export class ProxyClient {
  // A local HTTP proxy URL (with credentials) for other libraries and for
  // HTTPS_PROXY of child processes.
  readonly url: string;

  private readonly dial: (authority: string) => Promise<Duplex>;
  private readonly local: LocalProxy;
  private readonly proxied: ProxiedFetch;
  private closing: Promise<void> | undefined;

  private constructor(dial: (authority: string) => Promise<Duplex>, local: LocalProxy, proxied: ProxiedFetch) {
    this.dial = dial;
    this.local = local;
    this.proxied = proxied;
    this.url = local.url;
  }

  static async open(options: ProxyClientOptions): Promise<ProxyClient> {
    const endpoint = new URL(options.url);
    if (endpoint.protocol !== "https:" && endpoint.protocol !== "http:") {
      throw new Error("proxy url must use https or http");
    } else {
      const dial = (authority: string) => openTunnel(endpoint, options.token, authority);
      const local = await LocalProxy.start(dial);
      return new ProxyClient(dial, local, await proxiedFetch(local.url));
    }
  }

  // A TCP connection to host:port through the tunnel.
  connect(host: string, port: number): Promise<Duplex> {
    const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return this.dial(normalizeAuthority(`${bracketed}:${port}`));
  }

  // fetch() through the tunnel. A failure of the proxy rejects with ProxyError
  // for plain HTTP; for HTTPS the runtime's fetch reports the failed CONNECT.
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const response = await this.proxied.fetch(url, init);

    // Plain HTTP is answered by the local proxy, which drops the proxy's
    // headers from targets' responses: the header is its own failure.
    const code = response.headers.get(errorHeader);
    if (url.protocol === "http:" && code !== null) {
      await response.body?.cancel();
      throw new ProxyError(code);
    } else {
      return response;
    }
  }

  // Closes the local proxy and every tunnel; repeated calls share the first.
  close(): Promise<void> {
    this.closing ??= (async () => {
      await this.proxied.close();
      await this.local.close();
    })();
    return this.closing;
  }
}

// Bun's fetch takes a proxy URL; Node.js's built-in fetch cannot be pointed at
// a proxy, undici's own fetch with ProxyAgent can.
async function proxiedFetch(proxyURL: string): Promise<ProxiedFetch> {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    return {
      fetch: (url, init) => fetch(url, { ...init, proxy: proxyURL } as RequestInit),
      close: async () => {
        // Bun's fetch holds no agent of ours
      },
    };
  } else {
    const undici = await import("undici");
    const agent = new undici.ProxyAgent(proxyURL);
    return {
      fetch: async (url, init) => (await undici.fetch(url, { ...init, dispatcher: agent } as never)) as unknown as Response,
      close: () => agent.close(),
    };
  }
}
