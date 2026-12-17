import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import type { Options as RateLimitOptions } from 'express-rate-limit';
import nunjucks from 'nunjucks';
import { join } from 'node:path';
import { createBasketRouter } from './controllers/basketController';
import { createProductRouter } from './controllers/productController';
import { createCheckoutRouter } from './controllers/checkoutController';
import { createPaymentRouter } from './controllers/paymentController';
import { createDatabaseBasketRepository, type BasketRepository } from './repositories/basketRepository';
import { createDatabaseReservationRepository, type ReservationRepository } from './repositories/reservationRepository';
import { createDatabaseInventoryRepository, type InventoryRepository } from './repositories/inventoryRepository';
import { productRepository, type ProductRepository } from './repositories/productRepository';
import { prismaUserRepository, type UserRepository } from './repositories/userRepository';
import { prismaAdminUserRepository, type adminRepository } from './repositories/adminRepository';
import { AdminUserService } from './services/AdminUserService';
import {
	AdminSsoService,
	loadAdminSsoConfigFromEnv,
	type AdminSsoConfig,
	type EntraCodeExchanger,
	type EntraIdTokenVerifier,
} from './services/adminSsoService';
import { createTokenService, type TokenService } from './services/tokenService';
import { adminController } from './controllers/adminController';
import { BasketService } from './services/basketService';
import { ProductService } from './services/productService';
import { UserService } from './services/userService';
import { ReservationService } from './services/checkoutReservationService';
import { OrderService } from './services/orderService';
import { ReservationExpirationJob } from './services/reservationExpirationJob';
import { userController } from './controllers/userController';
import { authController } from './controllers/authController';
import { AuthSessionService } from './services/authSessionService';
import { prismaRefreshSessionRepository, type RefreshSessionRepository } from './repositories/refreshSessionRepository';
import { prismaPasswordResetRepository, type PasswordResetRepository } from './repositories/passwordResetRepository';
import { createConsoleResetDelivery, PasswordResetService, type PasswordResetDelivery } from './services/passwordResetService';
import {
	createBreachedPasswordChecker,
	type BreachedPasswordChecker,
} from './services/breachedPasswordService';
import { passwordResetController } from './controllers/passwordResetController';
import { mfaController } from './controllers/mfaController';
import { prismaMfaRepository, type MfaRepository } from './repositories/mfaRepository';
import { createMfaEmailDelivery, type MfaEmailDelivery } from './services/mfaEmailDelivery';
import { MfaService } from './services/mfaService';
import { createReservationRouter } from './controllers/reservationRouter';
import { reservationCleanupMiddleware } from './middleware/reservationCleanup';
import { z } from 'zod';
import prisma from './prismaClient';
import { InventoryService } from './services/inventoryService';
import { createInventoryRouter } from './routes/inventoryRoutes';
import { createRequestRateLimiter } from './middleware/requestRateLimiter';

export interface AppDependencies {
	productRepository?: ProductRepository;
	basketRepository?: BasketRepository;
	reservationRepository?: ReservationRepository;
	inventoryRepository?: InventoryRepository;
	userRepository?: UserRepository;
	adminRepository?: adminRepository;
	tokenService?: TokenService;
	refreshSessionRepository?: RefreshSessionRepository;
	authRateLimitOptions?: Partial<RateLimitOptions>;
	requestRateLimitOptions?: Partial<RateLimitOptions>;
	trustedProxyAddresses?: string[];
	passwordResetRepository?: PasswordResetRepository;
	passwordResetDelivery?: PasswordResetDelivery;
	mfaRepository?: MfaRepository;
	mfaEmailDelivery?: MfaEmailDelivery;
	mfaNow?: () => number;
	adminSsoConfig?: AdminSsoConfig | null;
	entraCodeExchanger?: EntraCodeExchanger;
	entraIdTokenVerifier?: EntraIdTokenVerifier;
	adminSsoNow?: () => number;
	breachedPasswordChecker?: BreachedPasswordChecker;
	startReservationExpirationJob?: boolean;
	adminInventoryService?: InventoryService;
	orderService?: OrderService;
}

export interface AppWithServices extends Express {
	reservationExpirationJob?: ReservationExpirationJob;
}

export function createApp({
	productRepository: productsRepository = productRepository,
	basketRepository = createDatabaseBasketRepository(prisma),
	reservationRepository = createDatabaseReservationRepository(prisma),
	inventoryRepository = createDatabaseInventoryRepository(prisma),
	userRepository = prismaUserRepository,
	adminRepository = prismaAdminUserRepository,
	tokenService = createTokenService(),
	refreshSessionRepository = prismaRefreshSessionRepository,
	authRateLimitOptions = {},
	requestRateLimitOptions = {},
	trustedProxyAddresses = process.env.TRUSTED_PROXY_IPS?.split(',').map((address) => address.trim()).filter(Boolean) ?? [],
	passwordResetRepository = prismaPasswordResetRepository,
	passwordResetDelivery = createConsoleResetDelivery(),
	mfaRepository = prismaMfaRepository,
	mfaEmailDelivery = createMfaEmailDelivery(),
	mfaNow = () => Date.now(),
	adminSsoConfig = loadAdminSsoConfigFromEnv(),
	entraCodeExchanger,
	entraIdTokenVerifier,
	adminSsoNow = () => Date.now(),
	breachedPasswordChecker = createBreachedPasswordChecker(),
	startReservationExpirationJob = true,
	adminInventoryService = new InventoryService(prisma),
	orderService: providedOrderService,
}: AppDependencies = {}): AppWithServices {
	const app = express() as AppWithServices;
	app.set('trust proxy', trustedProxyAddresses);

	nunjucks.configure(join(import.meta.dirname, 'views'), {
		autoescape: true,
		express: app,
		noCache: process.env.NODE_ENV !== 'production',
	});
	app.set('view engine', 'njk');

	app.use(createRequestRateLimiter({
		...requestRateLimitOptions,
		skip: (request) => /^\/health\/?$/i.test(request.path),
	}));
	app.use(express.json({ limit: '100kb' }));
	app.use(cookieParser());

	// app.get('/', (_req: Request, res: Response) => {
	//   res.render('index');
	// }); commented out as don't require nunjucks files for backend

	app.get('/health', (_req: Request, res: Response) => {
		res.json({ status: 'UP', time: new Date().toISOString() });
	});
	const userService = new UserService(userRepository, breachedPasswordChecker);
	const basketService = new BasketService(productsRepository, basketRepository);
	const adminService = new AdminUserService(adminRepository, userRepository, basketService);
	const adminSsoService = new AdminSsoService(
		adminService,
		adminSsoConfig,
		process.env.ADMIN_ACCESS_TOKEN_SECRET ?? process.env.JWT_SECRET ?? '',
		entraCodeExchanger,
		entraIdTokenVerifier,
		adminSsoNow,
	);
	const sessions = new AuthSessionService(tokenService, refreshSessionRepository);
	const mfaService = new MfaService(mfaRepository, userRepository, tokenService, mfaEmailDelivery, mfaNow);

	const productService = new ProductService(productsRepository);
	const reservationService = new ReservationService(
		reservationRepository,
		inventoryRepository,
		productsRepository,
		basketRepository,
	);
	const orderService = providedOrderService ?? new OrderService(prisma, productsRepository, basketRepository);

	app.use(reservationCleanupMiddleware);
	app.use(userController(userService, sessions, tokenService, authRateLimitOptions, mfaService));
	app.use(mfaController(mfaService, userService, sessions, tokenService, authRateLimitOptions));
	app.use(createReservationRouter(tokenService, adminService));
	app.use('/products', createProductRouter(productService));
	app.use('/basket', createBasketRouter(basketService, tokenService));
	app.use('/checkout', createCheckoutRouter(reservationService, tokenService));
	app.use('/payment', createPaymentRouter(orderService, tokenService));
	app.use(adminController(adminService, tokenService, sessions, productService, authRateLimitOptions, adminSsoService));
	app.use('/api/admin/inventory', createInventoryRouter(adminInventoryService, adminService, tokenService));
	app.use(authController(sessions, adminService, userService, authRateLimitOptions));
	app.use(passwordResetController(new PasswordResetService(userRepository, passwordResetRepository, passwordResetDelivery, breachedPasswordChecker)));

	// Start reservation expiration job
	if (startReservationExpirationJob) {
		const expirationJob = new ReservationExpirationJob(reservationService);
		expirationJob.start();
		app.reservationExpirationJob = expirationJob;
	}

	app.use((error: unknown, _req: Request, res: Response, next: NextFunction) => {
		if (error instanceof SyntaxError && 'status' in error && error.status === 400) {
			res.status(400).json({ error: 'Malformed JSON body' });
			return;
		}
		if (error instanceof z.ZodError) {
			res.status(400).json({ error: 'Invalid request', details: z.flattenError(error).fieldErrors });
			return;
		}
		if (typeof error === 'object' && error !== null && 'type' in error && error.type === 'entity.too.large') {
			res.status(413).json({ error: 'Request body too large' });
			return;
		}
		next(error);
	});

	return app;
}
