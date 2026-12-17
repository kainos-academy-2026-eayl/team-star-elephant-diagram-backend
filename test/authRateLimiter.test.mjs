import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, test } from 'node:test'
import { createApp } from '../src/app.ts'
import { AUTH_RATE_LIMIT_OPTIONS, rateLimitMax } from '../src/middleware/authRateLimiter.ts'
import { REQUEST_RATE_LIMIT_OPTIONS } from '../src/middleware/requestRateLimiter.ts'
import { memoryRefreshSessions } from './helpers/refreshSessions.mjs'
import './helpers/authEnvironment.mjs'

process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long-for-security'

const emptyUserRepository = {
  async findByEmail() {
    return null
  },
  async create() {
    throw new Error('not used')
  },
}
const emptyAdminRepository = {
  async findByEmail() {
    return null
  },
  async findById() {
    return null
  },
}

let server
let baseUrl

before(async () => {
  server = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve) => server.close(resolve)))

// Invalid bodies are rejected by validation, so these requests never reach argon2 and stay fast.
const post = (path) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })

test('auth rate limiter uses 10 requests per 15 minutes with standard headers only', () => {
  assert.equal(AUTH_RATE_LIMIT_OPTIONS.limit, 10)
  assert.equal(AUTH_RATE_LIMIT_OPTIONS.windowMs, 15 * 60 * 1000)
  assert.equal(AUTH_RATE_LIMIT_OPTIONS.standardHeaders, true)
  assert.equal(AUTH_RATE_LIMIT_OPTIONS.legacyHeaders, false)
})

test('request rate limiter defaults to 100 requests per 15 minutes with standard headers only', () => {
  assert.equal(REQUEST_RATE_LIMIT_OPTIONS.limit, 100)
  assert.equal(REQUEST_RATE_LIMIT_OPTIONS.windowMs, 15 * 60 * 1000)
  assert.equal(REQUEST_RATE_LIMIT_OPTIONS.standardHeaders, true)
  assert.equal(REQUEST_RATE_LIMIT_OPTIONS.legacyHeaders, false)
})

test('RATE_LIMIT_MAX replaces rate limits outside production only', (t) => {
  const saved = { max: process.env.RATE_LIMIT_MAX, env: process.env.NODE_ENV }
  t.after(() => {
    for (const [key, value] of [['RATE_LIMIT_MAX', saved.max], ['NODE_ENV', saved.env]]) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  delete process.env.RATE_LIMIT_MAX
  assert.equal(rateLimitMax(10), 10)

  process.env.NODE_ENV = 'development'
  process.env.RATE_LIMIT_MAX = '1000'
  assert.equal(rateLimitMax(10), 1000)

  for (const invalid of ['0', '-5', '2.5', 'lots']) {
    process.env.RATE_LIMIT_MAX = invalid
    assert.equal(rateLimitMax(10), 10, `ignores RATE_LIMIT_MAX=${invalid}`)
  }

  process.env.RATE_LIMIT_MAX = '1000'
  process.env.NODE_ENV = 'production'
  assert.equal(rateLimitMax(10), 10)
})

test('RATE_LIMIT_MAX raises the auth limit of a new app', async (t) => {
  const saved = process.env.RATE_LIMIT_MAX
  process.env.RATE_LIMIT_MAX = '25'
  t.after(() => {
    if (saved === undefined) delete process.env.RATE_LIMIT_MAX
    else process.env.RATE_LIMIT_MAX = saved
  })
  const raisedServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
  }).listen(0, '127.0.0.1')
  await once(raisedServer, 'listening')
  try {
    const response = await fetch(`http://127.0.0.1:${raisedServer.address().port}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(response.headers.get('ratelimit-limit'), '25')
  } finally {
    await new Promise((resolve) => raisedServer.close(resolve))
  }
})

test('admin login uses the configured auth rate-limit options', async () => {
  const overrideServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    authRateLimitOptions: { limit: 1 },
  }).listen(0, '127.0.0.1')
  await once(overrideServer, 'listening')
  const overrideUrl = `http://127.0.0.1:${overrideServer.address().port}`

	try {
		const first = await fetch(`${overrideUrl}/admin/login`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({}),
		})
		assert.equal(first.status, 403)
		assert.equal(first.headers.get('ratelimit-limit'), '1')

    const second = await fetch(`${overrideUrl}/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    assert.equal(second.status, 429)
  } finally {
    await new Promise((resolve) => overrideServer.close(resolve))
  }
})

test('request rate limiter allows requests below its configured limit and blocks excess requests', async (t) => {
  const saved = {
    max: process.env.REQUEST_RATE_LIMIT_MAX,
    windowMs: process.env.REQUEST_RATE_LIMIT_WINDOW_MS,
  }
  delete process.env.REQUEST_RATE_LIMIT_MAX
  delete process.env.REQUEST_RATE_LIMIT_WINDOW_MS
  t.after(() => {
    if (saved.max === undefined) delete process.env.REQUEST_RATE_LIMIT_MAX
    else process.env.REQUEST_RATE_LIMIT_MAX = saved.max
    if (saved.windowMs === undefined) delete process.env.REQUEST_RATE_LIMIT_WINDOW_MS
    else process.env.REQUEST_RATE_LIMIT_WINDOW_MS = saved.windowMs
  })

  const limitedServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    requestRateLimitOptions: { limit: 2, windowMs: 60_000 },
    startReservationExpirationJob: false,
  }).listen(0, '127.0.0.1')
  await once(limitedServer, 'listening')
  const limitedUrl = `http://127.0.0.1:${limitedServer.address().port}`

  try {
    for (let requestNumber = 1; requestNumber <= 2; requestNumber++) {
      const response = await fetch(`${limitedUrl}/`, { method: 'GET' })
      assert.equal(response.status, 404, `request ${requestNumber} should reach the router`)
      assert.equal(response.headers.get('ratelimit-limit'), '2')
      assert.equal(response.headers.get('x-ratelimit-limit'), null)
    }

    const blocked = await fetch(`${limitedUrl}/`, { method: 'GET' })
    assert.equal(blocked.status, 429)
    assert.deepEqual(await blocked.json(), { error: 'Too many requests, please try again later' })
    assert.equal((await fetch(`${limitedUrl}/health`)).status, 200)
  } finally {
    await new Promise((resolve) => limitedServer.close(resolve))
  }
})

test('request rate limiter reads its configurable limit from the environment', async (t) => {
  const saved = {
    max: process.env.REQUEST_RATE_LIMIT_MAX,
    windowMs: process.env.REQUEST_RATE_LIMIT_WINDOW_MS,
    devMax: process.env.RATE_LIMIT_MAX,
    env: process.env.NODE_ENV,
  }
  delete process.env.RATE_LIMIT_MAX
  process.env.NODE_ENV = 'production'
  process.env.REQUEST_RATE_LIMIT_MAX = '1'
  process.env.REQUEST_RATE_LIMIT_WINDOW_MS = '60000'
  t.after(() => {
    if (saved.max === undefined) delete process.env.REQUEST_RATE_LIMIT_MAX
    else process.env.REQUEST_RATE_LIMIT_MAX = saved.max
    if (saved.windowMs === undefined) delete process.env.REQUEST_RATE_LIMIT_WINDOW_MS
    else process.env.REQUEST_RATE_LIMIT_WINDOW_MS = saved.windowMs
    if (saved.devMax === undefined) delete process.env.RATE_LIMIT_MAX
    else process.env.RATE_LIMIT_MAX = saved.devMax
    if (saved.env === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = saved.env
  })

  assert.throws(() => {
    process.env.REQUEST_RATE_LIMIT_MAX = 'invalid'
    createApp({
      userRepository: emptyUserRepository,
      adminRepository: emptyAdminRepository,
      refreshSessionRepository: memoryRefreshSessions(),
      passwordResetDelivery: async () => {},
      startReservationExpirationJob: false,
    })
  }, /REQUEST_RATE_LIMIT_MAX must be a positive integer/)

  process.env.REQUEST_RATE_LIMIT_MAX = '1'
  const limitedServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    passwordResetDelivery: async () => {},
    startReservationExpirationJob: false,
  }).listen(0, '127.0.0.1')
  await once(limitedServer, 'listening')
  const limitedUrl = `http://127.0.0.1:${limitedServer.address().port}`

  try {
    const allowed = await fetch(`${limitedUrl}/`, { method: 'GET' })
    assert.equal(allowed.status, 404)
    assert.equal(allowed.headers.get('ratelimit-limit'), '1')

    const blocked = await fetch(`${limitedUrl}/`, { method: 'GET' })
    assert.equal(blocked.status, 429)
  } finally {
    await new Promise((resolve) => limitedServer.close(resolve))
  }
})

for (const [path, expectedStatus] of [
  ['/login', 400],
  ['/admin/login', 403],
  ['/admin/sso/start', 400],
  ['/admin/sso/exchange', 400],
  ['/register', 400],
]) {
  test(`POST ${path} is blocked with 429 after ${AUTH_RATE_LIMIT_OPTIONS.limit} requests`, async () => {
    for (let i = 0; i < AUTH_RATE_LIMIT_OPTIONS.limit; i++) {
      const response = await post(path)
      assert.equal(response.status, expectedStatus, `request ${i + 1} should reach the controller`)
      assert.equal(response.headers.get('ratelimit-limit'), String(AUTH_RATE_LIMIT_OPTIONS.limit), 'standard RateLimit headers should be present')
      assert.equal(response.headers.get('x-ratelimit-limit'), null, 'legacy headers should be disabled')
    }

    const blocked = await post(path)
    assert.equal(blocked.status, 429)
    assert.deepEqual(await blocked.json(), { error: 'Too many requests, please try again later' })
  })
}

test('trusted proxy forwarding gives each client an independent auth rate limit', async () => {
  const proxyServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    authRateLimitOptions: { limit: 1 },
    trustedProxyAddresses: ['127.0.0.1'],
  }).listen(0, '127.0.0.1')
  await once(proxyServer, 'listening')
  const proxyBaseUrl = `http://127.0.0.1:${proxyServer.address().port}`

  const postWithForwardedAddress = (address) =>
    fetch(`${proxyBaseUrl}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': address },
      body: JSON.stringify({}),
    })

  try {
    assert.equal((await postWithForwardedAddress('203.0.113.10')).status, 400)
    assert.equal((await postWithForwardedAddress('203.0.113.11')).status, 400)
    assert.equal((await postWithForwardedAddress('203.0.113.10')).status, 429)
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve))
  }
})

test('untrusted forwarding headers do not change the auth rate-limit key', async () => {
  const proxyServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    authRateLimitOptions: { limit: 1 },
    trustedProxyAddresses: ['192.0.2.1'],
  }).listen(0, '127.0.0.1')
  await once(proxyServer, 'listening')
  const proxyBaseUrl = `http://127.0.0.1:${proxyServer.address().port}`

  const postWithForwardedAddress = (address) =>
    fetch(`${proxyBaseUrl}/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': address },
      body: JSON.stringify({}),
    })

  try {
    assert.equal((await postWithForwardedAddress('203.0.113.10')).status, 400)
    assert.equal((await postWithForwardedAddress('203.0.113.11')).status, 429)
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve))
  }
})

test('POST /auth/refresh is rate-limited with 429 once the limit is exceeded', async () => {
  const refreshServer = createApp({
    userRepository: emptyUserRepository,
    adminRepository: emptyAdminRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    authRateLimitOptions: { limit: 1 },
    startReservationExpirationJob: false,
  }).listen(0, '127.0.0.1')
  await once(refreshServer, 'listening')
  const refreshBaseUrl = `http://127.0.0.1:${refreshServer.address().port}`

  try {
    const first = await fetch(`${refreshBaseUrl}/auth/refresh`, { method: 'POST' })
    assert.equal(first.status, 401)
    assert.equal(first.headers.get('ratelimit-limit'), '1')

    const second = await fetch(`${refreshBaseUrl}/auth/refresh`, { method: 'POST' })
    assert.equal(second.status, 429)
    assert.deepEqual(await second.json(), { error: 'Too many requests, please try again later' })
  } finally {
    await new Promise((resolve) => refreshServer.close(resolve))
  }
})
