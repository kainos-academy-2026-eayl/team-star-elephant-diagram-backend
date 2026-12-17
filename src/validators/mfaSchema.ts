import { z } from 'zod';

export const mfaSetupVerifySchema = z
	.object({
		code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit verification code'),
	})
	.strict();

export const mfaLoginVerifySchema = z
	.object({
		challengeToken: z.string().min(1).max(2048),
		code: z.string().trim().min(6, 'Enter your verification or recovery code').max(32),
	})
	.strict();

export const mfaLoginResendSchema = z
	.object({
		challengeToken: z.string().min(1).max(2048),
	})
	.strict();

export const mfaDisableSchema = z
	.object({
		password: z.string().min(1, 'Current password is required').max(128),
	})
	.strict();
