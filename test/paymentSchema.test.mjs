import assert from 'node:assert/strict'
import { test } from 'node:test'
import { completePaymentSchema } from '../src/validators/paymentSchema.ts'

test('completePaymentSchema accepts positive 32-bit integer reservation IDs', () => {
  for (const reservationId of [1, 12, 2_147_483_647]) {
    assert.deepEqual(completePaymentSchema.parse({ reservationId }), { reservationId })
  }
})

test('completePaymentSchema rejects missing, malformed and out-of-range reservation IDs', () => {
  for (const body of [
    {},
    null,
    [],
    { reservationId: '12' },
    { reservationId: true },
    { reservationId: null },
    { reservationId: 0 },
    { reservationId: -1 },
    { reservationId: 1.5 },
    { reservationId: 2_147_483_648 },
    { reservationId: '1; DROP TABLE Product;--' },
  ]) {
    assert.equal(completePaymentSchema.safeParse(body).success, false, JSON.stringify(body))
  }
})

test('completePaymentSchema rejects unexpected fields such as a client-supplied cost', () => {
  assert.equal(completePaymentSchema.safeParse({ reservationId: 12, cost: 0 }).success, false)
})
