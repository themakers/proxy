// /tunnel: a TCP connection through the Worker as a Node.js Duplex stream.
import { Duplex } from "node:stream";

import { RoundproxyError, targetHeader, tokenHeader } from "./protocol.js";

// Opens a tunnel to `authority` (host:port) and resolves once the Worker has
// connected to the target. Rejects with RoundproxyError: a code of
// PROTOCOL.md, `tunnel_unavailable` (no WebSocket to the Worker) or
// `protocol_error`.
export function openTunnel(endpoint: URL, token: string | undefined, authority: string): Promise<Duplex> {
  const headers: Record<string, string> = { [targetHeader]: authority };
  if (token !== undefined) {
    headers[tokenHeader] = token;
  } else {
    // admitted by IP
  }

  // Node.js (undici) and Bun take handshake headers as a non-standard option.
  const socket = new WebSocket(endpoint, { headers } as unknown as string[]);
  socket.binaryType = "arraybuffer";

  return new Promise((resolve, reject) => {
    let stream: TunnelStream | undefined;

    socket.addEventListener("message", (event: MessageEvent) => {
      if (stream !== undefined) {
        stream.receive(event.data);
      } else if (event.data === "ok") {
        stream = new TunnelStream(socket);
        resolve(stream);
      } else if (typeof event.data === "string") {
        reject(new RoundproxyError(event.data));
      } else {
        reject(new RoundproxyError("protocol_error"));
        socket.close(1002, "binary message before ok");
      }
    });

    socket.addEventListener("close", (event: CloseEvent) => {
      if (stream !== undefined) {
        stream.ended(event.code, event.reason);
      } else {
        // a no-op when a failure code has rejected already
        reject(new RoundproxyError("tunnel_unavailable"));
      }
    });
  });
}

class TunnelStream extends Duplex {
  private readonly socket: WebSocket;

  constructor(socket: WebSocket) {
    // No half-close in the protocol: the end of either direction ends both.
    super({ allowHalfOpen: false });
    this.socket = socket;
  }

  receive(data: unknown): void {
    if (data instanceof ArrayBuffer) {
      this.push(Buffer.from(data));
    } else {
      this.destroy(new RoundproxyError("protocol_error"));
    }
  }

  ended(code: number, reason: string): void {
    if (code === 1000) {
      this.push(null);
    } else {
      this.destroy(new Error(`roundproxy tunnel closed: ${code} ${reason}`));
    }
  }

  override _read(): void {
    // data is pushed as it arrives
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(chunk);
      callback();
    } else {
      callback(new Error("roundproxy tunnel is closed"));
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    this.socket.close(1000);
    callback();
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING) {
      this.socket.close(1000);
    } else {
      // closed already
    }
    callback(error);
  }
}
