import assert from 'node:assert/strict'
import { once } from 'node:events'
import { after, before, beforeEach, test } from 'node:test'
import express from 'express'
import { createReservationRouter } from '../src/controllers/reservationRouter.ts'
import prisma from '../src/prismaClient.ts'

let server
let baseUrl
let inventoryCalls
const originalFindFirst = prisma.inventory.findFirst

before(async () => {
  prisma.inventory.findFirst = async (args) => {
    inventoryCalls.push(args)
    return { quantity: 10, reservedQuantity: 3 }
  }
  const app = express()
  app.use(createReservationRouter({}))
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

after(async () => {
  prisma.inventory.findFirst = originalFindFirst
  await new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
})

beforeEach(() => {
  inventoryCalls = []
})

const availableQuantity = (id) =>
  fetch(`${baseUrl}/products/${encodeURIComponent(id)}/available-quantity`)

test('available quantity accepts URL IDs through the maximum PostgreSQL integer', async () => {
  for (const productId of [1, 12, 2_147_483_647]) {
    const response = await availableQuantity(String(productId))
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { productId, availableQuantity: 7 })
  }
  assert.deepEqual(inventoryCalls.map((args) => args.where.productId), [1, 12, 2_147_483_647])
})

test('available quantity rejects malformed and out-of-range IDs before querying inventory', async () => {
  for (const id of ['0', '-1', '1.5', '2147483648', 'Infinity', 'abc', '1; DROP TABLE Product;--', '1 OR 1=1']) {
    const response = await availableQuantity(id)
    assert.equal(response.status, 400, id)
    assert.deepEqual(await response.json(), { error: 'Invalid product id' })
  }
  assert.deepEqual(inventoryCalls, [])
})
