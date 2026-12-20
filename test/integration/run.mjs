// Integration tests: the real Worker under `wrangler dev`, the Go client and
// the Node.js/Bun client against it — first with tunnels through connect(),
// then through the egress container (needs Docker).
// Usage: node test/integration/run.mjs
import { spawn } from "node:child_process";
import net from "node:net";
import { createInterface } from "node:readline";

const root = new URL("../..", import.meta.url).pathname;

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Starts wrangler dev with config; resolves with its address once it is ready.
async function startWorker(config) {
  const port = await freePort();
  const wrangler = spawn(
    "npx",
    ["wrangler", "dev", "-c", config, "--ip", "127.0.0.1", "--port", String(port)],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true },
  );

  // ready when wrangler says so; its output goes on to ours
  await new Promise((resolve, reject) => {
    for (const stream of [wrangler.stdout, wrangler.stderr]) {
      createInterface({ input: stream }).on("line", (line) => {
        console.log(`[wrangler] ${line}`);
        if (line.includes("Ready on")) {
          resolve();
        } else {
          // build and startup output
        }
      });
    }
    wrangler.once("exit", (code) => reject(new Error(`wrangler dev exited: ${code}`)));
  });

  return { url: `http://127.0.0.1:${port}`, stop: () => process.kill(-wrangler.pid) };
}

function run(command, args, env) {
  return new Promise((resolve) => {
    console.log(`\n$ ${command} ${args.join(" ")}`);
    const child = spawn(command, args, { cwd: root, env, stdio: "inherit" });
    child.once("exit", (code) => resolve(code === 0));
  });
}

function testEnv(url, egress) {
  return {
    ...process.env,
    // this module alone, also when checked out inside another Go workspace
    GOWORK: "off",
    PROXY_TEST_URL: url,
    PROXY_TEST_TOKEN: "integration-token",
    PROXY_TEST_EGRESS: egress,
  };
}

const goTests = ["test", "-count=1", "-tags", "integration", "-run", "Integration", "./..."];
const results = [];

{
  const worker = await startWorker("test/integration/wrangler.jsonc");
  const env = testEnv(worker.url, "connect");
  results.push(await run("go", goTests, env));
  results.push(await run("npx", ["vitest", "run", "--project", "integration"], env));
  results.push(await run("bun", ["test", "test/integration"], env));
  worker.stop();
}

{
  const worker = await startWorker("test/integration/wrangler.container.jsonc");
  results.push(await run("go", goTests, testEnv(worker.url, "container")));
  worker.stop();
}

process.exit(results.every((ok) => ok) ? 0 : 1);
