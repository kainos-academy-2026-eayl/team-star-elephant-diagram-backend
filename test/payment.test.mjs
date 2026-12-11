import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'
import { createPaymentRouter } from '../src/controllers/paymentController.ts'

let server
let baseUrl
let orderCalls
const order = {
  orderId: 1,
  items: [],
  cost: 25,
  shippingFee: 5,
  orderStatus: 'PROCESSING',
  orderPlacedAt: '2026-12-11T10:00:00.000Z',
}

before(async () => {
  const app = express()
  app.use(express.json())
  app.use('/payment', createPaymentRouter({
    async createOrderFromReservation(userId, reservationId) {
      orderCalls.push({ userId, reservationId })
      return order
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
  orderCalls = []
})

const pay = (body, authorization = 'Bearer customer-token') =>
  fetch(`${baseUrl}/payment/complete-payment`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify(body),
  })

test('payment forwards validated numeric IDs with the authenticated customer ID', async () => {
  const response = await pay({ reservationId: 12 })
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { order })
  assert.deepEqual(orderCalls, [{ userId: 7, reservationId: 12 }])
})

test('payment rejects malformed input and injection attempts before calling the order service', async () => {
  for (const body of [
    {},
    [],
    { reservationId: '12' },
    { reservationId: 0 },
    { reservationId: 1.5 },
    { reservationId: 2_147_483_648 },
    { reservationId: '1; DROP TABLE Product;--' },
    { reservationId: 12, cost: 0 },
  ]) {
    const response = await pay(body)
    assert.equal(response.status, 400, JSON.stringify(body))
    assert.deepEqual(await response.json(), {
      error: 'reservationId is required and must be a positive 32-bit integer',
    })
  }
  assert.deepEqual(orderCalls, [])
})

test('payment checks authentication before validating the request body', async () => {
  for (const authorization of ['', 'Bearer invalid-token']) {
    const response = await pay({ reservationId: 'invalid' }, authorization)
    assert.equal(response.status, 401)
  }
  assert.deepEqual(orderCalls, [])
})
