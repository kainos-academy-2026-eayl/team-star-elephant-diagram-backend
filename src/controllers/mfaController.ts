import { Router, type Request, type Response } from 'express';
import type { Options as RateLimitOptions } from 'express-rate-limit';
import { z } from 'zod';
import { createAuthRateLimiter } from '../middleware/authRateLimiter';
import type { User } from '../models/user';
import type { AuthSessionService } from '../services/authSessionService';
import {
	MfaAlreadyEnabledError,
	MfaChallengeError,
	MfaInvalidPasswordError,
	MfaNotEnabledError,
	MfaResendCooldownError,
	MfaSetupInvalidError,
	MfaUnavailableError,
	type MfaService,
} from '../services/mfaService';
import type { TokenService } from '../services/tokenService';
import type { UserService } from '../services/userService';
import {
	mfaDisableSchema,
	mfaLoginResendSchema,
	mfaLoginVerifySchema,
	mfaSetupVerifySchema,
} from '../validators/mfaSchema';
import { sendTokens } from './authController';

function sendValidationError(res: Response, message: string, error: z.ZodError): void {
	const { fieldErrors, formErrors } = z.flattenError(error);
	res.status(400).json({
		error: message,
		details: fieldErrors,
		...(formErrors.length > 0 ? { formErrors } : {}),
	});
}

async function authenticateCustomer(
	req: Request,
	res: Response,
	tokens: TokenService,
	users: UserService,
): Promise<User | null> {
	const header = req.get('authorization') ?? '';
	const payload = header.startsWith('Bearer ')
		? await tokens.verifyCustomerAccessToken(header.slice(7))
		: null;
	if (!payload || typeof payload.userId !== 'number') {
		res.status(401).json({ error: 'Authentication required' });
		return null;
	}
	const user = await users.findById(payload.userId);
	if (!user) {
		res.status(401).json({ error: 'Authentication required' });
		return null;
	}
	return user;
}

export function mfaController(
	mfaService: MfaService,
	userService: UserService,
	sessions: AuthSessionService,
	tokens: TokenService,
	rateLimitOptions: Partial<RateLimitOptions> = {},
): Router {
	const router = Router();
	const loginVerifyLimiter = createAuthRateLimiter(rateLimitOptions);
	const loginResendLimiter = createAuthRateLimiter(rateLimitOptions);
	const profileMfaLimiter = createAuthRateLimiter(rateLimitOptions);

	router.use(['/login/mfa', '/profile/mfa'], (_req, res, next) => {
		res.set('Cache-Control', 'no-store');
		next();
	});

	router.post('/login/mfa/verify', loginVerifyLimiter, async (req, res) => {
		const validation = mfaLoginVerifySchema.safeParse(req.body);
		if (!validation.success) {
			sendValidationError(res, 'Invalid verification details', validation.error);
			return;
		}
		try {
			const { user, usedRecoveryCode } = await mfaService.verifyLoginChallenge(
				validation.data.challengeToken,
				validation.data.code,
			);
			const credentials = await sessions.create({
				kind: 'customer',
				userId: user.userId,
				email: user.email,
			});
			res.status(200).json({
				status: 'Success',
				...sendTokens(res, credentials),
				token: credentials.accessToken,
				...(usedRecoveryCode ? { recoveryCodeUsed: true } : {}),
			});
		} catch (error) {
			if (error instanceof MfaChallengeError) {
				res.status(401).json({
					error: error.message,
					challengeExpired: error.challengeExpired,
				});
				return;
			}
			console.error('MFA login verification failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/login/mfa/resend', loginResendLimiter, async (req, res) => {
		const validation = mfaLoginResendSchema.safeParse(req.body);
		if (!validation.success) {
			sendValidationError(res, 'Invalid verification request', validation.error);
			return;
		}
		try {
			await mfaService.resendLoginCode(validation.data.challengeToken);
			res.status(200).json({ status: 'sent' });
		} catch (error) {
			if (error instanceof MfaChallengeError) {
				res.status(401).json({
					error: error.message,
					challengeExpired: error.challengeExpired,
				});
				return;
			}
			if (error instanceof MfaResendCooldownError) {
				res.status(429).json({ error: error.message });
				return;
			}
			if (error instanceof MfaUnavailableError) {
				res.status(503).json({ error: error.message });
				return;
			}
			console.error('MFA login resend failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.get('/profile/mfa', async (req, res) => {
		try {
			const user = await authenticateCustomer(req, res, tokens, userService);
			if (!user) return;
			res.status(200).json(await mfaService.getStatus(user));
		} catch (error) {
			console.error('MFA status lookup failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/profile/mfa/setup/totp', profileMfaLimiter, async (req, res) => {
		try {
			const user = await authenticateCustomer(req, res, tokens, userService);
			if (!user) return;
			const setup = await mfaService.startTotpSetup(user);
			res.status(200).json(setup);
		} catch (error) {
			if (error instanceof MfaAlreadyEnabledError) {
				res.status(409).json({ error: error.message });
				return;
			}
			console.error('TOTP MFA setup failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/profile/mfa/setup/email', profileMfaLimiter, async (req, res) => {
		try {
			const user = await authenticateCustomer(req, res, tokens, userService);
			if (!user) return;
			const setup = await mfaService.startEmailSetup(user);
			res.status(200).json(setup);
		} catch (error) {
			if (error instanceof MfaAlreadyEnabledError) {
				res.status(409).json({ error: error.message });
				return;
			}
			if (error instanceof MfaResendCooldownError) {
				res.status(429).json({ error: error.message });
				return;
			}
			if (error instanceof MfaUnavailableError) {
				res.status(503).json({ error: error.message });
				return;
			}
			console.error('Email MFA setup failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/profile/mfa/setup/verify', profileMfaLimiter, async (req, res) => {
		const user = await authenticateCustomer(req, res, tokens, userService);
		if (!user) return;

		const validation = mfaSetupVerifySchema.safeParse(req.body);
		if (!validation.success) {
			sendValidationError(res, 'Invalid verification code', validation.error);
			return;
		}
		try {
			const result = await mfaService.verifySetup(user, validation.data.code);
			res.status(200).json({ status: 'enabled', ...result });
		} catch (error) {
			if (error instanceof MfaAlreadyEnabledError) {
				res.status(409).json({ error: error.message });
				return;
			}
			if (error instanceof MfaSetupInvalidError) {
				res.status(400).json({
					error: error.message,
					setupExpired: error.setupExpired,
				});
				return;
			}
			console.error('MFA setup verification failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/profile/mfa/setup/cancel', profileMfaLimiter, async (req, res) => {
		try {
			const user = await authenticateCustomer(req, res, tokens, userService);
			if (!user) return;
			await mfaService.cancelSetup(user.userId);
			res.status(200).json({ status: 'cancelled' });
		} catch (error) {
			console.error('MFA setup cancellation failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	router.post('/profile/mfa/disable', profileMfaLimiter, async (req, res) => {
		const user = await authenticateCustomer(req, res, tokens, userService);
		if (!user) return;

		const validation = mfaDisableSchema.safeParse(req.body);
		if (!validation.success) {
			sendValidationError(res, 'Invalid request details', validation.error);
			return;
		}
		try {
			await mfaService.disableMfa(user, validation.data.password);
			res.status(200).json({ status: 'disabled' });
		} catch (error) {
			if (error instanceof MfaInvalidPasswordError || error instanceof MfaNotEnabledError) {
				res.status(400).json({ error: error.message });
				return;
			}
			console.error('MFA disable failed', error);
			res.status(500).json({ error: 'Internal server error' });
		}
	});

	return router;
}
