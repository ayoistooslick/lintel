import { ensureVersionReady } from "../src/server/tabbycat/prepare";

const version = process.argv[2];
if (!version) {
  console.error("Usage: bun scripts/prepare-version.ts <tag>   e.g. v2.11.0");
  process.exit(1);
}

const started = Date.now();
await ensureVersionReady(version, (message, opts) => {
  const prefix = opts?.step ? `[${opts.step}] ` : "";
  console.log(`${new Date().toISOString()} ${prefix}${message}`);
});
console.log(`Done in ${Math.round((Date.now() - started) / 1000)}s`);
