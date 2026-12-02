import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApplication } from '@/composition'
import { httpLog } from '@/platform/http/app'
import {
  composedApplication,
  composedSettings,
  WEBHOOK_SECRET,
  type ComposedApplication,
} from '@/test-fixtures'
import { seedUser, testDatabase } from '@test-support/database'
import { CSRF_COOKIE } from '@/platform/auth/cookies'
import { guestHeaders, jsonOf, setCookies, signedInHeaders } from '@test-support/http'

/**
 * The composition root against the test database: every module's routes are mounted (one smoke
 * request each), the three workers start and stop cleanly, and the built frontend is served with
 * the SPA fallback and the cache rules when a dist directory is configured.
 */

let composed: ComposedApplication | undefined
// Registered before `testDatabase()` so the pool closes before the database is dropped.
afterAll(async () => {
  await composed?.stop()
})
const database = testDatabase()
beforeAll(async () => {
  composed = await composedApplication(database.settings)
  composed.start()
})

const request = (path: string, init?: RequestInit) => {
  if (composed === undefined) throw new Error('The application exists only inside a test')
  return composed.app.request(path, init)
}

describe('createApplication', () => {
  test('every module answers on its routes', async () => {
    const health = await request('/api/health')
    expect(health.status).toBe(200)
    expect(await jsonOf(health)).toEqual({ status: 'ok' })
    const ready = await request('/api/ready')
    expect(ready.status).toBe(200)
    expect(await jsonOf(ready)).toEqual({ status: 'ready' })
    const countries = await request('/api/countries')
    expect(countries.status).toBe(200)
    expect(await jsonOf(countries)).toEqual(
      expect.arrayContaining([expect.objectContaining({ countryCode: 'DE' })]),
    )
    expect((await request('/api/antiforgery/token')).status).toBe(200)
    expect((await request('/api/articles/mugs')).status).toBe(200)
    expect((await request('/api/prompts')).status).toBe(200)
    expect((await request('/api/cart')).status).toBe(200)
    expect((await request('/api/orders')).status).toBe(200)
    expect((await request('/api/magic-coins/balance')).status).toBe(404)
    expect((await request('/api/order-lookup/nobody')).status).toBe(404)
    expect((await request('/api/images/public/200/nobody.png')).status).toBe(404)
    expect((await request('/api/images/guest/200/1')).status).toBe(404)
    for (const path of [
      '/api/magic-coins/request-status',
      '/api/admin/magic-coins/requests',
      '/api/admin/prices',
      '/api/admin/suppliers',
      '/api/admin/promotions',
      '/api/auth/me',
      '/api/supplier/me',
      '/api/admin/production/destinations',
      '/api/admin/orders/1/production-pdfs',
      '/api/admin/operations/findings',
    ]) {
      expect((await request(path)).status).toBe(401)
    }
    // The checkout is mounted and guest-capable: a mutation without a CSRF pair is refused.
    expect((await request('/api/checkout', { method: 'POST' })).status).toBe(400)
    const retry = await request('/api/checkout/orders/1/payment', {
      method: 'POST',
      headers: await guestHeaders(),
    })
    expect(retry.status).toBe(404)
    // Without a dist directory nothing but the API answers.
    expect((await request('/')).status).toBe(404)
  })

  test('stop ends the workers and the pool, and a second application starts on the same database', async () => {
    // A mail stuck for two hours: the operations worker's first scan, at start, records it.
    await database.db
      .insertInto('email_jobs')
      .values({
        payload: JSON.stringify({ kind: 'ORDER_CONFIRMATION' }),
        created_at: new Date(Date.now() - 2 * 60 * 60 * 1000),
      })
      .execute()
    const findings = () => database.db.selectFrom('operations_findings').select('kind').execute()
    const root = await mkdtemp(join(tmpdir(), 'voenix-second-'))
    const second = await createApplication(composedSettings(database.settings, root), {
      fetch: () => Promise.reject(new Error('The composed tests reach no network')),
    })
    second.start()
    expect((await second.app.request('/api/countries')).status).toBe(200)
    for (let tries = 0; tries < 100 && (await findings()).length === 0; tries++) {
      await Bun.sleep(10)
    }
    await second.stop()
    expect(await findings()).toEqual([{ kind: 'EMAIL_STALLED' }])
    // The pool is gone: `/api/health` stays live while `/api/ready` answers 503 and normal routes fail.
    expect((await second.app.request('/api/health')).status).toBe(200)
    const unavailable = await second.app.request('/api/ready')
    expect(unavailable.status).toBe(503)
    expect(await jsonOf(unavailable)).toEqual({ status: 'unavailable' })
    expect((await second.app.request('/api/countries')).status).toBe(500)
  })

  test('a dist directory without an index page refuses to start', async () => {
    const root = await mkdtemp(join(tmpdir(), 'voenix-nodist-'))
    const failure = await createApplication(
      composedSettings(database.settings, root, { FRONTEND_DIST_PATH: join(root, 'dist') }),
    ).then(
      () => 'resolved',
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    expect(failure).toContain('there is no index.html in it')
  })
})

/** A real access token of a new admin, created through the token route. */
async function adminToken(email: string): Promise<string> {
  const adminId = await seedUser(database.db, email)
  await database.db.insertInto('user_roles').values({ user_id: adminId, role: 'ADMIN' }).execute()
  const response = await request('/api/admin/access-tokens', {
    method: 'POST',
    headers: {
      ...(await signedInHeaders({ userId: adminId })),
      'content-type': 'application/json',
    },
    body: JSON.stringify({ name: 'Composed test' }),
  })
  expect(response.status).toBe(201)
  return ((await response.json()) as { token: string }).token
}

describe('an access token', () => {
  test('opens the catalog and master data routes and none of the locked ones', async () => {
    const headers = { Authorization: `Bearer ${await adminToken('composed-token@voenix.example')}` }
    for (const path of ['/api/admin/countries', '/api/admin/operations/findings']) {
      expect((await request(path, { headers })).status).toBe(200)
    }
    for (const path of [
      '/api/admin/magic-coins/requests',
      '/api/admin/orders',
      '/api/admin/orders/1/timeline',
      '/api/admin/production/jobs',
      '/api/admin/production/destinations',
      '/api/admin/supplier-logins?supplierId=1',
      '/api/admin/access-tokens',
    ]) {
      expect((await request(path, { headers })).status).toBe(401)
    }
  })
})

describe('the MCP endpoint', () => {
  test('lists every open endpoint with a convertible schema and none of the locked ones', async () => {
    const token = await adminToken('composed-mcp@voenix.example')
    const client = new Client({ name: 'composed-test', version: '1.0.0' })
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost/api/mcp'), {
        fetch: async (url, init) => request(url.toString(), init),
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    )
    try {
      const endpoints = await client.callTool({
        name: 'admin_endpoints',
        arguments: { path: '/api/admin/' },
      })
      expect(endpoints.isError).toBe(false)
      const text = JSON.stringify(endpoints.content)
      expect(text).toContain('GET /api/admin/operations/findings')
      expect(text).toContain('POST /api/admin/countries json')
      for (const locked of [
        '/api/admin/magic-coins',
        '/api/admin/orders',
        '/api/admin/production',
        '/api/admin/supplier-logins',
        '/api/admin/access-tokens',
        '/api/admin/images/background-removal',
      ]) {
        expect(text).not.toContain(locked)
      }
      const read = await client.callTool({
        name: 'admin_read',
        arguments: { path: '/api/admin/countries' },
      })
      expect(read.isError).toBe(false)
      expect(JSON.stringify(read.content)).toContain('HTTP 200')
    } finally {
      await client.close()
    }
  })
})

describe('the built frontend', () => {
  let frontend: Awaited<ReturnType<typeof createApplication>> | undefined
  afterAll(async () => {
    await frontend?.stop()
  })
  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), 'voenix-dist-'))
    const dist = join(root, 'dist')
    await mkdir(join(dist, 'assets'), { recursive: true })
    await writeFile(join(dist, 'index.html'), '<!doctype html>frontend')
    await writeFile(join(dist, 'sw.js'), 'self.skipWaiting()')
    await writeFile(join(dist, 'assets', 'app-abc123.js'), "console.log('frontend')")
    await writeFile(join(dist, 'assets', 'app-abc123.css'), 'body{}')
    frontend = await createApplication(
      composedSettings(database.settings, root, { FRONTEND_DIST_PATH: dist }),
    )
  })
  const page = (path: string, init?: RequestInit) => {
    if (frontend === undefined) throw new Error('The application exists only inside a test')
    return frontend.app.request(path, init)
  }

  test('the index page is served at the root and never cached', async () => {
    const response = await page('/')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<!doctype html>frontend')
    expect(response.headers.get('Cache-Control')).toBe('no-cache, no-store')
    expect(response.headers.get('Content-Type')).toContain('text/html')
  })

  test('a frontend router URL falls back to the index page', async () => {
    const response = await page('/admin/orders')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('<!doctype html>frontend')
    expect(response.headers.get('Cache-Control')).toBe('no-cache, no-store')
    expect((await page('/admin/orders', { method: 'HEAD' })).status).toBe(200)
  })

  test('content-hashed assets are cached for a year, the service worker never', async () => {
    for (const path of ['/assets/app-abc123.js', '/assets/app-abc123.css']) {
      const response = await page(path)
      expect(response.status).toBe(200)
      expect(response.headers.get('Cache-Control')).toBe('max-age=31536000, public, immutable')
    }
    const worker = await page('/sw.js')
    expect(await worker.text()).toBe('self.skipWaiting()')
    expect(worker.headers.get('Cache-Control')).toBe('no-cache, no-store')
  })

  test('a missing asset is a 404, not the index page', async () => {
    const stale = await page('/assets/app-previous-build.js')
    expect(stale.status).toBe(404)
    expect(stale.headers.get('Content-Type')).not.toContain('text/html')
  })

  test('the API is not swallowed by the fallback', async () => {
    const countries = await page('/api/countries')
    expect(countries.status).toBe(200)
    expect(countries.headers.get('Content-Type')).toContain('application/json')
    expect((await page('/api/nowhere')).status).toBe(404)
  })

  test('legacy WordPress URLs redirect with 301 ahead of the SPA fallback', async () => {
    const imprint = await page('/impressum/')
    expect(imprint.status).toBe(301)
    expect(imprint.headers.get('Location')).toBe('/imprint')
    const agb = await page('/pdf/AGBs.pdf')
    expect(agb.status).toBe(301)
    expect(agb.headers.get('Location')).toBe('/terms')
    // `/faq` itself still serves the SPA instead of looping.
    const faq = await page('/faq')
    expect(faq.status).toBe(200)
    expect(await faq.text()).toBe('<!doctype html>frontend')
  })
})

describe('a deployment', () => {
  const SPOD_SECRET = 'spod-webhook-secret-with-32-chars-at-least'
  const ORDER_TOKEN = 'an-order-link-token'
  let deployed: Awaited<ReturnType<typeof createApplication>> | undefined
  afterAll(async () => {
    await deployed?.stop()
  })
  beforeAll(async () => {
    const root = await mkdtemp(join(tmpdir(), 'voenix-deployed-'))
    const dist = join(root, 'dist')
    await mkdir(dist, { recursive: true })
    await writeFile(join(dist, 'index.html'), '<!doctype html>frontend')
    deployed = await createApplication(
      composedSettings(database.settings, root, {
        FRONTEND_BASE_URL: 'https://shop.example.com',
        FRONTEND_DIST_PATH: dist,
        PRODUCTION_SPOD_WEBHOOK_SECRET: SPOD_SECRET,
        OPERATIONS_ALERT_EMAIL: 'ops@example.com',
      }),
      { fetch: () => Promise.reject(new Error('The composed tests reach no network')) },
    )
  })
  const request = (path: string, init?: RequestInit) => {
    if (deployed === undefined) throw new Error('The application exists only inside a test')
    return deployed.app.request(path, init)
  }

  test('the request log names the route, never a webhook secret or an order link token', async () => {
    const info = spyOn(httpLog, 'info')
    try {
      const post = { method: 'POST' }
      expect((await request('/api/health')).status).toBe(200)
      expect((await request(`/api/payments/webhook/${WEBHOOK_SECRET}`, post)).status).toBe(400)
      expect((await request('/api/payments/webhook/wrong-secret', post)).status).toBe(403)
      expect((await request(`/api/production/webhooks/spod/${SPOD_SECRET}`, post)).status).toBe(202)
      expect((await request(`/api/order-lookup/${ORDER_TOKEN}`)).status).toBe(404)
      expect((await request(`/api/no-such-route/${ORDER_TOKEN}`)).status).toBe(404)
      const lines = info.mock.calls.map(([line]) => String(line).replace(/ \d+ms$/, ''))
      expect(lines).toEqual([
        'POST /api/payments/webhook/:secret 400',
        'POST /api/payments/webhook/:secret 403',
        'POST /api/production/webhooks/spod/:secret 202',
        'GET /api/order-lookup/:token 404',
        'GET /* 404',
      ])
    } finally {
      info.mockRestore()
    }
  })

  test('the auth cookies are Secure behind a TLS-ending proxy, whatever the Host says', async () => {
    for (const url of [
      'http://shop.example.com/api/antiforgery/token',
      'http://localhost/api/antiforgery/token',
    ]) {
      expect(setCookies(await request(url), CSRF_COOKIE)[0]).toContain('Secure')
    }
  })

  test('sets HTTP security headers with HSTS and strict referrer policy on token routes', async () => {
    const home = await request('/')
    expect(home.headers.get('Strict-Transport-Security')).toBe(
      'max-age=31536000; includeSubDomains',
    )
    expect(home.headers.get('X-Content-Type-Options')).toBe('nosniff')
    expect(home.headers.get('X-Frame-Options')).toBe('DENY')
    expect(home.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin')

    const orderLink = await request(`/order/${ORDER_TOKEN}`)
    expect(orderLink.headers.get('Referrer-Policy')).toBe('no-referrer')
  })

  test('rate limits anonymous auth endpoints in the composed application', async () => {
    const postForgot = () =>
      request('/api/auth/forgot-password', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'nobody@example.com' }),
      })
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect((await postForgot()).status).toBe(204)
    }
    const limited = await postForgot()
    expect(limited.status).toBe(429)
    expect(await jsonOf(limited)).toEqual({ message: 'Too many requests', errors: {} })
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1)
  })
})
