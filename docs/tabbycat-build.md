# Building Tabbycat once, and durable assistant operations

Two production failures drove the design described here:

1. A tournament deployment failed with
   `npm run build exited with code 1`, `v8::internal::HeapAllocator::AllocateRawWithRetryOrFailSlowPath`,
   `Runtime_AllocateInYoungGeneration` and `build-vue exited with code 134`.
2. Asking the assistant to "Create a tournament for Ottawa WSDC" showed
   "Failed to fetch" while the tournament had already been created.

## 1. Why `npm run build` ran for a tournament

`ensureVersionReady()` in `src/server/tabbycat/prepare.ts` prepares a Tabbycat
release: git mirror, checkout, Python environment, `npm ci`, `npm run build`.
The result was cached per version in `LINTEL_DATA_DIR/cache`. On Render Free the
data directory is `/tmp/lintel`, which is wiped on every restart and deploy, so
the cache was always empty. The first deployment after each restart therefore
ran the whole prepare step, including Tabbycat's Vue build.

That build is a Vite + Vue + Sass compile of the whole front end. Node grows
past the roughly 512 MB a Render Free service has, the V8 young-generation
allocator cannot get more pages, and the process aborts with signal 134.

Raising `--max-old-space-size` does not help: the limit is the container's
memory, not Node's default heap. The fix is to stop building inside the service.

## 2. What changed

- **The image prebuilds the release.** `Dockerfile` sets
  `LINTEL_TABBYCAT_BUNDLE_DIR=/opt/lintel-tabbycat` and runs
  `bun scripts/prebuild-tabbycat.ts` during the image build. The managed
  Python interpreter is installed under `/opt/uv-python` via
  `UV_PYTHON_INSTALL_DIR`, never under `/root/.local`. That script clones
  the tag, runs `npm ci` and `npm run build`, creates the Python environment
  with `uv`, installs the locked requirements, checks the built files exist,
  then deletes `node_modules`, `.git` and caches.
- **Runtime copies, never builds.** `ensureVersionReady()` sees
  `isVersionBundled(version)`, copies the prepared code tree into the writable
  cache (`seedFromBundle`) and returns. No git clone, no npm, no pip.
- **One shared Python environment.** `venvDir()` returns the bundled venv
  directly. Copying it would break the absolute paths in its shebangs; the
  environment is read-only, so every tournament can share it safely.
- **Each tournament keeps its own code tree.** `deployInstance()` copies the
  prepared release into `instances/<slug>/code`. The per-instance asset URL
  rewrite (`/static/vue/` → `/t/<slug>/static/vue/`) and the generated
  `lintel_settings.py` need their own tree, so compiled assets are shared as
  input but each instance's copy is independent.
- **A missing bundle fails loudly.** If `LINTEL_TABBYCAT_BUNDLE_DIR` is set but
  the release is absent, preparation stops with an instruction to rebuild the
  image. It never falls back to an in-service build that would OOM.
- **One gunicorn worker on the free plan.** `LINTEL_TABBYCAT_WORKERS=1` is set in
  `render.yaml`; two Python workers plus Bun do not fit in 512 MB.

The cache is still used: seeding copies the release once per boot, so a second
tournament deployment on the same boot does no copy of the release itself.

## 3. Deployment stages and safe rebuilds

Migration 5 adds `deploy_stage`, `deploy_stage_at` and `deploy_stage_history` to
`instances`. A deployment records each stage as it starts:

`record → database → code → dependencies → frontend → migrate → static →
tournament → start → health`

The API, the tournament page and the assistant's `get_tournament_status` tool
all read this, so a failure names the stage that broke instead of only saying
"failed".

Rebuilding is now data-safe:

- `instances/<slug>/deployed.json` is written only after a successful health
  check.
- A rebuild of an instance that has this marker keeps its database and its
  `data/media`; only the code tree, static files and logs are replaced.
- The tournament importer is skipped when the tournament row already exists, so
  a rebuild cannot reset teams, rounds or results.
- A first deployment that never succeeded still starts from a clean database;
  `canRebuildInstance()` states which case applies.

## 4. Durable assistant operations

`ai_operations` and `ai_operation_calls` (migration 5) make a chat turn a
server-side operation:

- `POST /api/ai/chat` stores the operation, returns **202** with its id, and
  runs the model/tool loop in the background. Closing the tab, locking the
  phone or losing the connection does not cancel it.
- `GET /api/ai/operations/:id` returns status, progress and the result;
  `GET /api/ai/operations?conversationId=…` lists a conversation so a result
  produced while the app was closed can be recovered.
- The client sends a stable `requestId` with every message. The unique index
  `(user_id, request_key)` means a retry returns the existing operation instead
  of starting a new turn.
- Each tool call is recorded with a hash of its name and exact arguments. If the
  same call happens again inside the same operation, the stored output is
  returned and the action is not performed twice.
- `create_tournament` also treats an existing tournament with the same address
  as success for its owner, so even a fresh operation cannot create a duplicate.
- Progress labels ("Thinking", "Creating the tournament", …) and finished steps
  are stored, so the page can show what is happening and what already happened.
- After a restart, operations that were queued or running are closed with
  `errorKind: "server_restart"`, listing the steps that completed. The job queue
  that a tool started (a tournament deploy, for example) continues on its own.

Error kinds are explicit: `network`, `timeout`, `backend_unavailable`,
`provider`, `tool`, `job`, `server_restart`. The page no longer shows every
failure as "Failed to fetch".

## 5. Limits that remain on Render Free

- No persistent disk: the prepared-release cache and tournament files live in
  `/tmp` and are lost on restart. Metadata and durable operations are in
  PostgreSQL, and a waking service rebuilds tournament files from the image
  bundle and object storage.
- 512 MB of memory: one gunicorn worker and one tournament at a time are
  realistic. The Tabbycat build is no longer part of the service's memory use.
- Services sleep when idle; the first request after a sleep is slow.


## 6. Runtime-user Python permissions

A later image build exposed a second failure mode: the image was built as root,
so uv installed its managed Python interpreter under `/root/.local/share/uv`.
The virtualenv at `/opt/lintel-tabbycat/v2.12.1/venv` linked to that
interpreter. The service itself runs as the unprivileged `lintel` user, which
cannot traverse `/root`; Django migration therefore failed with
`EACCES: permission denied, posix_spawn .../venv/bin/python`.

The Dockerfile now sets `UV_PYTHON_INSTALL_DIR=/opt/uv-python` before creating
the virtualenv and creates that directory with world-traversable permissions.
It also creates the `lintel` runtime account before prebuilding, then executes
the bundled Python interpreter and Gunicorn as that exact user during the
image build. The build fails if either binary is not executable, if Python
resolves back into `/root`, or if Django cannot import. This catches the
original failure before an image can be published.

The runtime bundle completeness check also requires `venv/bin/python`, not
just Gunicorn, so an incomplete image is rejected before a tournament is
created from it.
