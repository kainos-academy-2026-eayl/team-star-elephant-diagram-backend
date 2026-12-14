import { rateLimit, type Options } from 'express-rate-limit';
import { rateLimitMax } from './authRateLimiter';

export const REQUEST_RATE_LIMIT_OPTIONS = {
	windowMs: 15 * 60 * 1000,
	limit: 100,
	standardHeaders: true,
	legacyHeaders: false,
	message: { error: 'Too many requests, please try again later' },
} as const satisfies Partial<Options>;

function positiveIntegerEnv(name: string, fallback: number): number {
	const value = process.env[name];
	if (value === undefined) return fallback;

	const parsed = Number(value);
	if (!Number.isSafeInteger(parsed) || parsed < 1) {
		throw new Error(`${name} must be a positive integer`);
	}
	return parsed;
}

export function createRequestRateLimiter(overrides: Partial<Options> = {}) {
	const windowMs = positiveIntegerEnv('REQUEST_RATE_LIMIT_WINDOW_MS', REQUEST_RATE_LIMIT_OPTIONS.windowMs);
	if (overrides.store === undefined && (overrides.windowMs ?? windowMs) > 2_147_483_647) {
		throw new Error('REQUEST_RATE_LIMIT_WINDOW_MS must not exceed 2147483647 with the default memory store');
	}
	return rateLimit({
		...REQUEST_RATE_LIMIT_OPTIONS,
		limit: rateLimitMax(positiveIntegerEnv('REQUEST_RATE_LIMIT_MAX', REQUEST_RATE_LIMIT_OPTIONS.limit)),
		windowMs,
		...overrides,
	});
}
