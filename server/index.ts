import express, { Request, Response, NextFunction } from 'express'
import rateLimit from 'express-rate-limit'
import initSqlJs from 'sql.js'
import bcrypt from 'bcryptjs'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import JSZip from 'jszip'

const execFileAsync = promisify(execFile)
const app = express()
const port = Number(process.env.PORT || 8787)
const dataDir = path.resolve(process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : './data')
fs.mkdirSync(dataDir, { recursive: true })
const databasePath = process.env.DATABASE_PATH || path.join(dataDir, 'lintel.db')
const SQL = await initSqlJs({ locateFile: (file) => path.resolve('node_modules/sql.js/dist', file) })
const db: any = new SQL.Database(fs.existsSync(databasePath) ? new Uint8Array(fs.readFileSync(databasePath)) : undefined)
const nativePrepare = db.prepare.bind(db)
class Statement {
  constructor(private sql: string) {}
  private execute(params: unknown[]) { const statement = nativePrepare(this.sql); statement.bind(params as any); return statement }
  get(...params: unknown[]) { const statement = this.execute(params); try { return statement.step() ? statement.getAsObject() : undefined } finally { statement.free() } }
  all(...params: unknown[]) { const statement = this.execute(params); const rows: any[] = []; try { while (statement.step()) rows.push(statement.getAsObject()); return rows } finally { statement.free() } }
  run(...params: unknown[]) { const statement = this.execute(params); try { statement.step() } finally { statement.free() }; saveDatabase(); return this }
}
const sqlPrepare = (sql: string) => new Statement(sql)
;(db as any).prepare = sqlPrepare
;(db as any).pragma = () => undefined
db.exec('PRAGMA foreign_keys = ON;')
const saveDatabase = () => { const temporaryPath = `${databasePath}.tmp`; fs.writeFileSync(temporaryPath, Buffer.from(db.export())); fs.renameSync(temporaryPath, databasePath) }
db.exec(`
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS instances (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), name TEXT NOT NULL, slug TEXT NOT NULL, status TEXT NOT NULL, url TEXT, container_name TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), instance_id TEXT REFERENCES instances(id) ON DELETE CASCADE, kind TEXT NOT NULL, status TEXT NOT NULL, message TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS setups (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE, kind TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL, result TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS backups (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE, filename TEXT NOT NULL, path TEXT NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, checksum TEXT, status TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS health_records (id TEXT PRIMARY KEY, instance_id TEXT NOT NULL REFERENCES instances(id) ON DELETE CASCADE, status TEXT NOT NULL, latency_ms INTEGER, detail TEXT, checked_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS audit_events (id TEXT PRIMARY KEY, user_id TEXT, action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_instances_user ON instances(user_id);
CREATE INDEX IF NOT EXISTS idx_jobs_user ON jobs(user_id);
CREATE INDEX IF NOT EXISTS idx_health_instance ON health_records(instance_id, checked_at);
`)
saveDatabase()
// Preserve recorded deployment state; never convert an internal route into a fake running instance.

const now = () => new Date().toISOString()
const id = (prefix: string) => `${prefix}_${crypto.randomUUID()}`
const slugify = (value: string) => value.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48)
const publicInstance = (row: any) => ({ ...row, error: row.error || null })
const backupsDir = path.resolve(process.env.BACKUP_DIR || './backups')
fs.mkdirSync(backupsDir, { recursive: true })

app.use(express.json({ limit: '2mb', verify: (req, _res, buffer) => { (req as any).rawBody = Buffer.from(buffer) } }))
app.use(express.raw({ type: req => !req.is('application/json'), limit: '30mb' }))
app.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 300, standardHeaders: true, legacyHeaders: false }))
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('X-Frame-Options', 'SAMEORIGIN'); next() })

function userFromRequest(req: Request) {
  const token = req.headers.cookie?.match(/lintel_session=([^;]+)/)?.[1]
  if (!token) return null
  const session = db.prepare('SELECT s.*, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ? AND s.expires_at > ?').get(token, now()) as any
  return session || null
}
function requireAuth(req: Request, res: Response, next: NextFunction) {
  const user = userFromRequest(req)
  if (!user) return res.status(401).json({ error: 'Sign in is required.' })
  ;(req as any).user = user
  next()
}
function audit(userId: string | null, action: string, detail: unknown) { db.prepare('INSERT INTO audit_events VALUES (?, ?, ?, ?, ?)').run(id('audit'), userId, action, JSON.stringify(detail), now()) }
function ownedInstance(userId: string, instanceId: string) { return db.prepare('SELECT * FROM instances WHERE id = ? AND user_id = ?').get(instanceId, userId) as any }
function jobUpdate(jobId: string, status: string, message: string, error?: string) { db.prepare('UPDATE jobs SET status = ?, message = ?, error = ?, updated_at = ? WHERE id = ?').run(status, message, error || null, now(), jobId) }

app.get('/api/health', (_req, res) => res.json({ ok: true, database: 'sqlite', time: now() }))
app.post('/api/auth/register', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), name = String(req.body.name || '').trim(), password = String(req.body.password || '')
  if (!/^\S+@\S+\.\S+$/.test(email) || name.length < 2 || password.length < 10) return res.status(400).json({ error: 'Enter a valid name, email, and password with at least 10 characters.' })
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(email)) return res.status(409).json({ error: 'An account with that email already exists.' })
  const userId = id('usr')
  db.prepare('INSERT INTO users VALUES (?, ?, ?, ?, ?, ?)').run(userId, email, name, await bcrypt.hash(password, 12), 'user', now())
  const sessionId = id('sess'); db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sessionId, userId, new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString())
  res.setHeader('Set-Cookie', `lintel_session=${sessionId}; Path=/; HttpOnly; SameSite=Lax; ${process.env.NODE_ENV === 'production' ? 'Secure; ' : ''}Max-Age=2592000`)
  audit(userId, 'account.created', { email }); res.status(201).json({ user: { id: userId, email, name, role: 'user' } })
})
app.post('/api/auth/login', async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase(), password = String(req.body.password || ''), user = db.prepare('SELECT * FROM users WHERE email = ?').get(email) as any
  if (!user || !(await bcrypt.compare(password, user.password_hash))) return res.status(401).json({ error: 'Email or password is incorrect.' })
  const sessionId = id('sess'); db.prepare('INSERT INTO sessions VALUES (?, ?, ?)').run(sessionId, user.id, new Date(Date.now() + 1000 * 60 * 60 * 24 * 30).toISOString())
  res.setHeader('Set-Cookie', `lintel_session=${sessionId}; Path=/; HttpOnly; SameSite=Lax; ${process.env.NODE_ENV === 'production' ? 'Secure; ' : ''}Max-Age=2592000`)
  res.json({ user: { id: user.id, email: user.email, name: user.name, role: user.role } })
})
app.post('/api/auth/logout', (req, res) => { const token = req.headers.cookie?.match(/lintel_session=([^;]+)/)?.[1]; if (token) db.prepare('DELETE FROM sessions WHERE id = ?').run(token); res.setHeader('Set-Cookie', 'lintel_session=; Path=/; HttpOnly; Max-Age=0'); res.json({ ok: true }) })
app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: { id: (req as any).user.user_id, email: (req as any).user.email, name: (req as any).user.name, role: (req as any).user.role } }))

app.get('/api/overview', requireAuth, (req, res) => {
  const userId = (req as any).user.user_id
  const instances = db.prepare('SELECT * FROM instances WHERE user_id = ? ORDER BY created_at DESC').all(userId).map(publicInstance)
  const jobs = db.prepare('SELECT * FROM jobs WHERE user_id = ? ORDER BY created_at DESC LIMIT 10').all(userId)
  const setups = db.prepare('SELECT s.*, i.name as instance_name FROM setups s JOIN instances i ON i.id = s.instance_id WHERE s.user_id = ? ORDER BY s.created_at DESC LIMIT 10').all(userId)
  const health = db.prepare('SELECT h.* FROM health_records h JOIN instances i ON i.id = h.instance_id WHERE i.user_id = ? ORDER BY h.checked_at DESC LIMIT 10').all(userId)
  res.json({ instances, jobs, setups, health })
})
app.get('/api/instances', requireAuth, (req, res) => { const userId = (req as any).user.user_id; res.json({ instances: db.prepare('SELECT * FROM instances WHERE user_id = ? ORDER BY created_at DESC').all(userId).map(publicInstance) }) })
app.post('/api/instances', requireAuth, (req, res) => {
  const userId = (req as any).user.user_id, name = String(req.body.name || '').trim(), slug = slugify(String(req.body.slug || name))
  if (name.length < 3 || slug.length < 3) return res.status(400).json({ error: 'Give the tournament a name and a slug with at least 3 characters.' })
  if (db.prepare('SELECT id FROM instances WHERE slug = ?').get(slug)) return res.status(409).json({ error: 'That identifier is already in use.' })
  const instanceId = id('ins'), jobId = id('job'), timestamp = now()
  db.prepare('INSERT INTO instances VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(instanceId, userId, name, slug, 'queued', null, null, null, timestamp, timestamp)
  db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(jobId, userId, instanceId, 'deploy', 'queued', 'Real Tabbycat deployment queued.', null, timestamp, timestamp)
  audit(userId, 'instance.created', { instanceId, slug, mode: 'real-tabbycat' })
  void deployInstance(instanceId, jobId, userId)
  res.status(202).json({ instance: publicInstance(db.prepare('SELECT * FROM instances WHERE id = ?').get(instanceId)), jobId })
})
app.get('/api/instances/:id', requireAuth, (req, res) => { const instance = ownedInstance((req as any).user.user_id, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); res.json({ instance: publicInstance(instance), jobs: db.prepare('SELECT * FROM jobs WHERE instance_id = ? ORDER BY created_at DESC').all(instance.id), health: db.prepare('SELECT * FROM health_records WHERE instance_id = ? ORDER BY checked_at DESC LIMIT 20').all(instance.id), backups: db.prepare('SELECT id, filename, bytes, checksum, status, error, created_at FROM backups WHERE instance_id = ? ORDER BY created_at DESC').all(instance.id), setups: db.prepare('SELECT * FROM setups WHERE instance_id = ? ORDER BY created_at DESC').all(instance.id) }) })
app.post('/api/instances/:id/retry', requireAuth, async (req, res) => { const userId = (req as any).user.user_id, instance = ownedInstance(userId, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); if (!['failed', 'blocked'].includes(instance.status)) return res.status(409).json({ error: 'Only failed or blocked deployments can be retried.' }); if (instance.container_name?.startsWith('render:')) { try { await renderRequest(`/services/${instance.container_name.slice(7)}`, { method: 'DELETE' }) } catch { /* cleanup of the failed provider service is best effort */ } } const jobId = id('job'), timestamp = now(); db.prepare('UPDATE instances SET status = ?, error = ?, url = ?, container_name = ?, updated_at = ? WHERE id = ?').run('queued', null, null, null, timestamp, instance.id); db.prepare('INSERT INTO jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(jobId, userId, instance.id, 'deploy', 'queued', 'Retry queued.', null, timestamp, timestamp); audit(userId, 'deployment.retried', { instanceId: instance.id, jobId }); void deployInstance(instance.id, jobId, userId); res.status(202).json({ jobId }) })
app.post('/api/instances/:id/restart', requireAuth, async (req, res) => { const instance = ownedInstance((req as any).user.user_id, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); if (!instance.container_name) return res.status(409).json({ error: 'This instance has no provisioned service to restart.' }); try { if (instance.container_name.startsWith('render:')) await renderRequest(`/services/${instance.container_name.slice(7)}/restart`, { method: 'POST' }); else await execFileAsync(process.env.DOCKER_BIN || 'docker', ['restart', instance.container_name], { timeout: 60000 }); await recordHealth(instance); audit((req as any).user.user_id, 'instance.restarted', { instanceId: instance.id }); res.json({ ok: true }) } catch (e: any) { res.status(502).json({ error: `Restart failed: ${e?.message || 'The provider returned an error.'}` }) } })
app.delete('/api/instances/:id', requireAuth, async (req, res) => { const userId = (req as any).user.user_id, instance = ownedInstance(userId, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); try { if (instance.container_name?.startsWith('render:')) await renderRequest(`/services/${instance.container_name.slice(7)}`, { method: 'DELETE' }); else if (instance.container_name && !instance.container_name.startsWith('internal:')) await execFileAsync(process.env.DOCKER_BIN || 'docker', ['rm', '-f', instance.container_name], { timeout: 60000 }); } catch (e: any) { return res.status(502).json({ error: `Provider cleanup failed. The tournament record was retained so cleanup can be retried. ${e?.message || ''}` }) } db.prepare('DELETE FROM instances WHERE id = ?').run(instance.id); audit(userId, 'instance.deleted', { instanceId: instance.id }); res.json({ ok: true }) })

app.post('/api/instances/:id/health', requireAuth, async (req, res) => { const instance = ownedInstance((req as any).user.user_id, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); const health = await recordHealth(instance); res.json({ health }) })
app.post('/api/instances/:id/backups', requireAuth, async (req, res) => { const instance = ownedInstance((req as any).user.user_id, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); const backupId = id('bkp'), filename = `${instance.slug}-${new Date().toISOString().replace(/[:.]/g, '-')}.zip`, backupPath = path.join(backupsDir, filename); db.prepare('INSERT INTO backups VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(backupId, (req as any).user.user_id, instance.id, filename, backupPath, 0, null, 'running', null, now()); try { if (!instance.container_name) throw new Error('Backup is blocked because this instance has not completed a real deployment.'); if (instance.container_name.startsWith('render:')) throw new Error('Backups for Render-hosted Tabbycat are not implemented. No database or media export was performed.'); const { stdout } = await execFileAsync(process.env.DOCKER_BIN || 'docker', ['exec', instance.container_name, 'sh', '-lc', 'python manage.py dumpdata --natural-foreign --natural-primary --indent 2'], { timeout: 120000, maxBuffer: 20 * 1024 * 1024 }); const zip = new JSZip(); zip.file('tabbycat-dump.json', stdout); zip.file('manifest.json', JSON.stringify({ instance: instance.slug, createdAt: now(), source: 'docker exec manage.py dumpdata' }, null, 2)); const data = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }); fs.writeFileSync(backupPath, data); const checksum = crypto.createHash('sha256').update(data).digest('hex'); db.prepare('UPDATE backups SET bytes = ?, checksum = ?, status = ? WHERE id = ?').run(data.length, checksum, 'completed', backupId); audit((req as any).user.user_id, 'backup.created', { backupId }); res.status(201).json({ backup: db.prepare('SELECT id, filename, bytes, checksum, status, error, created_at FROM backups WHERE id = ?').get(backupId) }) } catch (e: any) { db.prepare('UPDATE backups SET status = ?, error = ? WHERE id = ?').run('failed', e?.message || 'Backup failed.', backupId); res.status(502).json({ error: e?.message || 'Backup failed.' }) } })
app.get('/api/backups/:id/download', requireAuth, (req, res) => { const backup = db.prepare('SELECT b.* FROM backups b WHERE b.id = ? AND b.user_id = ?').get(req.params.id, (req as any).user.user_id) as any; if (!backup || backup.status !== 'completed' || !fs.existsSync(backup.path)) return res.status(404).json({ error: 'Backup is not available.' }); res.download(backup.path, backup.filename) })
app.post('/api/instances/:id/setups', requireAuth, (req, res) => { const instance = ownedInstance((req as any).user.user_id, req.params.id); if (!instance) return res.status(404).json({ error: 'Tournament not found.' }); const kind = String(req.body.kind || ''), payload = req.body.payload || {}; if (!['configure', 'import'].includes(kind)) return res.status(400).json({ error: 'Unsupported setup operation.' }); const setupId = id('stp'), timestamp = now(); db.prepare('INSERT INTO setups VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(setupId, (req as any).user.user_id, instance.id, kind, JSON.stringify(payload), 'queued', null, null, timestamp, timestamp); void executeSetup(setupId, instance); res.status(202).json({ setup: db.prepare('SELECT * FROM setups WHERE id = ?').get(setupId) }) })
app.get('/api/settings', requireAuth, (req, res) => { const u = (req as any).user; res.json({ user: { name: u.name, email: u.email, role: u.role } }) })
app.put('/api/settings', requireAuth, async (req, res) => { const name = String(req.body.name || '').trim(); if (name.length < 2) return res.status(400).json({ error: 'Name is too short.' }); db.prepare('UPDATE users SET name = ? WHERE id = ?').run(name, (req as any).user.user_id); res.json({ ok: true, name }) })
app.get('/api/admin', requireAuth, (req, res) => { if ((req as any).user.role !== 'admin') return res.status(403).json({ error: 'Operator access is required.' }); res.json({ users: db.prepare('SELECT id, email, name, role, created_at FROM users ORDER BY created_at DESC').all(), instances: db.prepare('SELECT i.*, u.email FROM instances i JOIN users u ON u.id = i.user_id ORDER BY i.created_at DESC').all(), jobs: db.prepare('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100').all(), audit: db.prepare('SELECT * FROM audit_events ORDER BY created_at DESC LIMIT 100').all() }) })

const renderApiBase = 'https://api.render.com/v1'
async function renderRequest(endpoint: string, init: RequestInit = {}) {
  if (!process.env.RENDER_API_KEY) throw new Error('Render provisioning is not configured. Set RENDER_API_KEY on the Lintel service.')
  const response = await fetch(`${renderApiBase}${endpoint}`, { ...init, headers: { Authorization: `Bearer ${process.env.RENDER_API_KEY}`, 'Content-Type': 'application/json', ...(init.headers || {}) } })
  const body = await response.json().catch(() => ({})) as any
  if (!response.ok) throw new Error(body?.message || body?.error || `Render API returned HTTP ${response.status}.`)
  return body
}
async function provisionRenderDatabase(_instance: any) {
  throw new Error('Per-tournament PostgreSQL provisioning is not implemented. Refusing to attach a shared database URL to a customer tournament.')
}
async function provisionRenderService(instance: any, database: { id: string; connectionString: string | null }) {
  if (!process.env.RENDER_OWNER_ID) throw new Error('Render provisioning is not configured. Set RENDER_OWNER_ID to the Render workspace ID.')
  if (!database.connectionString) throw new Error('Render created the database but did not return a connection string yet. Configure the database manually or retry after it is ready.')
  const serviceName = `${instance.slug}-${instance.id.slice(-6)}`.slice(0, 52)
  const created = await renderRequest('/services', { method: 'POST', body: JSON.stringify({ type: 'web_service', name: serviceName, ownerId: process.env.RENDER_OWNER_ID, repo: process.env.RENDER_TABBYCAT_REPO || 'https://github.com/TabbycatDebate/tabbycat', branch: process.env.RENDER_TABBYCAT_BRANCH || 'develop', autoDeployTrigger: 'off', envVars: [{ key: 'DATABASE_URL', value: database.connectionString }, { key: 'SECRET_KEY', value: crypto.randomBytes(32).toString('hex') }, { key: 'ALLOWED_HOSTS', value: '*' }, { key: 'PORT', value: '10000' }], serviceDetails: { runtime: 'docker', plan: process.env.RENDER_SERVICE_PLAN || 'free', region: process.env.RENDER_REGION || 'virginia', dockerContext: '.', dockerfilePath: './Dockerfile', dockerCommand: "sed -i 's/listen 8000;/listen ${PORT:-10000};/' config/nginx.conf && ./bin/docker-run-honcho.sh", healthCheckPath: '/' } }) })
  const service = created?.service || created
  return { id: service.id, url: service?.serviceDetails?.url || service?.url || null }
}
async function waitForRenderService(serviceId: string, initialUrl: string | null) {
  const deadline = Date.now() + 8 * 60 * 1000
  let url = initialUrl
  while (Date.now() < deadline) {
    const service = await renderRequest(`/services/${serviceId}`)
    const current = service?.service || service
    url = current?.serviceDetails?.url || current?.url || url
    if (url) { try { const response = await fetch(url, { signal: AbortSignal.timeout(10000) }); if (response.ok && /tabbycat|csrfmiddlewaretoken/i.test(await response.text())) return url } catch { /* service is still starting */ } }
    await new Promise(resolve => setTimeout(resolve, 10000))
  }
  throw new Error('Render created the service but it did not pass its HTTP health check within 8 minutes.')
}
async function deployInstance(instanceId: string, jobId: string, userId: string) {
  let createdRenderServiceId: string | null = null
  db.prepare('UPDATE instances SET status = ?, updated_at = ? WHERE id = ?').run('deploying', now(), instanceId); jobUpdate(jobId, 'running', 'Validating the deployment environment.')
  const instance = db.prepare('SELECT * FROM instances WHERE id = ?').get(instanceId) as any
  try {
    jobUpdate(jobId, 'running', 'Checking isolated tournament database prerequisites.')
    const database = await provisionRenderDatabase(instance)
    jobUpdate(jobId, 'running', 'Creating the Tabbycat service on Render.')
    const service = await provisionRenderService(instance, database)
    createdRenderServiceId = service.id
    db.prepare('UPDATE instances SET status = ?, url = ?, container_name = ?, updated_at = ? WHERE id = ?').run('deploying', service.url, `render:${service.id}`, now(), instanceId)
    jobUpdate(jobId, 'running', 'Waiting for Tabbycat to pass its HTTP health check.')
    const url = await waitForRenderService(service.id, service.url)
    db.prepare('UPDATE instances SET status = ?, url = ?, updated_at = ? WHERE id = ?').run('running', url, now(), instanceId)
    jobUpdate(jobId, 'completed', 'Tabbycat service is live on Render.')
    await recordHealth({ ...instance, url, container_name: `render:${service.id}`, status: 'running' })
    audit(userId, 'deployment.completed', { instanceId, renderServiceId: service.id, renderDatabaseId: database.id, url })
  } catch (e: any) {
    const message = e?.message || 'Render deployment failed.'
    if (createdRenderServiceId) { try { await renderRequest(`/services/${createdRenderServiceId}`, { method: 'DELETE' }); db.prepare('UPDATE instances SET container_name = NULL, url = NULL WHERE id = ?').run(instanceId) } catch (cleanupError: any) { console.error(JSON.stringify({ level: 'error', event: 'deployment.cleanup_failed', instanceId, serviceId: createdRenderServiceId, error: cleanupError?.message || 'Provider cleanup failed.' })) } }
    const status = message.includes('not configured') || message.includes('not implemented') || message.includes('Refusing to attach') ? 'blocked' : 'failed'
    db.prepare('UPDATE instances SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(status, message, now(), instanceId)
    jobUpdate(jobId, 'failed', status === 'blocked' ? message : 'Render deployment failed.', message)
    audit(userId, status === 'blocked' ? 'deployment.blocked' : 'deployment.failed', { instanceId, message })
  }
}
async function recordHealth(instance: any) { const start = Date.now(); let status = 'unreachable', detail = 'No deployed container is available.'; try { if (!instance.url && instance.container_name) { await execFileAsync(process.env.DOCKER_BIN || 'docker', ['inspect', instance.container_name], { timeout: 10000 }); status = 'running'; detail = 'Container is present. HTTP URL is not configured.' } else if (instance.url) { const response = await fetch(instance.url, { signal: AbortSignal.timeout(10000) }); status = response.ok ? 'healthy' : 'degraded'; detail = `HTTP ${response.status}` } } catch (e: any) { detail = e?.message || detail } const health = { id: id('hlth'), instance_id: instance.id, status, latency_ms: Date.now() - start, detail, checked_at: now() }; db.prepare('INSERT INTO health_records VALUES (?, ?, ?, ?, ?, ?)').run(health.id, health.instance_id, health.status, health.latency_ms, health.detail, health.checked_at); return health }
async function executeSetup(setupId: string, _instance: any) { const setup = db.prepare('SELECT * FROM setups WHERE id = ?').get(setupId) as any; db.prepare('UPDATE setups SET status = ?, updated_at = ? WHERE id = ?').run('running', now(), setupId); const message = setup.kind === 'import' ? 'Tabbycat CSV-Importers runs through authenticated Tabbycat API endpoints. Lintel does not yet implement that protocol, so no CSV was applied.' : 'Lintel does not yet apply tournament configuration to Tabbycat. No settings were changed.'; db.prepare('UPDATE setups SET status = ?, error = ?, updated_at = ? WHERE id = ?').run('failed', message, now(), setupId); audit(setup.user_id, 'setup.unsupported', { setupId, kind: setup.kind }) }

app.use('/t/:slug', async (req, res, next) => {
  const slug = String((req.params as any).slug || '')
  const instance = db.prepare('SELECT * FROM instances WHERE slug = ?').get(slug) as any
  if (!instance) return next()
  const upstream = typeof instance.url === 'string' && /^https?:\/\//i.test(instance.url)
    ? instance.url
    : process.env.TABBYCAT_SERVICE_URL
  if (!upstream) return res.status(503).send('This tournament has no live Tabbycat deployment yet.')
  const marker = `/t/${slug}`
  const suffix = req.originalUrl.slice(marker.length) || '/'
  const globalRoute = /^\/(?:static|media|accounts|admin|api\/v1|robots\.txt|favicon\.ico)(?:\/|$)/
  const tenantPath = `${marker}${suffix === '/' ? '/' : suffix}`
  const upstreamPath = suffix === '/' ? tenantPath : globalRoute.test(suffix) ? suffix : tenantPath
  const target = `${upstream.replace(/\/$/, '')}${upstreamPath}`
  try {
    const headers: Record<string, string> = { 'X-Forwarded-Prefix': marker, 'X-Forwarded-Host': req.get('host') || '', 'X-Forwarded-Proto': req.get('x-forwarded-proto') || req.protocol }
    for (const header of ['accept', 'accept-language', 'authorization', 'user-agent', 'content-type']) { const value = req.get(header); if (value) headers[header] = value }
    const cookies = (req.get('cookie') || '').split(';').map(part => part.trim()).filter(part => part && !part.startsWith('lintel_session=')).join('; ')
    if (cookies) headers.cookie = cookies
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : ((req as any).rawBody || (Buffer.isBuffer(req.body) ? req.body : undefined))
    const upstreamResponse = await fetch(target, { method: req.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(30000) })
    const responseType = upstreamResponse.headers.get('content-type') || ''
    res.status(upstreamResponse.status)
    upstreamResponse.headers.forEach((value, key) => { if (!['content-length', 'transfer-encoding', 'location', 'set-cookie'].includes(key)) res.setHeader(key, value) })
    const cookiesFromUpstream = upstreamResponse.headers.getSetCookie().map(cookie => cookie.replace(/;\s*Domain=[^;]*/ig, '').replace(/;\s*Path=\//ig, `; Path=${marker}/`))
    if (cookiesFromUpstream.length) res.setHeader('set-cookie', cookiesFromUpstream)
    const location = upstreamResponse.headers.get('location'); if (location) {
      const dest = new URL(location, upstream)
      if (dest.origin !== new URL(upstream).origin) res.setHeader('location', location)
      else {
        const tenantMatch = dest.pathname.match(/^\/t\/[^/]+(.*)$/)
        const routedPath = tenantMatch ? `${marker}${tenantMatch[1] || '/'}` : `${marker}${dest.pathname === '/' ? '/' : dest.pathname}`
        res.setHeader('location', `${routedPath}${dest.search}${dest.hash}`)
      }
    }
    if (responseType.includes('text/html')) { let html = await upstreamResponse.text(); html = html.replaceAll('href="/', `href="${marker}/`).replaceAll('src="/', `src="${marker}/`).replaceAll('action="/', `action="${marker}/`).replaceAll('srcset="/', `srcset="${marker}/`); return res.send(html) }
    if (responseType.includes('text/css')) { const css = (await upstreamResponse.text()).replace(/url\(\s*(["']?)\/(static|media)\//gi, (_match, quote, assetPath) => `url(${quote}${marker}/${assetPath}/`); return res.send(css) }
    const buffer = Buffer.from(await upstreamResponse.arrayBuffer()); res.send(buffer)
  } catch (error) { res.status(502).json({ error: 'The Tabbycat resource is starting or unavailable.', detail: error instanceof Error ? error.message : 'Upstream request failed.' }) }
})

const clientDist = path.resolve('dist')
if (fs.existsSync(clientDist)) { app.use(express.static(clientDist)); app.use((_req, res) => res.sendFile(path.join(clientDist, 'index.html'))) }
app.listen(port, '0.0.0.0', () => console.log(`Lintel server listening on ${port}`))
