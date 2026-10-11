import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Must run before any application module is imported (bun test --preload).
process.env.NODE_ENV = "test";
process.env.LINTEL_TEST = "1";
process.env.LINTEL_SECRET_KEY = "test-master-key-for-lintel-unit-tests";
// A caller-supplied data dir (used by the integration lifecycle test to keep
// state across split runs); unit tests get a fresh directory each run.
process.env.LINTEL_DATA_DIR =
  process.env.LINTEL_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "lintel-test-"));
process.env.LINTEL_SCHEDULER_ENABLED = "false";
process.env.LINTEL_JOB_POLL_MS = "60000";
process.env.LINTEL_BASE_URL = "http://localhost:3000";
