// proxy client for Node.js and Bun.
import type { Duplex } from "node:stream";

import { LocalProxy, normalizeAuthority } from "./local-proxy.js";
import { errorHeader, ProxyError, targetForbidden } from "./protocol.js";
import { relay } from "./relay.js";
import { openTunnel } from "./tunnel.js";

export { ProxyError } from "./protocol.js";

export interface ProxyClientOptions {
  // The deployment's base URL, e.g. https://proxy.example.workers.dev
  url: string | URL;
  // Not needed when the deployment admits this machine by IP.
  token?: string;
}

interface Endpoints {
  tunnel: URL;
  relay: URL;
  token: string | undefined;
}

// fetch() of the runtime, pointed at the local proxy.
interface ProxiedFetch {
  fetch(url: URL, init: RequestInit): Promise<Response>;
  close(): Promise<void>;
}

export class ProxyClient {
  // A local HTTP proxy URL (with credentials) for other libraries and for
  // HTTPS_PROXY of child processes. Targets behind Cloudflare are reachable
  // through it over plain HTTP only.
  readonly url: string;

  private readonly endpoints: Endpoints;
  // host:port the tunnel refuses (target_forbidden): they go by the relay.
  private readonly relayRoutes: Set<string>;
  private readonly local: LocalProxy;
  private readonly proxied: ProxiedFetch;
  private closing: Promise<void> | undefined;

  private constructor(endpoints: Endpoints, relayRoutes: Set<string>, local: LocalProxy, proxied: ProxiedFetch) {
    this.endpoints = endpoints;
    this.relayRoutes = relayRoutes;
    this.local = local;
    this.proxied = proxied;
    this.url = local.url;
  }

  static async open(options: ProxyClientOptions): Promise<ProxyClient> {
    const base = new URL(options.url);
    if (base.protocol !== "https:" && base.protocol !== "http:") {
      throw new Error("proxy url must use https or http");
    } else if (base.pathname !== "/") {
      throw new Error("proxy url must be the Worker's origin, without a path");
    } else {
      const endpoints: Endpoints = {
        tunnel: new URL("/tunnel", base),
        relay: new URL("/proxy", base),
        token: options.token,
      };
      const relayRoutes = new Set<string>();
      const local = await LocalProxy.start({
        dial: (authority) => dial(endpoints, relayRoutes, authority),
        relayOnly: (authority) => relayRoutes.has(authority),
        relay: (request) => relay(endpoints.relay, endpoints.token, request),
      });
      return new ProxyClient(endpoints, relayRoutes, local, await proxiedFetch(local.url));
    }
  }

  // A TCP connection to host:port through the tunnel.
  connect(host: string, port: number): Promise<Duplex> {
    const bracketed = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return dial(this.endpoints, this.relayRoutes, normalizeAuthority(`${bracketed}:${port}`));
  }

  // fetch() through the tunnel; targets the tunnel refuses go through the
  // relay. A request with a stream body cannot be repeated through the relay
  // and fails with ProxyError target_forbidden instead.
  async fetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
    const url = new URL(input);
    const authority = `${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;

    if (this.relayRoutes.has(authority)) {
      return this.byRelay(url, init);
    } else {
      let response: Response;
      try {
        response = await this.proxied.fetch(url, init);
      } catch (error) {
        if (!this.relayRoutes.has(authority)) {
          throw error;
        } else if (init.body instanceof ReadableStream) {
          throw new ProxyError(targetForbidden);
        } else {
          return this.byRelay(url, init);
        }
      }

      // Plain HTTP is answered by the local proxy, which drops the proxy's
      // headers from targets' responses: the header is its own failure.
      // HTTPS failures come as errors of the CONNECT above.
      const code = response.headers.get(errorHeader);
      if (url.protocol === "http:" && code !== null) {
        await response.body?.cancel();
        throw new ProxyError(code, response.status);
      } else {
        return response;
      }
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

  private byRelay(url: URL, init: RequestInit): Promise<Response> {
    return relay(this.endpoints.relay, this.endpoints.token, {
      target: url,
      method: init.method ?? "GET",
      headers: new Headers(init.headers),
      body: init.body ?? null,
      redirect: init.redirect ?? "follow",
      signal: init.signal ?? null,
    });
  }
}

async function dial(endpoints: Endpoints, relayRoutes: Set<string>, authority: string): Promise<Duplex> {
  try {
    return await openTunnel(endpoints.tunnel, endpoints.token, authority);
  } catch (error) {
    if (error instanceof ProxyError && error.code === targetForbidden) {
      relayRoutes.add(authority);
    } else {
      // not a question of route
    }
    throw error;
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
