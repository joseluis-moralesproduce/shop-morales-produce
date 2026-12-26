// Runs the Worker's tests under Node (22.5+, for node:sqlite).
//
//   node tests/run.mjs              offline tests: wholesale form, voice-tool sign-in, order webhook filters
//   node tests/run.mjs --sandbox    also the Square Sandbox tests (shop API, product pages, checkout,
//                                   voice tools); in Claude's cloud environment the proxy adds the token
//   node tests/run.mjs form         only the files whose name contains "form"
//
// The Worker is bundled with esbuild into tests/.build/ first. Sandbox tests name their test
// products "ZZ Test ..." and delete them, and delete the checkout links they make.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, "..");
const args = process.argv.slice(2);
const sandbox = args.includes("--sandbox");
const only = args.filter((a) => !a.startsWith("--"));

fs.mkdirSync(path.join(HERE, ".build"), { recursive: true });
execFileSync("npx", ["--yes", "esbuild@0.24.0", "src/worker.js", "--bundle", "--format=esm", "--platform=neutral", "--outfile=tests/.build/worker.mjs", "--log-level=warning"], { cwd: ROOT, stdio: "inherit" });

const files = fs
  .readdirSync(HERE)
  .filter((f) => f.endsWith(".test.mjs") || (sandbox && f.endsWith(".sandbox.mjs")))
  .filter((f) => !only.length || only.some((o) => f.includes(o)))
  .sort();
let bad = 0;
for (const f of files) {
  console.log(`\n== ${f}`);
  const r = spawnSync(process.execPath, ["--no-warnings", path.join(HERE, f)], { stdio: "inherit", env: { ...process.env, NODE_USE_ENV_PROXY: "1" } });
  if (r.status !== 0) bad++;
}
console.log(`\n${files.length - bad} of ${files.length} test files passed${sandbox ? "" : " (add --sandbox for the Square Sandbox tests)"}`);
process.exit(bad ? 1 : 0);
