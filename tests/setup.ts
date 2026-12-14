import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Must run before any application module is imported (bun test --preload).
process.env.NODE_ENV = "test";
process.env.LINTEL_TEST = "1";
process.env.LINTEL_SECRET_KEY = "test-master-key-for-lintel-unit-tests";

// Tests delete every row before each case. They must never point at the live
// application database: that would remove real accounts, tournaments and
// billing records. A dedicated test database is required, and its name must
// contain "test" so a production database cannot be selected by accident.
const testDatabaseUrl = (process.env.LINTEL_TEST_DATABASE_URL ?? "").trim();
if (!testDatabaseUrl) {
  throw new Error(
    "Tests need LINTEL_TEST_DATABASE_URL. LINTEL_APP_DATABASE_URL is deliberately ignored because the test suite deletes application data.",
  );
}
let databaseName = "";
try {
  databaseName = decodeURIComponent(new URL(testDatabaseUrl).pathname.replace(/^\//, ""));
} catch {
  throw new Error("LINTEL_TEST_DATABASE_URL is not a valid PostgreSQL URL.");
}
if (!/(^|[_-])test([_-]|$)/i.test(databaseName)) {
  throw new Error(
    `Refusing to run destructive tests against database "${databaseName}". Its name must contain "test".`,
  );
}
process.env.LINTEL_APP_DATABASE_URL = testDatabaseUrl;
process.env.LINTEL_APP_DATABASE_URL_DIRECT =
  (process.env.LINTEL_TEST_DATABASE_URL_DIRECT ?? "").trim() || testDatabaseUrl;
process.env.LINTEL_TEST_DATABASE_CONFIRM = "1";

// A caller-supplied data dir (used by the integration lifecycle test to keep
// state across split runs); unit tests get a fresh directory each run.
process.env.LINTEL_DATA_DIR =
  process.env.LINTEL_DATA_DIR ?? mkdtempSync(path.join(tmpdir(), "lintel-test-"));
process.env.LINTEL_SCHEDULER_ENABLED = "false";
process.env.LINTEL_JOB_POLL_MS = "60000";
process.env.LINTEL_BASE_URL = "http://localhost:3000";
