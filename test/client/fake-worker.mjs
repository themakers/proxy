// A stand-in for the Worker in the client tests: speaks PROTOCOL.md over local
// targets, in a Node.js process of its own whatever runtime runs the tests.
//
//   FORBIDDEN — host:port list the tunnel refuses (as the platform refuses
//               Cloudflare's addresses); prints its port on the first line.
//   GET  /calls           — {tunnels: [...targets], relays: [...targets]}
//   GET  /open-tunnels    — the number of tunnels open now
//   POST /platform-error  — from now on answer as the platform does on its own
//                           errors: no protocol headers, no WebSocket
import http from "node:http";
import net from "node:net";
import { WebSocketServer } from "ws";

const token = "secret-token";
const forbidden = new Set((process.env.FORBIDDEN ?? "").split(",").filter((item) => item !== ""));
const calls = { tunnels: [], relays: [] };
let platformError = false;

const server = http.createServer((request, response) => {
  if (request.url === "/calls") {
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(calls));
  } else if (request.url === "/open-tunnels") {
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(sockets.clients.size));
  } else if (request.url === "/platform-error") {
    platformError = true;
    response.writeHead(204).end();
  } else if (request.url === "/proxy") {
    relay(request, response).catch((error) => {
      response.writeHead(502, { "X-Proxy-Error": "upstream_unavailable" }).end(String(error));
    });
  } else {
    response.writeHead(404, { "X-Proxy-Error": "not_found" }).end();
  }
});

async function relay(request, response) {
  const target = request.headers["x-proxy-target"];
  calls.relays.push(target);
  if (platformError) {
    response.writeHead(503).end("error code: 1102");
    return;
  } else if (request.headers["x-proxy-token"] !== token) {
    response.writeHead(403, { "X-Proxy-Error": "client_not_allowed" }).end();
    return;
  } else {
    // admitted
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (!name.startsWith("x-proxy-") && name !== "host" && name !== "connection" && name !== "content-length") {
      headers.set(name, String(value));
    }
  }
  const method = request.method ?? "GET";
  const body = method === "GET" || method === "HEAD" ? undefined : Buffer.concat(await Array.fromAsync(request));
  const answer = await fetch(target, {
    method,
    headers,
    body,
    redirect: request.headers["x-proxy-redirect"] ?? "manual",
  });

  const answerHeaders = { "X-Proxy-Upstream": "1" };
  answer.headers.forEach((value, name) => {
    if (name !== "content-encoding" && name !== "content-length" && name !== "transfer-encoding") {
      answerHeaders[name] = value;
    }
  });
  response.writeHead(answer.status, answerHeaders);
  response.end(Buffer.from(await answer.arrayBuffer()));
}

const sockets = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  if (platformError) {
    socket.end("HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\n\r\n");
  } else {
    sockets.handleUpgrade(request, socket, head, (ws) => tunnel(ws, request));
  }
});

function tunnel(ws, request) {
  const target = request.headers["x-proxy-target"];
  calls.tunnels.push(target);
  const refuse = (code) => {
    ws.send(code);
    ws.close(1008, code);
  };

  if (request.headers["x-proxy-token"] !== token) {
    refuse("client_not_allowed");
  } else if (forbidden.has(target)) {
    refuse("target_forbidden");
  } else {
    const url = new URL(`tcp://${target}`);
    const tcp = net.connect(Number(url.port), url.hostname.replace(/^\[(.*)\]$/, "$1"));
    let connected = false;
    tcp.once("connect", () => {
      connected = true;
      ws.send("ok");
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          tcp.write(data);
        } else {
          ws.close(1003);
          tcp.destroy();
        }
      });
      tcp.on("data", (data) => ws.send(data));
      tcp.on("end", () => ws.close(1000));
      ws.on("close", () => tcp.destroy());
    });
    tcp.once("error", () => {
      if (ws.readyState !== ws.OPEN) {
        // the client has gone
      } else if (connected) {
        ws.close(1011, "target error");
      } else {
        refuse("connect_failed");
      }
    });
  }
}

server.listen(0, "127.0.0.1", () => {
  console.log(server.address().port);
});
