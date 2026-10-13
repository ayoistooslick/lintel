import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import { createServer as createHttpServer, type Server } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import initSqlJs from 'sql.js'

let root = ''
let databasePath = ''
let backupDir = ''
let port = 0
let child: ChildProcess | undefined
let baseUrl = ''
let upstream: Server | undefined
let upstreamUrl = ''
let upstreamCapture: { path: string; body: string; cookie: string | undefined } | undefined

type Account = { cookie: string; userId: string }

async function availablePort() {
  const server = createNetServer()
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Could not allocate test port')
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return address.port
}

async function startServer() {
  child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server/index.ts'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), DATABASE_PATH: databasePath, BACKUP_DIR: backupDir, NODE_ENV: 'test', RENDER_API_KEY: '', RENDER_OWNER_ID: '', TABBYCAT_SERVICE_URL: upstreamUrl },
    stdio: 'ignore',
  })
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Lintel server exited before readiness (${child.exitCode})`)
    try {
      const response = await fetch(`${baseUrl}/api/health`, { signal: AbortSignal.timeout(500) })
      if (response.ok) return
    } catch { /* server still starting */ }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('Lintel server did not become ready')
}

async function stopServer() {
  if (!child || child.exitCode !== null) return
  const current = child
  current.kill('SIGTERM')
  await Promise.race([
    new Promise<void>(resolve => current.once('exit', () => resolve())),
    new Promise<void>(resolve => setTimeout(resolve, 3000)),
  ])
  child = undefined
}

async function request(pathname: string, options: RequestInit = {}) {
  return fetch(`${baseUrl}${pathname}`, options)
}

async function register(email: string, name: string): Promise<Account> {
  const response = await request('/api/auth/register', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, name, password: 'long-secure-test-password' }),
  })
  expect(response.status).toBe(201)
  const user = await response.json() as { user: { id: string } }
  const cookie = response.headers.get('set-cookie')?.split(';')[0]
  if (!cookie) throw new Error('Registration did not set an authentication cookie')
  return { cookie, userId: user.user.id }
}

describe('Lintel HTTP integration and persistence', () => {
  beforeAll(async () => {
    root = path.resolve(process.cwd())
    const directory = mkdtempSync(path.join(tmpdir(), 'lintel-integration-'))
    databasePath = path.join(directory, 'lintel.db')
    backupDir = path.join(directory, 'backups')
    port = await availablePort()
    baseUrl = `http://127.0.0.1:${port}`
    upstream = createHttpServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      upstreamCapture = { path: req.url || '', body: Buffer.concat(chunks).toString(), cookie: req.headers.cookie }
      res.setHeader('set-cookie', 'tabbycat_session=upstream-cookie; Path=/; HttpOnly; SameSite=Lax')
      if (req.url === '/t/northbridge-open/redirect') {
        res.statusCode = 302
        res.setHeader('location', '/accounts/login/?next=/t/northbridge-open/')
      }
      if (req.url === '/static/tabbycat.css') {
        res.setHeader('content-type', 'text/css')
        res.end('body{background:url("/static/fonts/debate.woff2")}')
        return
      }
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(upstreamCapture))
    })
    await new Promise<void>(resolve => upstream!.listen(0, '127.0.0.1', resolve))
    const upstreamAddress = upstream.address()
    if (!upstreamAddress || typeof upstreamAddress === 'string') throw new Error('Could not start upstream test service')
    upstreamUrl = `http://127.0.0.1:${upstreamAddress.port}`
    await startServer()
  }, 20000)

  afterAll(async () => {
    await stopServer()
    if (upstream?.listening) await new Promise<void>(resolve => upstream!.close(() => resolve()))
    if (databasePath) rmSync(path.dirname(databasePath), { recursive: true, force: true })
  })

  it('authenticates users, prevents cross-user access, and persists records across restart', async () => {
    const alice = await register('alice@example.test', 'Alice Tester')
    const bob = await register('bob@example.test', 'Bob Tester')

    const badLogin = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.test', password: 'incorrect-password' }),
    })
    expect(badLogin.status).toBe(401)
    const goodLogin = await request('/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'alice@example.test', password: 'long-secure-test-password' }),
    })
    expect(goodLogin.status).toBe(200)
    expect(goodLogin.headers.get('set-cookie')).toContain('HttpOnly')

    const unauthenticated = await request('/api/instances')
    expect(unauthenticated.status).toBe(401)

    const created = await request('/api/instances', {
      method: 'POST',
      headers: { cookie: alice.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Northbridge Open', slug: 'northbridge-open' }),
    })
    expect(created.status).toBe(202)
    const body = await created.json() as { instance: { id: string; status: string } }
    expect(body.instance.id).toBeTruthy()

    const foreignAccess = await request(`/api/instances/${body.instance.id}`, { headers: { cookie: bob.cookie } })
    expect(foreignAccess.status).toBe(404)

    const duplicateSlug = await request('/api/instances', {
      method: 'POST',
      headers: { cookie: bob.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Another Tournament', slug: 'northbridge-open' }),
    })
    expect(duplicateSlug.status).toBe(409)

    const setupResponse = await request(`/api/instances/${body.instance.id}/setups`, {
      method: 'POST',
      headers: { cookie: alice.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'configure', payload: { TOURNAMENT_NAME: 'Northbridge Open' } }),
    })
    expect(setupResponse.status).toBe(202)
    const setupBody = await setupResponse.json() as { setup: { id: string } }

    let state: any
    for (let attempt = 0; attempt < 40; attempt++) {
      const details = await request(`/api/instances/${body.instance.id}`, { headers: { cookie: alice.cookie } })
      state = await details.json()
      if (state.instance.status === 'blocked' && state.setups?.[0]?.id === setupBody.setup.id && state.setups[0].status === 'failed') break
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    expect(state.instance.status).toBe('blocked')
    expect(state.instance.url).toBeNull()
    expect(state.setups[0].status).toBe('failed')
    expect(state.setups[0].result).toBeNull()
    expect(state.setups[0].error).toMatch(/does not yet apply/)

    const tournamentPage = await request('/t/northbridge-open/', { headers: { cookie: alice.cookie } })
    expect(tournamentPage.status).toBe(200)
    expect(upstreamCapture?.path).toBe('/t/northbridge-open/')

    const proxied = await request('/t/northbridge-open/api/v1/import/?source=lintel', {
      method: 'POST',
      headers: {
        cookie: `${alice.cookie}; tabbycat_session=browser-cookie`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: 'team_name=Northbridge+One&institution=Northbridge+University',
    })
    expect(proxied.status).toBe(200)
    expect(upstreamCapture).toEqual({
      path: '/api/v1/import/?source=lintel',
      body: 'team_name=Northbridge+One&institution=Northbridge+University',
      cookie: 'tabbycat_session=browser-cookie',
    })
    expect(proxied.headers.get('set-cookie')).toContain('Path=/t/northbridge-open/')

    const staticAsset = await request('/t/northbridge-open/static/tabbycat.css')
    expect(staticAsset.status).toBe(200)
    expect(upstreamCapture?.path).toBe('/static/tabbycat.css')
    expect(await staticAsset.text()).toContain('url("/t/northbridge-open/static/fonts/debate.woff2")')

    const redirect = await request('/t/northbridge-open/redirect', { redirect: 'manual' })
    expect(redirect.status).toBe(302)
    expect(redirect.headers.get('location')).toBe('/t/northbridge-open/accounts/login/?next=/t/northbridge-open/')

    await stopServer()
    const SQL = await initSqlJs()
    const persistedDb = new SQL.Database(new Uint8Array(readFileSync(databasePath)))
    persistedDb.run('UPDATE instances SET status = ?, container_name = ? WHERE id = ?', ['running', 'render:srv-render-fixture', body.instance.id])
    writeFileSync(databasePath, Buffer.from(persistedDb.export()))
    persistedDb.close()
    await startServer()

    const unsupportedBackup = await request(`/api/instances/${body.instance.id}/backups`, {
      method: 'POST',
      headers: { cookie: alice.cookie, 'content-type': 'application/json' },
    })
    expect(unsupportedBackup.status).toBe(502)
    expect((await unsupportedBackup.json() as { error: string }).error).toMatch(/No database or media export was performed/)
    const backupState = await request(`/api/instances/${body.instance.id}`, { headers: { cookie: alice.cookie } })
    const backupRecords = await backupState.json() as { backups: Array<{ status: string; error: string }> }
    expect(backupRecords.backups[0]).toMatchObject({ status: 'failed' })
    expect(backupRecords.backups[0].error).toMatch(/No database or media export was performed/)
    expect(existsSync(backupDir) ? readdirSync(backupDir) : []).toHaveLength(0)

    await stopServer()
    await startServer()

    const persisted = await request('/api/instances', { headers: { cookie: alice.cookie } })
    expect(persisted.status).toBe(200)
    const records = await persisted.json() as { instances: Array<{ id: string; slug: string; status: string }> }
    expect(records.instances).toHaveLength(1)
    expect(records.instances[0]).toMatchObject({ id: body.instance.id, slug: 'northbridge-open', status: 'running' })

    const session = await request('/api/auth/me', { headers: { cookie: alice.cookie } })
    expect(session.status).toBe(200)
    expect((await session.json() as { user: { id: string } }).user.id).toBe(alice.userId)
  }, 30000)
})
