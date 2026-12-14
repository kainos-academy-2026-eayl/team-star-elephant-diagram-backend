import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'
import { createBasketRouter } from '../src/controllers/basketController.ts'

let server
let baseUrl
let basketCalls

before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/basket', createBasketRouter({
    async addItem(...args) {
      basketCalls.push({ action: 'add', args })
      return { items: [], subtotal: 0 }
    },
    async updateItemQuantity(...args) {
      basketCalls.push({ action: 'update', args })
      return { items: [], subtotal: 0 }
    },
    async removeItem(...args) {
      basketCalls.push({ action: 'remove', args })
      return { items: [], subtotal: 0 }
    },
  }, {
    async verifyCustomerAccessToken(token) {
      return token === 'customer-token' ? { userId: 7 } : null
    },
  }))
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve())
}))

beforeEach(() => {
  basketCalls = []
})

const request = (method, path, body, authorization = 'Bearer customer-token') =>
  fetch(`${baseUrl}/basket${path}`, {
    method,
    headers: { 'content-type': 'application/json', authorization },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

test('basket preserves numeric strings, default quantity and integer boundaries', async () => {
  assert.equal((await request('POST', '', { productId: '12', quantity: '2' })).status, 200)
  assert.equal((await request('POST', '', { productId: 12 })).status, 200)
  assert.equal((await request('POST', '', { productId: 2_147_483_647, quantity: 99 })).status, 200)
  assert.equal((await request('PATCH', '/items/12', { quantity: '99' })).status, 200)
  assert.equal((await request('DELETE', '/items/12')).status, 200)
  assert.deepEqual(basketCalls, [
    { action: 'add', args: [7, 12, 2] },
    { action: 'add', args: [7, 12, 1] },
    { action: 'add', args: [7, 2_147_483_647, 99] },
    { action: 'update', args: [7, 12, 99] },
    { action: 'remove', args: [7, 12] },
  ])
})

test('basket rejects unexpected add/update fields with explicit errors before service calls', async () => {
  for (const [method, path, body] of [
    ['POST', '', { productId: 12, quantity: 1, unitPrice: 0, userId: 99 }],
    ['PATCH', '/items/12', { quantity: 1, unitPrice: 0, userId: 99 }],
  ]) {
    const response = await request(method, path, body)
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error, 'Invalid basket item')
    assert.deepEqual(payload.details, {})
    assert.match(payload.formErrors.join(' '), /unitPrice/)
    assert.match(payload.formErrors.join(' '), /userId/)
  }
  assert.deepEqual(basketCalls, [])
})

test('basket rejects malformed numeric values and injection strings before service calls', async () => {
  for (const productId of [true, [12], null, 0, 2_147_483_648, '1 OR 1=1']) {
    const response = await request('POST', '', { productId, quantity: 1 })
    assert.equal(response.status, 400, JSON.stringify(productId))
    assert.ok((await response.json()).details.productId.length > 0)
  }
  for (const quantity of [true, [1], null, 0, 100, '1; DROP TABLE Product;--']) {
    for (const [method, path, body] of [
      ['POST', '', { productId: 12, quantity }],
      ['PATCH', '/items/12', { quantity }],
    ]) {
      const response = await request(method, path, body)
      assert.equal(response.status, 400, JSON.stringify(quantity))
      assert.ok((await response.json()).details.quantity.length > 0)
    }
  }
  assert.deepEqual(basketCalls, [])
})

test('basket rejects injection strings in item paths before update or deletion', async () => {
  for (const method of ['PATCH', 'DELETE']) {
    const response = await request(method, `/items/${encodeURIComponent('1; DROP TABLE Product;--')}`,
      method === 'PATCH' ? { quantity: 1 } : undefined)
    assert.equal(response.status, 400)
    assert.ok((await response.json()).details.productId.length > 0)
  }
  assert.deepEqual(basketCalls, [])
})

test('basket checks authentication before validating mutations', async () => {
  for (const [method, path, body] of [
    ['POST', '', { productId: true }],
    ['PATCH', '/items/invalid', { quantity: true }],
    ['DELETE', '/items/invalid', undefined],
  ]) {
    assert.equal((await request(method, path, body, '')).status, 401)
  }
  assert.deepEqual(basketCalls, [])
})
