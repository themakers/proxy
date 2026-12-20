// The in-process HTTP proxy on 127.0.0.1 that runtimes' fetch, other libraries
// and child processes (HTTPS_PROXY) go through: CONNECT and plain HTTP
// requests alike are carried by the tunnel.
import { randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Duplex } from "node:stream";

import { errorHeader, ProxyError } from "./protocol.js";

// Opens a tunnel to host:port.
export type Dial = (authority: string) => Promise<Duplex>;

export class LocalProxy {
  // http://user:password@127.0.0.1:port
  readonly url: string;
  private readonly server: http.Server;
  // CONNECT sockets leave the server's bookkeeping: closed here
  private readonly tunnels: Set<Socket>;

  private constructor(server: http.Server, url: string, tunnels: Set<Socket>) {
    this.server = server;
    this.url = url;
    this.tunnels = tunnels;
  }

  static async start(dial: Dial): Promise<LocalProxy> {
    const user = "proxy";
    const password = randomBytes(24).toString("base64url");
    const authorization = `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;

    const server = http.createServer((request, response) => {
      if (request.headers["proxy-authorization"] !== authorization) {
        response.writeHead(407, { "Proxy-Authenticate": 'Basic realm="proxy"' }).end();
      } else {
        serveRequest(dial, request, response).catch((error: unknown) => {
          fail(response, error);
        });
      }
    });

    const tunnels = new Set<Socket>();
    server.on("connect", (request: http.IncomingMessage, client: Socket, head: Buffer) => {
      tunnels.add(client);
      client.on("close", () => tunnels.delete(client));
      if (request.headers["proxy-authorization"] !== authorization) {
        client.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="proxy"\r\n\r\n');
      } else {
        serveConnect(dial, request, client, head);
      }
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });

    const { port } = server.address() as AddressInfo;
    return new LocalProxy(server, `http://${user}:${password}@127.0.0.1:${port}`, tunnels);
  }

  close(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.server.close((error) => {
        if (error === undefined) {
          resolve();
        } else {
          reject(error);
        }
      });
      this.server.closeAllConnections();
      for (const socket of this.tunnels) {
        socket.destroy();
      }
    });
  }
}

function serveConnect(dial: Dial, request: http.IncomingMessage, client: Socket, head: Buffer): void {
  const authority = normalizeAuthority(request.url ?? "");
  dial(authority).then(
    (tunnel) => {
      if (client.destroyed) {
        // the client left while the tunnel was opening
        tunnel.destroy();
        return;
      } else {
        client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      }

      if (head.length > 0) {
        tunnel.write(head);
      } else {
        // the client waits for 200 before sending
      }
      tunnel.pipe(client);
      client.pipe(tunnel);
      // one lives as long as the other: closing the proxy closes the tunnels
      tunnel.on("close", () => client.destroy());
      client.on("close", () => tunnel.destroy());
      tunnel.on("error", () => client.destroy());
      client.on("error", () => tunnel.destroy());
    },
    (error: unknown) => {
      const [status, code] = failureOf(error);
      client.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${errorHeader}: ${code}\r\n\r\n`);
    },
  );
}

async function serveRequest(dial: Dial, request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
  const target = new URL(request.url ?? "");

  if (target.protocol !== "http:") {
    response.writeHead(400, { [errorHeader]: "target_scheme_not_allowed" }).end();
  } else {
    const tunnel = await dial(normalizeAuthority(`${target.hostname}:${target.port || "80"}`));
    serveByTunnel(tunnel, target, request, response);
  }
}

function serveByTunnel(tunnel: Duplex, target: URL, request: http.IncomingMessage, response: http.ServerResponse): void {
  const upstream = http.request({
    method: request.method,
    path: target.pathname + target.search,
    headers: { ...forwardedHeaders(request.headers), connection: "close" },
    // one request per tunnel: without an agent, createConnection is used
    createConnection: () => tunnel as Socket,
  }, (answer) => {
    response.writeHead(answer.statusCode ?? 502, withoutProxyHeaders(answer.headers));
    answer.pipe(response);
    answer.on("end", () => tunnel.destroy());
  });
  upstream.on("error", (error) => {
    fail(response, error);
  });
  tunnel.on("error", (error) => {
    fail(response, error);
  });
  // the client gone (or the proxy closed) ends the tunnel
  response.on("close", () => tunnel.destroy());
  request.pipe(upstream);
}

// A target cannot pose as the proxy: X-Proxy-Error in this proxy's
// response is this proxy's failure only.
function withoutProxyHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const clean: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name === errorHeader.toLowerCase()) {
      // dropped
    } else {
      clean[name] = value;
    }
  }
  return clean;
}

function forwardedHeaders(headers: http.IncomingHttpHeaders): http.OutgoingHttpHeaders {
  const forwarded: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (name === "proxy-authorization" || name === "proxy-connection") {
      // for this proxy only
    } else {
      forwarded[name] = value;
    }
  }
  return forwarded;
}

export function normalizeAuthority(authority: string): string {
  if (!URL.canParse(`tcp://${authority}`)) {
    return authority;
  } else {
    const parsed = new URL(`tcp://${authority}`);
    return `${parsed.hostname}:${parsed.port}`;
  }
}

function failureOf(error: unknown): [number, string] {
  if (error instanceof ProxyError) {
    return [error.code === "client_not_allowed" || error.code === "target_forbidden" ? 403 : 502, error.code];
  } else {
    return [502, "tunnel_unavailable"];
  }
}

function fail(response: http.ServerResponse, error: unknown): void {
  const [status, code] = failureOf(error);
  if (response.headersSent) {
    response.destroy(error instanceof Error ? error : new Error(String(error)));
  } else {
    response.writeHead(status, { [errorHeader]: code }).end(code);
  }
}
