import assert from 'node:assert/strict';
import test from 'node:test';
import { Prisma } from '@prisma/client';
import prisma from '../src/prismaClient.ts';
import { cancelReservation, convertReservationToOrder, ReservationError } from '../src/services/reservationService.ts';

function paymentTransaction(t, { expired = false, missing = false, failOrder = false, failClear = false } = {}) {
	const state = {
		basketItems: [{ userId: 3, productId: 11 }, { userId: 4, productId: 12 }],
		orders: [],
	};
	const deleteArgs = [];
	const reservation = {
		reservationId: 7,
		expiresAt: new Date(Date.now() + (expired ? -60_000 : 60_000)),
		items: [{ productId: 11, quantity: 2, product: { name: 'Widget', price: new Prisma.Decimal(5) } }],
	};
	const originalTransaction = prisma.$transaction;
	t.after(() => { prisma.$transaction = originalTransaction; });
	prisma.$transaction = async (operation) => {
		const pending = structuredClone(state);
		const result = await operation({
			reservation: {
				findFirst: async () => missing ? null : reservation,
				updateMany: async () => ({ count: 1 }),
				update: async () => ({}),
			},
			reservationItem: { findMany: async () => reservation.items },
			inventory: {
				findFirst: async () => ({ inventoryId: 1, reservedQuantity: 2 }),
				update: async () => ({}),
			},
			order: {
				create: async ({ data }) => {
					if (failOrder) throw new Error('Order creation failed');
					const order = {
						orderId: 42, ...data, orderPlacedAt: new Date(),
						orderItems: data.orderItems.create,
					};
					pending.orders.push(order.orderId);
					return order;
				},
			},
			basketItem: {
				deleteMany: async (args) => {
					deleteArgs.push(args);
					pending.basketItems = pending.basketItems.filter(item => item.userId !== args.where.basket.userId);
					if (failClear) throw new Error('Basket clearing failed');
					return { count: 1 };
				},
			},
			basket: { updateMany: async () => ({ count: 1 }) },
		});
		Object.assign(state, pending);
		return result;
	};
	return { state, deleteArgs };
}

test('successful payment clears only the paying customer basket within the order transaction', async (t) => {
	const { state, deleteArgs } = paymentTransaction(t);
	const result = await convertReservationToOrder(3);

	assert.equal(result.order.orderStatus, 'PROCESSING');
	assert.deepEqual(state.orders, [42]);
	assert.deepEqual(state.basketItems, [{ userId: 4, productId: 12 }]);
	assert.deepEqual(deleteArgs, [{ where: { basket: { userId: 3 } } }]);
});

for (const scenario of ['expired', 'missing', 'failOrder', 'failClear']) {
	test(`payment with ${scenario} preserves basket contents and creates no order`, async (t) => {
		const { state } = paymentTransaction(t, { [scenario]: true });
		const before = structuredClone(state);

		await assert.rejects(
			convertReservationToOrder(3),
			scenario === 'expired' || scenario === 'missing' ? ReservationError : Error,
		);
		assert.deepEqual(state, before);
	});
}

test('cancelReservation enforces userId ownership and leaves another user reservation active', async (t) => {
	const state = {
		reservation: { reservationId: 7, userId: 3, status: 'ACTIVE' },
		reservedQuantity: 2,
	};
	const originalTransaction = prisma.$transaction;
	t.after(() => { prisma.$transaction = originalTransaction; });
	prisma.$transaction = async (operation) => operation({
		reservation: {
			updateMany: async ({ where, data }) => {
				if (
					where.reservationId === state.reservation.reservationId &&
					where.userId === state.reservation.userId &&
					where.status === state.reservation.status
				) {
					state.reservation.status = data.status;
					return { count: 1 };
				}
				return { count: 0 };
			},
		},
		reservationItem: { findMany: async () => [{ productId: 11, quantity: 2 }] },
		inventory: {
			findFirst: async () => ({ inventoryId: 1, reservedQuantity: state.reservedQuantity }),
			update: async ({ data }) => { state.reservedQuantity = data.reservedQuantity; },
		},
	});

	await assert.rejects(cancelReservation(7, 4), (error) => error instanceof ReservationError && error.status === 404);
	assert.equal(state.reservation.status, 'ACTIVE');
	assert.equal(state.reservedQuantity, 2);

	const result = await cancelReservation(7, 3);
	assert.equal(result.success, true);
	assert.equal(state.reservation.status, 'CANCELLED');
	assert.equal(state.reservedQuantity, 0);
});
