import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'
import { z } from 'zod'
import { validateRequest } from '../src/middleware/validateRequest.ts'

let server
let baseUrl
let downstreamCalls
let receivedErrors
let validatedOnError

before(async () => {
  const app = express()
  app.use(express.json())
  app.post('/items/:id', validateRequest({
    params: z.object({ id: z.coerce.number().int().positive() }),
    query: z.object({ page: z.coerce.number().int().positive().default(1) }),
    body: z.object({ name: z.string().trim().min(1).transform((name) => name.toLowerCase()) }).strict(),
  }), (_req, res) => {
    downstreamCalls += 1
    res.json(res.locals.validated)
  })
  app.use((error, _req, res, _next) => {
    receivedErrors.push(error)
    validatedOnError.push(res.locals.validated)
    res.status(400).json({ error: 'Invalid request' })
  })
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve())
}))

beforeEach(() => {
  downstreamCalls = 0
  receivedErrors = []
  validatedOnError = []
})

const request = (path, body) => fetch(`${baseUrl}${path}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

test('validateRequest exposes parsed params, query and transformed body to the downstream handler', async () => {
  const response = await request('/items/12?page=2', { name: '  WIDGET  ' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    params: { id: 12 },
    query: { page: 2 },
    body: { name: 'widget' },
  })
  assert.equal(downstreamCalls, 1)
  assert.deepEqual(receivedErrors, [])
})

test('validateRequest exposes schema defaults rather than the raw query', async () => {
  const response = await request('/items/12', { name: 'Widget' })
  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    params: { id: 12 },
    query: { page: 1 },
    body: { name: 'widget' },
  })
  assert.equal(downstreamCalls, 1)
  assert.deepEqual(receivedErrors, [])
})

for (const { part, path, body, field } of [
  { part: 'params', path: '/items/invalid?page=2', body: { name: 'Widget' }, field: 'id' },
  { part: 'query', path: '/items/12?page=invalid', body: { name: 'Widget' }, field: 'page' },
  { part: 'body', path: '/items/12?page=2', body: { name: 123 }, field: 'name' },
]) {
  test(`validateRequest forwards invalid ${part} to the error handler without running downstream`, async () => {
    const response = await request(path, body)
    assert.equal(response.status, 400)
    assert.deepEqual(await response.json(), { error: 'Invalid request' })
    assert.equal(downstreamCalls, 0)
    assert.equal(receivedErrors.length, 1)
    assert.ok(receivedErrors[0] instanceof z.ZodError)
    assert.deepEqual(receivedErrors[0].issues[0].path, [field])
    assert.deepEqual(validatedOnError, [undefined])
  })
}
