import { z } from 'zod';

export const adminSsoStartSchema = z
	.object({
		redirectUri: z.string().trim().min(1).max(512),
		returnTo: z.string().max(200).optional(),
	})
	.strict();

export const adminSsoExchangeSchema = z
	.object({
		code: z.string().trim().min(1).max(4096),
		state: z.string().trim().min(1).max(512),
		stateToken: z.string().trim().min(1).max(4096),
	})
	.strict();
