// Fixtures of the client tests: the fake Worker and local targets.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { createInterface } from "node:readline";

export const token = "secret-token";
export const cert = readFileSync(new URL("fixtures/cert.pem", import.meta.url), "utf8");
const key = readFileSync(new URL("fixtures/key.pem", import.meta.url), "utf8");

export interface FakeWorker {
  url: string;
  calls(): Promise<{ tunnels: string[]; relays: string[] }>;
  openTunnels(): Promise<number>;
  platformError(): Promise<void>;
  close(): void;
}

export async function startFakeWorker(forbidden: string[] = []): Promise<FakeWorker> {
  const child: ChildProcess = spawn("node", [new URL("fake-worker.mjs", import.meta.url).pathname], {
    // the fake relays to the test targets' self-signed certificate
    env: { ...process.env, FORBIDDEN: forbidden.join(","), NODE_TLS_REJECT_UNAUTHORIZED: "0", NODE_NO_WARNINGS: "1" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout! });
  const port = await new Promise<string>((resolve, reject) => {
    lines.once("line", resolve);
    child.once("exit", (code) => reject(new Error(`fake worker exited: ${code}`)));
  });
  const url = `http://127.0.0.1:${port}`;

  return {
    url,
    calls: async () => (await fetch(`${url}/calls`)).json() as Promise<{ tunnels: string[]; relays: string[] }>,
    openTunnels: async () => (await fetch(`${url}/open-tunnels`)).json() as Promise<number>,
    platformError: async () => {
      await fetch(`${url}/platform-error`, { method: "POST" });
    },
    close: () => {
      child.kill();
    },
  };
}

// Answers "<METHOD> <path> <body>".
function echo(request: http.IncomingMessage, response: http.ServerResponse): void {
  const chunks: Buffer[] = [];
  request.on("data", (chunk: Buffer) => chunks.push(chunk));
  request.on("end", () => {
    response.end(`${request.method} ${request.url} ${Buffer.concat(chunks).toString()}`);
  });
}

export interface Target {
  url: string;
  authority: string;
  close(): void;
}

async function listen(server: net.Server, scheme: string): Promise<Target> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `${scheme}://127.0.0.1:${port}`,
    authority: `127.0.0.1:${port}`,
    close: () => {
      server.close();
      if (server instanceof http.Server) {
        server.closeAllConnections();
      }
    },
  };
}

export function startHTTPTarget(): Promise<Target> {
  return listen(http.createServer(echo), "http");
}

export function startHTTPSTarget(): Promise<Target> {
  return listen(https.createServer({ cert, key }, echo), "https");
}

export function startEchoTarget(): Promise<Target> {
  return listen(net.createServer((socket) => socket.pipe(socket)), "tcp");
}
