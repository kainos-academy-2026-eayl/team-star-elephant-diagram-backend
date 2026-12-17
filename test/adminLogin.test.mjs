import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import './helpers/authEnvironment.mjs'
import { createApp } from '../src/app.ts'
import {
  AdminSsoError,
  AdminSsoService,
  defaultEntraIdTokenVerifier,
} from '../src/services/adminSsoService.ts'
import { memoryRefreshSessions } from './helpers/refreshSessions.mjs'

process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long-for-security'

const TENANT_ID = 'f2ec3ef9-cca6-46ec-be61-845d74fcae94'
const REDIRECT_URI = 'https://shop.example/admin/sso/callback'

const admins = new Map()
const ssoMappings = new Map()
let failLookup = false
let nextTokenClaims = null

const inMemoryAdminRepository = {
  async findByEmail(email) {
    if (failLookup) throw new Error('db down')
    return admins.get(email) ?? null
  },
  async findById(adminId) {
    return [...admins.values()].find((admin) => admin.adminId === adminId) ?? null
  },
  async findBySsoIdentity(tenantId, objectId) {
    if (failLookup) throw new Error('db down')
    const email = ssoMappings.get(`${tenantId}:${objectId}`)
    return email ? (admins.get(email) ?? null) : null
  },
}

const oidByEmail = {
  'admin@example.com': '10000000-0000-4000-8000-000000000001',
  'superadmin@example.com': '10000000-0000-4000-8000-000000000002',
  'inventorymanager@example.com': '10000000-0000-4000-8000-000000000003',
  'financemanager@example.com': '10000000-0000-4000-8000-000000000004',
  'customerservice@example.com': '10000000-0000-4000-8000-000000000005',
  'norole@example.com': '10000000-0000-4000-8000-000000000011',
}

let server
let baseUrl

before(async () => {
  const roles = ['Admin', 'SuperAdmin', 'InventoryManager', 'FinanceManager', 'CustomerService']
  roles.forEach((role, index) => {
    const email = index === 0 ? 'admin@example.com' : `${role.toLowerCase()}@example.com`
    admins.set(email, { adminId: index + 1, forename: 'Test', surname: role, email, role, passwordHash: 'disabled' })
    ssoMappings.set(`${TENANT_ID}:${oidByEmail[email]}`, email)
  })
  admins.set('norole@example.com', { adminId: 11, forename: 'N', surname: 'R', email: 'norole@example.com', role: 'Intern', passwordHash: 'disabled' })
  ssoMappings.set(`${TENANT_ID}:${oidByEmail['norole@example.com']}`, 'norole@example.com')

  server = createApp({
    adminRepository: inMemoryAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    authRateLimitOptions: { limit: 1000 },
    adminSsoConfig: {
      tenantId: TENANT_ID,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      allowedRedirectOrigins: ['https://shop.example'],
    },
    entraCodeExchanger: async ({ code }) => ({ idToken: code }),
    entraIdTokenVerifier: async ({ idToken, expectedNonce }) => {
      if (nextTokenClaims) {
        const claims = nextTokenClaims
        nextTokenClaims = null
        return { nonce: expectedNonce, ...claims }
      }
      return {
        tid: TENANT_ID,
        oid: oidByEmail[idToken],
        nonce: expectedNonce,
        amr: ['pwd', 'mfa'],
      }
    },
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve) => server.close(resolve)))

const post = (path, body) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

async function ssoLogin(email, { returnTo, claims } = {}) {
  const startRes = await post('/admin/sso/start', {
    redirectUri: REDIRECT_URI,
    ...(returnTo ? { returnTo } : {}),
  })
  assert.equal(startRes.status, 200)
  const started = await startRes.json()
  const state = new URL(started.authorizationUrl).searchParams.get('state')
  if (claims) nextTokenClaims = claims
  return post('/admin/sso/exchange', {
    code: email,
    state,
    stateToken: started.stateToken,
  })
}

test('POST /admin/login permanently rejects local username/password credentials without looking up admins', async (t) => {
  const lookup = t.mock.method(inMemoryAdminRepository, 'findByEmail')
  const response = await post('/admin/login', { email: 'admin@example.com', password: 'correct-horse' })
  assert.equal(response.status, 403)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('set-cookie'), null)
  const body = await response.json()
  assert.equal(body.code, 'local_admin_login_disabled')
  assert.equal(lookup.mock.callCount(), 0)
})

test('POST /admin/sso/start generates PKCE authorize URL requesting amr and rejects disallowed redirects', async () => {
  const ok = await post('/admin/sso/start', { redirectUri: REDIRECT_URI, returnTo: '/admin/users' })
  assert.equal(ok.status, 200)
  const body = await ok.json()
  const authUrl = new URL(body.authorizationUrl)
  assert.equal(authUrl.origin, 'https://login.microsoftonline.com')
  assert.equal(authUrl.pathname, `/${TENANT_ID}/oauth2/v2.0/authorize`)
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256')
  assert.deepEqual(JSON.parse(authUrl.searchParams.get('claims')), {
    id_token: { amr: { essential: true } },
  })

  const evil = await post('/admin/sso/start', { redirectUri: 'https://evil.example/admin/sso/callback' })
  assert.equal(evil.status, 400)
})

test('POST /admin/sso/exchange succeeds with MFA and links individual staff identity and dashboard per role', async () => {
  const expected = {
    'admin@example.com': ['Admin', 'admin'],
    'superadmin@example.com': ['SuperAdmin', 'super-admin'],
    'inventorymanager@example.com': ['InventoryManager', 'inventory'],
    'financemanager@example.com': ['FinanceManager', 'finance'],
    'customerservice@example.com': ['CustomerService', 'customer-service'],
  }
  for (const [email, [role, dashboard]] of Object.entries(expected)) {
    const response = await ssoLogin(email, { returnTo: '/admin/users' })
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.status, 'Success')
    assert.equal(typeof body.token, 'string')
    assert.equal(body.admin.role, role)
    assert.equal(body.admin.dashboard, dashboard)
    assert.equal(body.admin.passwordHash, undefined)
    assert.equal(body.returnTo, '/admin/users')
  }
})

test('POST /admin/sso/exchange denies login with 403 when MFA is not completed in amr claim', async () => {
  for (const amr of [['pwd'], [], undefined]) {
    const response = await ssoLogin('admin@example.com', {
      claims: { tid: TENANT_ID, oid: oidByEmail['admin@example.com'], ...(amr !== undefined ? { amr } : {}) },
    })
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('set-cookie'), null)
    const body = await response.json()
    assert.equal(body.reason, 'mfa_required')
  }
})

test('POST /admin/sso/exchange denies unmapped Entra identities and unrecognised roles with 403', async () => {
  const unmapped = await ssoLogin('unknown', {
    claims: { tid: TENANT_ID, oid: '99999999-9999-4999-8999-999999999999', amr: ['pwd', 'mfa'] },
  })
  assert.equal(unmapped.status, 403)
  assert.equal((await unmapped.json()).reason, 'unmapped')

  const badRole = await ssoLogin('norole@example.com')
  assert.equal(badRole.status, 403)
})

test('POST /admin/sso/exchange rejects mismatched state and tenant mismatch', async () => {
  const startRes = await post('/admin/sso/start', { redirectUri: REDIRECT_URI })
  const started = await startRes.json()
  const wrongState = await post('/admin/sso/exchange', {
    code: 'admin@example.com',
    state: 'forged-state',
    stateToken: started.stateToken,
  })
  assert.equal(wrongState.status, 401)
  assert.equal((await wrongState.json()).reason, 'invalid_state')

  const wrongTenant = await ssoLogin('admin@example.com', {
    claims: {
      tid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      oid: oidByEmail['admin@example.com'],
      amr: ['pwd', 'mfa'],
    },
  })
  assert.equal(wrongTenant.status, 403)
})

const tokenFor = async (email) => (await (await ssoLogin(email)).json()).token
const get = (path, token) =>
  fetch(`${baseUrl}${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {} })

test('GET /admin/me requires a valid token and returns the admin', async () => {
  assert.equal((await get('/admin/me')).status, 401)
  assert.equal((await get('/admin/me', 'garbage.token')).status, 401)
  const tampered = `${(await tokenFor('admin@example.com')).split('.')[0]}.AAAA`
  assert.equal((await get('/admin/me', tampered)).status, 401)

  const response = await get('/admin/me', await tokenFor('financemanager@example.com'))
  assert.equal(response.status, 200)
  assert.equal((await response.json()).admin.dashboard, 'finance')
})

test('GET /admin/dashboards/:key only allows the matching role, or SuperAdmin', async () => {
  const inventory = await tokenFor('inventorymanager@example.com')
  assert.equal((await get('/admin/dashboards/inventory', inventory)).status, 200)
  assert.equal((await get('/admin/dashboards/finance', inventory)).status, 403)
  assert.equal((await get('/admin/dashboards/inventory')).status, 401)

  const superAdmin = await tokenFor('superadmin@example.com')
  assert.equal((await get('/admin/dashboards/finance', superAdmin)).status, 200)
})

test('GET /admin/dashboards/:key uses the current admin account and role', async () => {
  const inventoryAdmin = admins.get('inventorymanager@example.com')
  const inventoryToken = await tokenFor('inventorymanager@example.com')
  inventoryAdmin.role = 'Admin'
  try {
    assert.equal((await get('/admin/dashboards/inventory', inventoryToken)).status, 403)

    admins.delete(inventoryAdmin.email)
    assert.equal((await get('/admin/dashboards/inventory', inventoryToken)).status, 401)
  } finally {
    inventoryAdmin.role = 'InventoryManager'
    admins.set(inventoryAdmin.email, inventoryAdmin)
  }
})

test('dashboard validation allows defined keys and rejects unknown keys even for SuperAdmin', async () => {
  const superAdmin = await tokenFor('superadmin@example.com')
  for (const key of ['super-admin', 'admin', 'inventory', 'finance', 'customer-service']) {
    const response = await get(`/admin/dashboards/${key}`, superAdmin)
    assert.equal(response.status, 200, key)
    assert.deepEqual(await response.json(), { dashboard: key, role: 'SuperAdmin' })
  }
  for (const key of ['not-a-dashboard', '1; DROP TABLE Product;--']) {
    const path = `/admin/dashboards/${encodeURIComponent(key)}`
    const response = await get(path, superAdmin)
    assert.equal(response.status, 400, key)
    const body = await response.json()
    assert.equal(body.error, 'Invalid dashboard')
    assert.deepEqual(Object.keys(body.details), ['key'])
    assert.ok(body.details.key.length > 0)
    assert.equal((await get(path)).status, 401)
  }
  const inventory = await tokenFor('inventorymanager@example.com')
  assert.equal((await get('/admin/dashboards/not-a-dashboard', inventory)).status, 403)
})

test('POST /admin/sso/exchange returns 500 on repository failure', async () => {
  failLookup = true
  try {
    const response = await ssoLogin('admin@example.com')
    assert.equal(response.status, 500)
  } finally {
    failLookup = false
  }
})

test('AdminSsoService fails closed when allowedRedirectOrigins is empty and accepts v2 acrs MFA proof when requiredAcr is configured', async () => {
  const emptyAllowlist = new AdminSsoService(
    { authenticateSso: async () => null },
    {
      tenantId: TENANT_ID,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      allowedRedirectOrigins: [],
    },
    'admin-sso-state-secret-at-least-32-bytes',
  )
  assert.throws(
    () => emptyAllowlist.startLogin({ redirectUri: 'https://unapproved.example/admin/sso/callback' }),
    (err) => err instanceof AdminSsoError && err.reason === 'invalid_redirect' && err.status === 400,
  )

  const acrSso = new AdminSsoService(
    {
      authenticateSso: async () => ({
        adminId: 1,
        forename: 'Test',
        surname: 'Admin',
        email: 'admin@example.com',
        role: 'Admin',
        dashboard: 'admin',
      }),
    },
    {
      tenantId: TENANT_ID,
      clientId: 'test-client-id',
      clientSecret: 'test-client-secret',
      allowedRedirectOrigins: ['https://shop.example'],
      requiredAcr: 'c1',
    },
    'admin-sso-state-secret-at-least-32-bytes',
    async () => ({ idToken: 'v2-token' }),
    async ({ expectedNonce }) => ({
      tid: TENANT_ID,
      oid: oidByEmail['admin@example.com'],
      nonce: expectedNonce,
      acrs: ['c1'],
    }),
  )
  const started = acrSso.startLogin({ redirectUri: REDIRECT_URI })
  const state = new URL(started.authorizationUrl).searchParams.get('state')
  assert.deepEqual(JSON.parse(new URL(started.authorizationUrl).searchParams.get('claims')), {
    id_token: { acrs: { essential: true, value: 'c1' } },
  })
  const completed = await acrSso.completeLogin({
    code: 'auth-code',
    state,
    stateToken: started.stateToken,
  })
  assert.equal(completed.admin.role, 'Admin')
})

test('defaultEntraIdTokenVerifier validates RS256 signatures, issuer, audience, expiry and nonce against JWKS', async () => {
  const { publicKey, privateKey } = await generateKeyPair('RS256')
  const { privateKey: wrongKey } = await generateKeyPair('RS256')
  const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key-1', use: 'sig', alg: 'RS256' }
  const jwksServer = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ keys: [jwk] }))
  }).listen(0, '127.0.0.1')
  await once(jwksServer, 'listening')
  const jwksUri = `http://127.0.0.1:${jwksServer.address().port}/keys`
  const config = {
    tenantId: TENANT_ID,
    clientId: 'test-client-id',
    clientSecret: 'test-client-secret',
    allowedRedirectOrigins: ['https://shop.example'],
  }
  const nowMs = Date.now()
  const nowSec = Math.floor(nowMs / 1000)

  const sign = (claims, key = privateKey) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'test-key-1' })
      .sign(key)

  const baseClaims = {
    iss: `https://login.microsoftonline.com/${TENANT_ID}/v2.0`,
    aud: 'test-client-id',
    sub: 'subject-1',
    tid: TENANT_ID,
    oid: oidByEmail['admin@example.com'],
    nonce: 'expected-nonce',
    acrs: ['c1'],
    amr: ['pwd', 'mfa'],
    iat: nowSec - 10,
    exp: nowSec + 300,
  }

  try {
    const valid = await defaultEntraIdTokenVerifier({
      config,
      idToken: await sign(baseClaims),
      expectedNonce: 'expected-nonce',
      nowMs,
      jwksUri,
    })
    assert.equal(valid.oid, oidByEmail['admin@example.com'])
    assert.deepEqual(valid.acrs, ['c1'])

    for (const [label, token] of [
      ['wrong signature', await sign(baseClaims, wrongKey)],
      ['wrong issuer', await sign({ ...baseClaims, iss: 'https://login.microsoftonline.com/other/v2.0' })],
      ['wrong audience', await sign({ ...baseClaims, aud: 'other-client' })],
      ['expired', await sign({ ...baseClaims, exp: nowSec - 60 })],
      ['wrong nonce', await sign({ ...baseClaims, nonce: 'wrong-nonce' })],
    ]) {
      await assert.rejects(
        () =>
          defaultEntraIdTokenVerifier({
            config,
            idToken: token,
            expectedNonce: 'expected-nonce',
            nowMs,
            jwksUri,
          }),
        (err) => err instanceof AdminSsoError && err.reason === 'sso_failed' && err.status === 401,
        label,
      )
    }
  } finally {
    await new Promise((resolve) => jwksServer.close(resolve))
  }
})
