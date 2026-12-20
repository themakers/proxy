// Integration tests: the real Worker under `wrangler dev`, the Go client and
// the Node.js/Bun client against it. Usage: node test/integration/run.mjs
import { spawn } from "node:child_process";
import net from "node:net";
import { createInterface } from "node:readline";

const root = new URL("../..", import.meta.url).pathname;

const port = await new Promise((resolve) => {
  const probe = net.createServer();
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

const wrangler = spawn(
  "npx",
  ["wrangler", "dev", "-c", "test/integration/wrangler.jsonc", "--ip", "127.0.0.1", "--port", String(port)],
  { cwd: root, stdio: ["ignore", "pipe", "pipe"], detached: true },
);

// Ready when wrangler says so; its output goes on to ours.
await new Promise((resolve, reject) => {
  for (const stream of [wrangler.stdout, wrangler.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      console.log(`[wrangler] ${line}`);
      if (line.includes("Ready on")) {
        resolve();
      }
    });
  }
  wrangler.once("exit", (code) => reject(new Error(`wrangler dev exited: ${code}`)));
});

const env = {
  ...process.env,
  // this module alone, also when checked out inside another Go workspace
  GOWORK: "off",
  ROUNDPROXY_TEST_URL: `http://127.0.0.1:${port}`,
  ROUNDPROXY_TEST_TOKEN: "integration-token",
};

function run(command, args) {
  return new Promise((resolve) => {
    console.log(`\n$ ${command} ${args.join(" ")}`);
    const child = spawn(command, args, { cwd: root, env, stdio: "inherit" });
    child.once("exit", (code) => resolve(code === 0));
  });
}

const results = [
  await run("go", ["test", "-count=1", "-tags", "integration", "-run", "Integration", "./..."]),
  await run("npx", ["vitest", "run", "--project", "integration"]),
  await run("bun", ["test", "test/integration"]),
];

process.kill(-wrangler.pid);
process.exit(results.every((ok) => ok) ? 0 : 1);
