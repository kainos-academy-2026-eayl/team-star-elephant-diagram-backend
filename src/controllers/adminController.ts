import { Router, type NextFunction, type Request, type Response } from 'express';
import { OrderStatus } from '@prisma/client';
import rateLimit, { type Options as RateLimitOptions } from 'express-rate-limit';
import { z } from 'zod';
import { createAuthRateLimiter, rateLimitMax } from '../middleware/authRateLimiter';
import { DASHBOARD_BY_ROLE, type AdminAction, type AdminResource } from '../models/adminRoles';
import { requireAdmin, requirePermission } from '../middleware/requireAdmin';
import {
	AdminBasketError,
	InvalidOrderStatusTransitionError,
	UnknownAdminRoleError,
	type AdminUserService,
} from '../services/AdminUserService';
import { AdminSsoError, type AdminSsoService } from '../services/adminSsoService';
import type { ProductService } from '../services/productService';
import type { TokenService } from '../services/tokenService';
import type { AuthSessionService } from '../services/authSessionService';
import { adminSsoExchangeSchema, adminSsoStartSchema } from '../validators/adminSsoSchema';
import { createProductSchema } from '../validators/productSchema';
import { addToBasketSchema, basketItemParamsSchema, updateBasketItemSchema } from '../validators/basketSchema';
import { sendTokens } from './authController';

const adminRateLimit = rateLimit({
	windowMs: 15 * 60 * 1000,
	limit: () => rateLimitMax(100),
	standardHeaders: true,
	legacyHeaders: false,
});

// Decimal digits only, up to the Postgres INTEGER upper bound; larger ids cannot exist.
const userIdSchema = z
	.string()
	.regex(/^[1-9]\d{0,9}$/)
	.transform(Number)
	.pipe(z.number().max(2_147_483_647));

const userListQuerySchema = z.object({
	search: z.string().trim().max(100).optional(),
	page: z.coerce.number().int().positive().max(100_000).optional(),
}).strict();

const dashboardParamsSchema = z.object({
	key: z.enum(Object.values(DASHBOARD_BY_ROLE)),
}).strict();

// Accepts `search` (consistent with /admin/users) or `q` (the frontend's form field name).
const basketListQuerySchema = z
	.object({
		search: z.string().trim().max(100).optional(),
		q: z.string().trim().max(100).optional(),
		page: z.coerce.number().int().positive().max(100_000).optional(),
	})
	.strict()
	.transform(({ search, q, page }) => ({ search: search || q || undefined, page }));

const basketCreateSchema = z.object({ email: z.string().trim().toLowerCase().pipe(z.email()).pipe(z.string().max(255)) }).strict();
const basketItemCreateSchema = addToBasketSchema.extend({
	quantity: addToBasketSchema.shape.quantity.unwrap(),
});

const BASKET_ERROR_STATUS: Record<AdminBasketError['code'], number> = {
	not_found: 404,
	customer_not_found: 404,
	product_not_found: 404,
	item_not_found: 404,
	exists: 409,
	stock: 409,
};

// Case-insensitive so form values like "shipped" are accepted.
const orderStatusSchema = z.preprocess(
	(value) => (typeof value === 'string' ? value.trim().toUpperCase() : value),
	z.enum(OrderStatus),
);

// Same search/page contract as /admin/baskets, plus an optional status filter for fulfilment queues.
const orderListQuerySchema = z
	.object({
		search: z.string().trim().max(100).optional(),
		q: z.string().trim().max(100).optional(),
		status: z.union([z.literal(''), orderStatusSchema]).optional(),
		page: z.coerce.number().int().positive().max(100_000).optional(),
	})
	.strict()
	.transform(({ search, q, status, page }) => ({
		search: search || q || undefined,
		status: status || undefined,
		page,
	}));

const orderStatusUpdateSchema = z.object({ status: orderStatusSchema }).strict();

function invalid(res: Response, message: string, error: z.ZodError): void {
	const { fieldErrors, formErrors } = z.flattenError(error);
	res.status(400).json({
		error: message,
		details: fieldErrors,
		...(formErrors.length > 0 ? { formErrors } : {}),
	});
}

export function adminController(
	adminService: AdminUserService,
	tokens: TokenService,
	sessions: AuthSessionService,
	productService: ProductService,
	rateLimitOptions: Partial<RateLimitOptions> = {},
	adminSsoService?: AdminSsoService,
) {
	const router = Router();
	const ssoStartLimiter = createAuthRateLimiter(rateLimitOptions);
	const ssoExchangeLimiter = createAuthRateLimiter(rateLimitOptions);
	const requireCurrentAdmin = async (
		_req: Request,
		res: Response,
		next: NextFunction,
	): Promise<void> => {
		try {
			const admin = await adminService.findById(res.locals.admin?.adminId ?? -1);
			if (!admin) {
				res.status(401).json({ error: 'Authentication required' });
				return;
			}
			res.locals.currentAdmin = admin;
			next();
		} catch (error) {
			console.error('Admin lookup failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	};

	// Route-level RBAC: authenticate, load the current stored role, then check Role -> Resource -> Action.
	const authorize = <R extends AdminResource>(resource: R, action: AdminAction<R>) => [
		adminRateLimit,
		requireAdmin(tokens),
		requireCurrentAdmin,
		requirePermission(resource, action),
	];

	// Local username/password admin login is permanently disabled in favour of company SSO with mandatory MFA (KAN-47).
	router.post('/admin/login', createAuthRateLimiter(rateLimitOptions), (_req: Request, res: Response) => {
		res
			.status(403)
			.set('Cache-Control', 'no-store')
			.json({
				error: 'Local admin password login is disabled. Sign in with company SSO.',
				code: 'local_admin_login_disabled',
			});
	});

	router.post('/admin/sso/start', ssoStartLimiter, (req: Request, res: Response) => {
		res.set('Cache-Control', 'no-store');
		const validation = adminSsoStartSchema.safeParse(req.body);
		if (!validation.success) {
			invalid(res, 'Invalid SSO request', validation.error);
			return;
		}
		if (!adminSsoService) {
			res.status(503).json({
				error: 'Company SSO is not configured.',
				reason: 'sso_unavailable',
			});
			return;
		}
		try {
			const started = adminSsoService.startLogin({
				redirectUri: validation.data.redirectUri,
				...(validation.data.returnTo !== undefined
					? { returnTo: validation.data.returnTo }
					: {}),
			});
			res.status(200).json(started);
		} catch (error) {
			if (error instanceof AdminSsoError) {
				res.status(error.status).json({ error: error.message, reason: error.reason });
				return;
			}
			console.error('Admin SSO start failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/admin/sso/exchange', ssoExchangeLimiter, async (req: Request, res: Response) => {
		res.set('Cache-Control', 'no-store');
		const validation = adminSsoExchangeSchema.safeParse(req.body);
		if (!validation.success) {
			invalid(res, 'Invalid SSO callback details', validation.error);
			return;
		}
		if (!adminSsoService) {
			res.status(503).json({
				error: 'Company SSO is not configured.',
				reason: 'sso_unavailable',
			});
			return;
		}
		try {
			const { admin, returnTo } = await adminSsoService.completeLogin(validation.data);
			const credentials = await sessions.create({
				kind: 'admin',
				adminId: admin.adminId,
				role: admin.role,
			});
			res.status(200).json({
				status: 'Success',
				...sendTokens(res, credentials),
				token: credentials.accessToken,
				admin,
				...(returnTo ? { returnTo } : {}),
			});
		} catch (error) {
			if (error instanceof AdminSsoError) {
				res.status(error.status).json({ error: error.message, reason: error.reason });
				return;
			}
			if (error instanceof UnknownAdminRoleError) {
				res.status(403).json({ error: 'Admin account has no valid role', reason: 'unmapped' });
				return;
			}
			console.error('Admin SSO exchange failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.get(
		['/admin/me', '/admin'],
		adminRateLimit,
		requireAdmin(tokens),
		requireCurrentAdmin,
		async (req: Request, res: Response) => {
			const admin = res.locals.currentAdmin;
			if (!admin) {
				res.status(401).json({ error: 'Authentication required' });
				return;
			}
			res.set('Cache-Control', 'no-store');
			if (req.path !== '/admin') {
				res.json({ ...admin, admin });
				return;
			}
			try {
				// Single dashboard endpoint; content is scoped to the admin's role permissions.
				res.json(await adminService.getDashboard(admin));
			} catch (error) {
				console.error('Admin dashboard failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.get(
		'/admin/dashboards/:key',
		adminRateLimit,
		requireAdmin(tokens),
		async (req: Request, res: Response) => {
			try {
				const admin = await adminService.findById(
					res.locals.admin?.adminId ?? -1,
				);
				if (!admin) {
					res.status(401).json({ error: 'Authentication required' });
					return;
				}
				if (
					admin.role !== 'SuperAdmin' &&
					DASHBOARD_BY_ROLE[admin.role] !== req.params.key
				) {
					res.status(403).json({ error: 'Forbidden' });
					return;
				}
				const params = dashboardParamsSchema.safeParse(req.params);
				if (!params.success) {
					invalid(res, 'Invalid dashboard', params.error);
					return;
				}
				res.set('Cache-Control', 'no-store').json({
					dashboard: params.data.key,
					role: admin.role,
				});
			} catch (error) {
				console.error('Admin lookup failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.get(
		'/admin/users',
		...authorize('users', 'view'),
		async (req: Request, res: Response) => {
			const query = userListQuerySchema.safeParse(req.query);
			if (!query.success) {
				invalid(res, 'Invalid user search', query.error);
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(await adminService.listUsers(query.data));
			} catch (error) {
				console.error('Admin user list failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.get(
		'/admin/users/:id',
		...authorize('users', 'view'),
		async (req: Request, res: Response) => {
			const userId = userIdSchema.safeParse(req.params.id);
			try {
				const details = userId.success ? await adminService.getUserDetails(userId.data) : null;
				if (!details) {
					res.status(404).json({ error: 'User not found' });
					return;
				}
				res.set('Cache-Control', 'no-store').json(details);
			} catch (error) {
				console.error('Admin user lookup failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.post(
		'/admin/users/:id/delete',
		...authorize('users', 'delete'),
		async (req: Request, res: Response) => {
			const userId = userIdSchema.safeParse(req.params.id);
			try {
				if (!userId.success || !(await adminService.deleteUser(userId.data))) {
					res.status(404).json({ error: 'User not found' });
					return;
				}
				res.set('Cache-Control', 'no-store').json({ deleted: true });
			} catch (error) {
				console.error('Admin user deletion failed', error);
				res.status(500).json({ error: 'The customer could not be deleted. Please try again.' });
			}
		},
	);

	for (const [action, status] of [
		['suspend', 'SUSPENDED'],
		['reactivate', 'ACTIVE'],
	] as const) {
		router.post(
			`/admin/users/:id/${action}`,
			...authorize('users', action),
			async (req: Request, res: Response) => {
				const userId = userIdSchema.safeParse(req.params.id);
				try {
					const result = userId.success ? await adminService.setUserStatus(userId.data, status) : null;
					if (!result) {
						res.status(404).json({ error: 'User not found' });
						return;
					}
					res.set('Cache-Control', 'no-store').json(result);
				} catch (error) {
					console.error(`Admin user ${action} failed`, error);
					res.status(500).json({ error: 'Internal server error' });
				}
			},
		);
	}

	router.get(
		'/admin/baskets',
		...authorize('baskets', 'view'),
		async (req: Request, res: Response) => {
			const query = basketListQuerySchema.safeParse(req.query);
			if (!query.success) {
				const { fieldErrors, formErrors } = z.flattenError(query.error);
				res.status(400).json({
					error: 'Invalid basket search',
					details: fieldErrors,
					...(formErrors.length > 0 ? { formErrors } : {}),
				});
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(await adminService.listBaskets(query.data.search, query.data.page));
			} catch (error) {
				console.error('Admin basket list failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.get(
		'/admin/baskets/:id',
		...authorize('baskets', 'view'),
		async (req: Request, res: Response) => {
			const basketId = userIdSchema.safeParse(req.params.id);
			try {
				const details = basketId.success ? await adminService.getBasketDetails(basketId.data) : null;
				if (!details) {
					res.status(404).json({ error: 'Basket not found' });
					return;
				}
				res.set('Cache-Control', 'no-store').json(details);
			} catch (error) {
				console.error('Admin basket lookup failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	const sendBasketError = (res: Response, error: unknown, action: string): void => {
		if (error instanceof AdminBasketError) {
			res.status(BASKET_ERROR_STATUS[error.code]).json({
				error: error.message,
				code: error.code,
				...(error.basketId === undefined ? {} : { basketId: error.basketId }),
			});
			return;
		}
		console.error(`Admin basket ${action} failed`, error);
		res.status(500).json({ error: 'Internal server error' });
	};

	router.post(
		'/admin/baskets',
		...authorize('baskets', 'create'),
		async (req: Request, res: Response) => {
			const input = basketCreateSchema.safeParse(req.body ?? {});
			if (!input.success) {
				invalid(res, 'Invalid customer email', input.error);
				return;
			}
			try {
				const { basketId } = await adminService.createBasket(input.data.email);
				res.status(201).location(`/admin/baskets/${basketId}`).set('Cache-Control', 'no-store').json({ basketId });
			} catch (error) {
				sendBasketError(res, error, 'creation');
			}
		},
	);

	router.post(
		'/admin/baskets/:id/items',
		...authorize('baskets', 'update'),
		async (req: Request, res: Response) => {
			const basketId = userIdSchema.safeParse(req.params.id);
			if (!basketId.success) {
				res.status(404).json({ error: 'Basket not found' });
				return;
			}
			const input = basketItemCreateSchema.safeParse(req.body ?? {});
			if (!input.success) {
				invalid(res, 'Invalid basket item', input.error);
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(
					await adminService.addBasketItem(basketId.data, input.data.productId, input.data.quantity),
				);
			} catch (error) {
				sendBasketError(res, error, 'item add');
			}
		},
	);

	router.patch(
		'/admin/baskets/:id/items/:productId',
		...authorize('baskets', 'update'),
		async (req: Request, res: Response) => {
			const basketId = userIdSchema.safeParse(req.params.id);
			const params = basketItemParamsSchema.safeParse({ productId: req.params.productId });
			if (!basketId.success || !params.success) {
				res.status(404).json({ error: 'Basket item not found' });
				return;
			}
			const input = updateBasketItemSchema.safeParse(req.body ?? {});
			if (!input.success) {
				invalid(res, 'Invalid basket item', input.error);
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(
					await adminService.updateBasketItem(basketId.data, params.data.productId, input.data.quantity),
				);
			} catch (error) {
				sendBasketError(res, error, 'item update');
			}
		},
	);

	router.delete(
		'/admin/baskets/:id/items/:productId',
		...authorize('baskets', 'update'),
		async (req: Request, res: Response) => {
			const basketId = userIdSchema.safeParse(req.params.id);
			const params = basketItemParamsSchema.safeParse({ productId: req.params.productId });
			if (!basketId.success || !params.success) {
				res.status(404).json({ error: 'Basket item not found' });
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(
					await adminService.removeBasketItem(basketId.data, params.data.productId),
				);
			} catch (error) {
				sendBasketError(res, error, 'item removal');
			}
		},
	);

	router.delete(
		'/admin/baskets/:id/items',
		...authorize('baskets', 'update'),
		async (req: Request, res: Response) => {
			const basketId = userIdSchema.safeParse(req.params.id);
			if (!basketId.success) {
				res.status(404).json({ error: 'Basket not found' });
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(await adminService.clearBasket(basketId.data));
			} catch (error) {
				sendBasketError(res, error, 'clear');
			}
		},
	);

	router.delete(
		'/admin/baskets/:id',
		...authorize('baskets', 'delete'),
		async (req: Request, res: Response) => {
			const basketId = userIdSchema.safeParse(req.params.id);
			try {
				if (!basketId.success || !(await adminService.deleteBasket(basketId.data))) {
					res.status(404).json({ error: 'Basket not found' });
					return;
				}
				res.set('Cache-Control', 'no-store').json({ deleted: true });
			} catch (error) {
				sendBasketError(res, error, 'deletion');
			}
		},
	);

	router.get(
		'/admin/orders',
		...authorize('orders', 'view'),
		async (req: Request, res: Response) => {
			const query = orderListQuerySchema.safeParse(req.query);
			if (!query.success) {
				invalid(res, 'Invalid order search', query.error);
				return;
			}
			try {
				res.set('Cache-Control', 'no-store').json(await adminService.listOrders(query.data));
			} catch (error) {
				console.error('Admin order list failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.get(
		'/admin/orders/:id',
		...authorize('orders', 'view'),
		async (req: Request, res: Response) => {
			const orderId = userIdSchema.safeParse(req.params.id);
			try {
				const details = orderId.success ? await adminService.getOrderDetails(orderId.data) : null;
				if (!details) {
					res.status(404).json({ error: 'Order not found' });
					return;
				}
				res.set('Cache-Control', 'no-store').json(details);
			} catch (error) {
				console.error('Admin order lookup failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.post(
		'/admin/orders/:id/status',
		...authorize('orders', 'update'),
		async (req: Request, res: Response) => {
			const orderId = userIdSchema.safeParse(req.params.id);
			if (!orderId.success) {
				res.status(404).json({ error: 'Order not found' });
				return;
			}
			const input = orderStatusUpdateSchema.safeParse(req.body ?? {});
			if (!input.success) {
				invalid(res, 'Invalid order status', input.error);
				return;
			}
			try {
				const result = await adminService.updateOrderStatus(orderId.data, input.data.status);
				if (!result) {
					res.status(404).json({ error: 'Order not found' });
					return;
				}
				res.set('Cache-Control', 'no-store').json(result);
			} catch (error) {
				if (error instanceof InvalidOrderStatusTransitionError) {
					res.status(400).json({
						error: 'Invalid status transition',
						details: { from: error.from, to: error.to },
					});
					return;
				}
				console.error('Admin order status update failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	router.post(
		'/admin/products',
		...authorize('inventory', 'create'),
		async (req: Request, res: Response) => {
			const input = createProductSchema.safeParse(req.body);
			if (!input.success) {
				invalid(res, 'Invalid product', input.error);
				return;
			}
			try {
				const product = await productService.createProduct(input.data);
				res.status(201).location(`/products/${product.productId}`).json(product);
			} catch (error) {
				console.error('Admin product creation failed', error);
				res.status(500).json({ error: 'Internal server error' });
			}
		},
	);

	return router;
}
