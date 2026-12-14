import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'
import { userController } from '../src/controllers/userController.ts'

let server
let baseUrl
let addressCalls
const address = { addressLine1: '12 Main Street', city: 'Belfast', postcode: 'BT1 1AA' }

before(async () => {
  const app = express()
  app.use(express.json())
  app.use(userController({
    async updateShippingAddress(userId, input) {
      addressCalls.push({ userId, address: input })
      return input
    },
  }, {}, {
    async verifyCustomerAccessToken(token) {
      return token === 'customer-token' ? { userId: 7 } : null
    },
  }, { limit: 1000 }))
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(() => new Promise((resolve, reject) => {
  server.close((error) => error ? reject(error) : resolve())
}))

beforeEach(() => {
  addressCalls = []
})

const updateAddress = (body, authorization = 'Bearer customer-token') =>
  fetch(`${baseUrl}/profile/shipping-address`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json', authorization },
    body: JSON.stringify(body),
  })

test('shipping address accepts the frontend body with or without the optional line', async () => {
  for (const input of [address, { ...address, addressLine2: 'Apartment 2' }]) {
    const response = await updateAddress(input)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { status: 'updated', user: input })
  }
  assert.deepEqual(addressCalls, [
    { userId: 7, address },
    { userId: 7, address: { ...address, addressLine2: 'Apartment 2' } },
  ])
})

test('shipping address trims fields before calling the service', async () => {
  const response = await updateAddress({
    addressLine1: ' 12 Main Street ',
    addressLine2: ' Apartment 2 ',
    city: ' Belfast ',
    postcode: ' BT1 1AA ',
  })
  assert.equal(response.status, 200)
  assert.deepEqual(addressCalls, [
    { userId: 7, address: { ...address, addressLine2: 'Apartment 2' } },
  ])
})

test('shipping address forwards a blank optional line so a previous value can be cleared', async () => {
  for (const addressLine2 of ['', '   ']) {
    assert.equal((await updateAddress({ ...address, addressLine2 })).status, 200)
  }
  assert.deepEqual(addressCalls, [
    { userId: 7, address: { ...address, addressLine2: '' } },
    { userId: 7, address: { ...address, addressLine2: '' } },
  ])
})

test('shipping address accepts fields exactly at their length limits', async () => {
  const input = {
    addressLine1: 'x'.repeat(100),
    addressLine2: 'x'.repeat(100),
    city: 'x'.repeat(50),
    postcode: 'x'.repeat(20),
  }
  assert.equal((await updateAddress(input)).status, 200)
  assert.deepEqual(addressCalls, [{ userId: 7, address: input }])
})

test('shipping address rejects missing, blank, incorrectly typed and oversized fields before updating', async () => {
  for (const [field, value] of [
    ['addressLine1', undefined], ['addressLine1', '   '], ['addressLine1', 123],
    ['addressLine1', 'x'.repeat(101)], ['addressLine2', 'x'.repeat(101)],
    ['city', '   '], ['city', 'x'.repeat(51)],
    ['postcode', '   '], ['postcode', 'x'.repeat(21)],
  ]) {
    const response = await updateAddress({ ...address, [field]: value })
    assert.equal(response.status, 400, field)
    const payload = await response.json()
    assert.equal(payload.error, 'Invalid address details')
    assert.deepEqual(Object.keys(payload.details), [field])
    assert.ok(payload.details[field].length > 0)
  }
  assert.deepEqual(addressCalls, [])
})

test('shipping address rejects unexpected fields and non-object bodies before updating', async () => {
  for (const input of [{ ...address, userId: 99 }, []]) {
    const response = await updateAddress(input)
    assert.equal(response.status, 400)
    const payload = await response.json()
    assert.equal(payload.error, 'Invalid address details')
    assert.ok(payload.formErrors.length > 0)
    if (!Array.isArray(input)) assert.match(payload.formErrors.join(' '), /userId/)
  }
  assert.deepEqual(addressCalls, [])
})

test('shipping address authenticates the caller before validating or updating', async () => {
  for (const authorization of ['', 'Bearer invalid-token']) {
    const response = await updateAddress({}, authorization)
    assert.equal(response.status, 401)
  }
  assert.deepEqual(addressCalls, [])
})
