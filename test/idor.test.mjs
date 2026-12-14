import assert from 'node:assert/strict';
import { once } from 'node:events';
import { after, before, beforeEach, test } from 'node:test';
import './helpers/authEnvironment.mjs';
import { createApp } from '../src/app.ts';
import prisma from '../src/prismaClient.ts';
import { OrderService } from '../src/services/orderService.ts';
import { TokenService } from '../src/services/tokenService.ts';
import { memoryRefreshSessions } from './helpers/refreshSessions.mjs';

const customerSecret = 'customer-access-secret-at-least-32-bytes';
process.env.JWT_SECRET = customerSecret;
process.env.RATE_LIMIT_MAX = '1000';

const tokens = new TokenService(
	'admin-access-secret-at-least-32-bytes',
	'refresh-secret-at-least-32-bytes-long',
	customerSecret,
);

const PRODUCTS = [
	{ productId: 11, name: 'Widget', price: 15, description: 'A widget', imageUrl: '/widget.png' },
	{ productId: 12, name: 'Gadget', price: 25, description: 'A gadget', imageUrl: '/gadget.png' },
];

let server;
let baseUrl;
let state;
let originalReservationFindMany;

function createState() {
	return {
		users: new Map([
			[1, {
				userId: 1,
				forename: 'Alice',
				surname: 'Owner',
				email: 'alice@example.com',
				passwordHash: 'hash-a',
				createdAt: new Date('2026-01-01T00:00:00Z'),
				addressLine1: '1 Alice Way',
				addressLine2: null,
				city: 'Belfast',
				postcode: 'BT1 1AA',
			}],
			[2, {
				userId: 2,
				forename: 'Bob',
				surname: 'Other',
				email: 'bob@example.com',
				passwordHash: 'hash-b',
				createdAt: new Date('2026-01-02T00:00:00Z'),
				addressLine1: '2 Bob Road',
				addressLine2: null,
				city: 'Dublin',
				postcode: 'D01 2BB',
			}],
		]),
		admins: new Map([
			[10, { adminId: 10, forename: 'Inv', surname: 'Mgr', email: 'inv@example.com', role: 'InventoryManager' }],
			[11, { adminId: 11, forename: 'CS', surname: 'Rep', email: 'cs@example.com', role: 'CustomerService' }],
			[12, { adminId: 12, forename: 'Fin', surname: 'Mgr', email: 'fin@example.com', role: 'FinanceManager' }],
		]),
		baskets: new Map(),
		reservations: new Map(),
		nextReservationId: 100,
		orderReservations: new Map([
			[77, {
				reservationId: 77,
				userId: 1,
				status: 'ACTIVE',
				expiresAt: new Date(Date.now() + 60_000),
				items: [{ productId: 11, quantity: 2 }],
			}],
		]),
		orders: [],
	};
}

function makeOrderService() {
	const fakePrisma = {
		$transaction: async (operation) => operation({
			reservation: {
				findUnique: async ({ where }) => state.orderReservations.get(where.reservationId) ?? null,
				updateMany: async ({ where, data }) => {
					const rec = state.orderReservations.get(where.reservationId);
					if (!rec || rec.userId !== where.userId || rec.status !== where.status || rec.expiresAt <= where.expiresAt.gt) {
						return { count: 0 };
					}
					rec.status = data.status;
					return { count: 1 };
				},
				update: async ({ where, data }) => {
					const rec = state.orderReservations.get(where.reservationId);
					if (rec) rec.orderId = data.orderId;
				},
			},
			order: {
				create: async ({ data }) => {
					const order = { orderId: state.orders.length + 1, ...data, orderPlacedAt: new Date() };
					state.orders.push(order);
					return order;
				},
			},
			orderItem: {
				create: async () => ({}),
			},
		}),
	};
	return new OrderService(
		fakePrisma,
		{ findByIds: async (ids) => PRODUCTS.filter((p) => ids.includes(p.productId)) },
		{
			getItems: async (userId) => state.baskets.get(userId) ?? new Map(),
			removeItem: async (userId, productId) => {
				const items = state.baskets.get(userId);
				return items ? items.delete(productId) : false;
			},
		},
	);
}

before(async () => {
	state = createState();
	originalReservationFindMany = prisma.reservation.findMany;
	prisma.reservation.findMany = async () => [];

	const productRepository = {
		findAll: async () => PRODUCTS,
		findById: async (id) => PRODUCTS.find((p) => p.productId === id) ?? null,
		findByIds: async (ids) => PRODUCTS.filter((p) => ids.includes(p.productId)),
		create: async () => { throw new Error('unused'); },
	};

	const basketRepository = {
		getItems: async (userId) => new Map(state.baskets.get(userId) ?? []),
		addQuantity: async (userId, productId, quantity, maxQuantity) => {
			if (!state.baskets.has(userId)) state.baskets.set(userId, new Map());
			const items = state.baskets.get(userId);
			const next = (items.get(productId) ?? 0) + quantity;
			if (next > maxQuantity) return false;
			items.set(productId, next);
			return true;
		},
		setQuantity: async (userId, productId, quantity) => {
			const items = state.baskets.get(userId);
			if (!items?.has(productId)) return false;
			items.set(productId, quantity);
			return true;
		},
		removeItem: async (userId, productId) => {
			const items = state.baskets.get(userId);
			return items ? items.delete(productId) : false;
		},
	};

	const reservationRepository = {
		create: async (userId, expiresAt) => {
			const reservationId = state.nextReservationId++;
			state.reservations.set(reservationId, {
				reservationId,
				userId,
				items: new Map(),
				allocations: new Map(),
				createdAt: new Date(),
				expiresAt,
			});
			return reservationId;
		},
		addItem: async (reservationId, productId, quantity) => {
			const rec = state.reservations.get(reservationId);
			if (!rec) return false;
			rec.items.set(productId, quantity);
			return true;
		},
		findByReservationId: async (id) => state.reservations.get(id) ?? null,
		findByUserId: async (userId) => [...state.reservations.values()].find((r) => r.userId === userId) ?? null,
		findExpired: async () => [],
		delete: async (id) => state.reservations.delete(id),
	};

	const inventoryRepository = {
		hasAvailableQuantity: async () => true,
		decreaseQuantity: async () => true,
		increaseQuantity: async () => true,
	};

	const userRepository = {
		findById: async (id) => state.users.get(id) ?? null,
		findByEmail: async () => null,
		create: async () => { throw new Error('unused'); },
		updateShippingAddress: async (userId, address) => {
			const user = state.users.get(userId);
			if (!user) return null;
			Object.assign(user, { addressLine2: null }, address);
			return user;
		},
	};

	const adminRepository = {
		findById: async (id) => state.admins.get(id) ?? null,
		findByEmail: async () => null,
	};

	const app = createApp({
		productRepository,
		basketRepository,
		reservationRepository,
		inventoryRepository,
		userRepository,
		adminRepository,
		tokenService: tokens,
		refreshSessionRepository: memoryRefreshSessions(),
		orderService: makeOrderService(),
		startReservationExpirationJob: false,
	});

	server = app.listen(0);
	await once(server, 'listening');
	baseUrl = `http://127.0.0.1:${server.address().port}`;
});

beforeEach(() => {
	state = createState();
});

after(async () => {
	prisma.reservation.findMany = originalReservationFindMany;
	server?.close();
});

async function customerToken(userId, email) {
	return tokens.signAccess({ kind: 'customer', userId, email });
}

async function adminToken(adminId, role) {
	return tokens.signAccessToken({ adminId, role });
}

// ---- Payment / Orders IDOR --------------------------------------------------

test('POST /payment/complete-payment denies cross-user reservationId with 403 and preserves owner reservation', async () => {
	const bobToken = await customerToken(2, 'bob@example.com');
	const res = await fetch(`${baseUrl}/payment/complete-payment`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${bobToken}` },
		body: JSON.stringify({ reservationId: 77 }),
	});

	assert.equal(res.status, 403);
	assert.deepEqual(await res.json(), { error: 'Forbidden' });
	assert.equal(state.orderReservations.get(77).status, 'ACTIVE');
	assert.equal(state.orders.length, 0);
});

test('POST /payment/complete-payment allows the reservation owner to complete payment', async () => {
	const aliceToken = await customerToken(1, 'alice@example.com');
	const res = await fetch(`${baseUrl}/payment/complete-payment`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
		body: JSON.stringify({ reservationId: 77 }),
	});

	assert.equal(res.status, 201);
	const body = await res.json();
	assert.equal(body.order.orderId, 1);
	assert.equal(state.orderReservations.get(77).status, 'CONVERTED');
});

// ---- Profile IDOR -----------------------------------------------------------

test('profile read ignores forged userId query parameters and stays scoped to caller', async () => {
	const bobToken = await customerToken(2, 'bob@example.com');

	const getRes = await fetch(`${baseUrl}/profile?userId=1`, {
		headers: { authorization: `Bearer ${bobToken}` },
	});
	assert.equal(getRes.status, 200);
	const profile = await getRes.json();
	assert.equal(profile.user.userId, 2);
	assert.equal(profile.user.email, 'bob@example.com');
});

test('shipping-address update rejects forged body userId without changing either customer', async () => {
	const bobToken = await customerToken(2, 'bob@example.com');
	const usersBefore = structuredClone(state.users);
	const putRes = await fetch(`${baseUrl}/profile/shipping-address`, {
		method: 'PUT',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${bobToken}` },
		body: JSON.stringify({
			userId: 1,
			addressLine1: '99 Hijack Lane',
			city: 'Cork',
			postcode: 'T12 9ZZ',
		}),
	});
	assert.equal(putRes.status, 400);
	const body = await putRes.json();
	assert.equal(body.error, 'Invalid address details');
	assert.deepEqual(body.details, {});
	assert.ok(body.formErrors.some((message) => message.includes('userId')));
	assert.deepEqual(state.users, usersBefore);
});

test('shipping-address update uses the authenticated customer despite a forged query userId', async () => {
	const bobToken = await customerToken(2, 'bob@example.com');
	const aliceBefore = structuredClone(state.users.get(1));
	const putRes = await fetch(`${baseUrl}/profile/shipping-address?userId=1`, {
		method: 'PUT',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${bobToken}` },
		body: JSON.stringify({
			addressLine1: '99 Bob Lane',
			city: 'Cork',
			postcode: 'T12 9ZZ',
		}),
	});
	assert.equal(putRes.status, 200);
	assert.deepEqual(state.users.get(1), aliceBefore);
	assert.equal(state.users.get(2).addressLine1, '99 Bob Lane');
	assert.equal(state.users.get(2).city, 'Cork');
	assert.equal(state.users.get(2).postcode, 'T12 9ZZ');
});

// ---- Basket IDOR ------------------------------------------------------------

test('basket read, update, and delete cannot access or modify another customer basket', async () => {
	const aliceToken = await customerToken(1, 'alice@example.com');
	const bobToken = await customerToken(2, 'bob@example.com');

	const addRes = await fetch(`${baseUrl}/basket`, {
		method: 'POST',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${aliceToken}` },
		body: JSON.stringify({ productId: 11, quantity: 3 }),
	});
	assert.equal(addRes.status, 200);

	// Bob tries to read Alice's basket via query param
	const bobGet = await fetch(`${baseUrl}/basket?userId=1`, {
		headers: { authorization: `Bearer ${bobToken}` },
	});
	assert.equal(bobGet.status, 200);
	assert.deepEqual((await bobGet.json()).items, []);

	// Bob tries to modify or delete product 11 which only exists in Alice's basket
	const bobPatch = await fetch(`${baseUrl}/basket/items/11`, {
		method: 'PATCH',
		headers: { 'content-type': 'application/json', authorization: `Bearer ${bobToken}` },
		body: JSON.stringify({ quantity: 1 }),
	});
	assert.equal(bobPatch.status, 404);

	const bobDelete = await fetch(`${baseUrl}/basket/items/11`, {
		method: 'DELETE',
		headers: { authorization: `Bearer ${bobToken}` },
	});
	assert.equal(bobDelete.status, 404);

	// Alice's basket is untouched
	assert.equal(state.baskets.get('1').get(11), 3);
});

// ---- Checkout Reservation IDOR ----------------------------------------------

test('checkout reservation lookup only returns the authenticated customer reservation', async () => {
	const aliceToken = await customerToken(1, 'alice@example.com');
	const bobToken = await customerToken(2, 'bob@example.com');
	state.baskets.set('1', new Map([[11, 2]]));

	const createRes = await fetch(`${baseUrl}/checkout/reservation`, {
		method: 'POST',
		headers: { authorization: `Bearer ${aliceToken}` },
	});
	assert.equal(createRes.status, 201);
	const { reservation } = await createRes.json();

	const aliceGet = await fetch(`${baseUrl}/checkout/reservation`, {
		headers: { authorization: `Bearer ${aliceToken}` },
	});
	assert.equal(aliceGet.status, 200);
	assert.equal((await aliceGet.json()).reservation.reservationId, reservation.reservationId);

	const bobGet = await fetch(`${baseUrl}/checkout/reservation?userId=1&reservationId=${reservation.reservationId}`, {
		headers: { authorization: `Bearer ${bobToken}` },
	});
	assert.equal(bobGet.status, 404);
});

// ---- Admin RBAC & Resource-Level Authorisation ------------------------------

test('POST /admin/cleanup-reservations enforces admin RBAC and denies customers and unauthorised roles', async () => {
	const unauth = await fetch(`${baseUrl}/admin/cleanup-reservations`, { method: 'POST' });
	assert.equal(unauth.status, 401);

	const customer = await fetch(`${baseUrl}/admin/cleanup-reservations`, {
		method: 'POST',
		headers: { authorization: `Bearer ${await customerToken(1, 'alice@example.com')}` },
	});
	assert.equal(customer.status, 403);

	const csAdmin = await fetch(`${baseUrl}/admin/cleanup-reservations`, {
		method: 'POST',
		headers: { authorization: `Bearer ${await adminToken(11, 'CustomerService')}` },
	});
	assert.equal(csAdmin.status, 403);

	const deletedAdmin = await fetch(`${baseUrl}/admin/cleanup-reservations`, {
		method: 'POST',
		headers: { authorization: `Bearer ${await adminToken(999, 'SuperAdmin')}` },
	});
	assert.equal(deletedAdmin.status, 401);

	const invAdmin = await fetch(`${baseUrl}/admin/cleanup-reservations`, {
		method: 'POST',
		headers: { authorization: `Bearer ${await adminToken(10, 'InventoryManager')}` },
	});
	assert.equal(invAdmin.status, 200);
	assert.deepEqual(await invAdmin.json(), { cleaned: 0 });
});

test('GET /admin/dashboards/:key blocks horizontal dashboard IDOR across admin roles', async () => {
	const csToken = await adminToken(11, 'CustomerService');

	const ownDashboard = await fetch(`${baseUrl}/admin/dashboards/customer-service`, {
		headers: { authorization: `Bearer ${csToken}` },
	});
	assert.equal(ownDashboard.status, 200);

	const otherDashboard = await fetch(`${baseUrl}/admin/dashboards/finance`, {
		headers: { authorization: `Bearer ${csToken}` },
	});
	assert.equal(otherDashboard.status, 403);
});
