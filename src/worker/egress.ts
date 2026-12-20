// The egress container: a Durable Object that runs egress/ (Go) and hands it
// tunnel requests. The container opens the TCP connections connect() may not:
// to Cloudflare's own addresses.
import { DurableObject } from "cloudflare:workers";

import type { Env } from "./worker";

const port = 8080;
// The container sleeps after this long without tunnels.
const idleTimeoutMs = 10 * 60 * 1000;
const readinessAttempts = 150;
const readinessIntervalMs = 200;

export class Egress extends DurableObject<Env> {
  private starting: Promise<void> | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const container = ctx.container;
    if (container?.running === true) {
      // restored after a Durable Object restart: keep the idle timeout
      void ctx.blockConcurrencyWhile(() => container.setInactivityTimeout(idleTimeoutMs));
    } else {
      // started on the first tunnel
    }
  }

  async fetch(request: Request): Promise<Response> {
    // concurrent tunnels share one start, a failed start is retried by the next
    this.starting ??= this.start().finally(() => {
      this.starting = undefined;
    });
    await this.starting;

    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = "container";
    const forwarded = new Request(url, request);
    forwarded.headers.delete("host");
    return this.container().getTcpPort(port).fetch(forwarded);
  }

  private async start(): Promise<void> {
    const container = this.container();
    if (container.running) {
      // already up
    } else {
      container.start({ image: container.images.base, instance: "basic", enableInternet: true });
    }
    await container.setInactivityTimeout(idleTimeoutMs);

    // running means started, not listening: wait for /health
    let lastError: unknown;
    for (let attempt = 0; attempt < readinessAttempts; attempt++) {
      try {
        const response = await container.getTcpPort(port).fetch("http://container/health", {
          signal: AbortSignal.timeout(1000),
        });
        await response.body?.cancel();
        if (response.ok) {
          return;
        } else {
          lastError = new Error(`health: ${response.status}`);
        }
      } catch (error) {
        lastError = error;
      }
      await scheduler.wait(readinessIntervalMs);
    }
    throw new Error("the egress container did not become ready", { cause: lastError });
  }

  private container(): Container {
    const container = this.ctx.container;
    if (container === undefined) {
      throw new Error("the Egress Durable Object has no container: see wrangler.example.jsonc");
    } else {
      return container;
    }
  }
}
