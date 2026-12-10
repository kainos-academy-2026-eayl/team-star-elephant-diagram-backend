import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { afterEach, beforeEach, mock, test } from 'node:test'
import { createApp } from '../src/app.ts'
import {
  BreachedPasswordError,
  createBreachedPasswordChecker,
} from '../src/services/breachedPasswordService.ts'
import { memoryRefreshSessions } from './helpers/refreshSessions.mjs'
import './helpers/authEnvironment.mjs'

process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long-for-security'

const sha1Upper = (value) =>
  createHash('sha1').update(value, 'utf8').digest('hex').toUpperCase()

afterEach(() => {
  mock.restoreAll()
})

test('local blocklist rejects known breached passwords case-insensitively without calling fetch', async () => {
  let fetchCalled = false
  const checker = createBreachedPasswordChecker({
    enableRemoteLookup: true,
    fetchApi: async () => {
      fetchCalled = true
      throw new Error('fetch should not be called for local hits')
    },
  })

  assert.equal(await checker('Password123'), true)
  assert.equal(await checker('QWERTY123'), true)
  assert.equal(fetchCalled, false)
})

test('HIBP k-anonymity lookup sends only the 5-character SHA-1 prefix and detects matches', async () => {
  const password = 'UniqueLeakedPhrase-98765!'
  const hash = sha1Upper(password)
  const prefix = hash.slice(0, 5)
  const suffix = hash.slice(5)
  const requests = []

  const checker = createBreachedPasswordChecker({
    enableRemoteLookup: true,
    fetchApi: async (url, options) => {
      requests.push({ url: String(url), headers: options?.headers })
      return new Response(`00000000000000000000000000000000000:0\r\n${suffix}:42\r\n`, { status: 200 })
    },
  })

  assert.equal(await checker(password), true)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, `https://api.pwnedpasswords.com/range/${prefix}`)
  assert.equal(requests[0].url.includes(password), false)
  assert.equal(requests[0].url.includes(suffix), false)
  assert.equal(requests[0].headers['Add-Padding'], 'true')
})

test('HIBP k-anonymity lookup allows passwords with zero or absent count', async () => {
  const password = 'TrulySafePhrase-44321!'
  const suffix = sha1Upper(password).slice(5)

  const checker = createBreachedPasswordChecker({
    enableRemoteLookup: true,
    fetchApi: async () => new Response(`${suffix}:0\r\n`, { status: 200 }),
  })

  assert.equal(await checker(password), false)
})

test('HIBP lookup failures fall back safely without logging the password or its hash', async () => {
  const password = 'SecretFailureProbe-77123!'
  const hash = sha1Upper(password)
  const logged = []
  mock.method(console, 'warn', (...args) => logged.push(args.join(' ')))
  mock.method(console, 'error', (...args) => logged.push(args.join(' ')))

  const checker = createBreachedPasswordChecker({
    enableRemoteLookup: true,
    fetchApi: async () => {
      throw new Error('network down')
    },
  })

  assert.equal(await checker(password), false)
  const combinedLogs = logged.join('\n')
  assert.equal(combinedLogs.includes(password), false)
  assert.equal(combinedLogs.includes(hash), false)
  assert.equal(combinedLogs.includes(hash.slice(0, 5)), false)
})

let server
let baseUrl
let users
let delivered

beforeEach(async () => {
  users = new Map()
  delivered = []
  const resets = {
    async save(userId, tokenHash, expiresAt) {
      Object.assign(users.get(userId), { passwordResetTokenHash: tokenHash, passwordResetExpiresAt: expiresAt })
    },
    async findByHash(tokenHash) {
      return [...users.values()].find((u) => u.passwordResetTokenHash === tokenHash) ?? null
    },
    async consume(tokenHash, passwordHash, now) {
      const user = [...users.values()].find(
        (u) => u.passwordResetTokenHash === tokenHash && u.passwordResetExpiresAt > now,
      )
      if (!user) return false
      Object.assign(user, { passwordHash, passwordResetTokenHash: null, passwordResetExpiresAt: null })
      return true
    },
  }
  const userRepository = {
    async findByEmail(email) {
      return [...users.values()].find((u) => u.email === email) ?? null
    },
    async findById(id) {
      return users.get(id) ?? null
    },
    async create(data) {
      const user = { userId: users.size + 1, ...data }
      users.set(user.userId, user)
      return user
    },
  }
  server = createApp({
    userRepository,
    refreshSessionRepository: memoryRefreshSessions(),
    passwordResetRepository: resets,
    passwordResetDelivery: async (token) => {
      delivered.push(token)
    },
    authRateLimitOptions: { limit: 1000 },
    startReservationExpirationJob: false,
  }).listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

afterEach(async () => {
  if (server?.listening) await new Promise((resolve) => server.close(resolve))
})

const post = (path, body) =>
  fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })

test('POST /register rejects a known breached password without creating the user or logging it', async () => {
  const logged = []
  mock.method(console, 'error', (...args) => logged.push(args.join(' ')))
  mock.method(console, 'warn', (...args) => logged.push(args.join(' ')))
  mock.method(console, 'info', (...args) => logged.push(args.join(' ')))

  const response = await post('/register', {
    forename: 'Ada',
    surname: 'Lovelace',
    email: 'ada@example.com',
    password: 'Password123',
  })

  assert.equal(response.status, 400)
  assert.deepEqual(await response.json(), { error: new BreachedPasswordError().message })
  assert.equal(users.size, 0)
  assert.equal(logged.join('\n').includes('Password123'), false)
})

test('POST /reset-password rejects a known breached password without consuming the token or logging it', async () => {
  assert.equal(
    (
      await post('/register', {
        forename: 'Ada',
        surname: 'Lovelace',
        email: 'ada@example.com',
        password: 'SafeInitialPassword-42!',
      })
    ).status,
    201,
  )
  assert.equal((await post('/forgot-password', { email: 'ada@example.com' })).status, 200)
  const token = delivered[0]

  const logged = []
  mock.method(console, 'error', (...args) => logged.push(args.join(' ')))
  mock.method(console, 'warn', (...args) => logged.push(args.join(' ')))

  const rejected = await post('/reset-password', { token, password: 'Password123' })
  assert.equal(rejected.status, 400)
  assert.deepEqual(await rejected.json(), { error: new BreachedPasswordError().message })
  assert.equal(logged.join('\n').includes('Password123'), false)

  // Token remains valid so the user can retry with a non-breached password.
  const accepted = await post('/reset-password', { token, password: 'SafeUpdatedPassword-99!' })
  assert.equal(accepted.status, 200)
  assert.equal(
    (await post('/login', { email: 'ada@example.com', password: 'SafeUpdatedPassword-99!' })).status,
    200,
  )
})
