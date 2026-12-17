import { randomUUID } from 'node:crypto';
import argon2 from 'argon2';
import type { MfaMethod, User } from '../models/user';
import type { MfaRepository } from '../repositories/mfaRepository';
import type { UserRepository } from '../repositories/userRepository';
import {
	buildOtpAuthUri,
	decryptMfaSecret,
	encryptMfaSecret,
	generateEmailOtpCode,
	generateRecoveryCodes,
	generateTotpSecret,
	hashesMatch,
	hashMfaCode,
	normalizeRecoveryCode,
	resolveMfaSecret,
	verifyTotpCode,
} from './mfaCrypto';
import type { MfaEmailDelivery } from './mfaEmailDelivery';
import { MFA_PENDING_TOKEN_TTL_SECONDS, type TokenService } from './tokenService';

export const EMAIL_OTP_TTL_MS = 10 * 60 * 1000;
export const TOTP_SETUP_TTL_MS = 15 * 60 * 1000;
export const MFA_CHALLENGE_TTL_MS = MFA_PENDING_TOKEN_TTL_SECONDS * 1000;
export const EMAIL_RESEND_COOLDOWN_MS = 60 * 1000;
export const MFA_MAX_ATTEMPTS = 5;

export class MfaUnavailableError extends Error {
	constructor(message = 'Email verification is temporarily unavailable.') {
		super(message);
		this.name = 'MfaUnavailableError';
	}
}

export class MfaAlreadyEnabledError extends Error {
	constructor() {
		super('Multi-factor authentication is already enabled. Disable it before setting up a new method.');
		this.name = 'MfaAlreadyEnabledError';
	}
}

export class MfaNotEnabledError extends Error {
	constructor() {
		super('Multi-factor authentication is not enabled on this account.');
		this.name = 'MfaNotEnabledError';
	}
}

export class MfaSetupInvalidError extends Error {
	constructor(
		message: string,
		readonly setupExpired = false,
	) {
		super(message);
		this.name = 'MfaSetupInvalidError';
	}
}

export class MfaChallengeError extends Error {
	constructor(
		message: string,
		readonly challengeExpired = false,
	) {
		super(message);
		this.name = 'MfaChallengeError';
	}
}

export class MfaResendCooldownError extends Error {
	constructor() {
		super('Please wait a moment before requesting another verification code.');
		this.name = 'MfaResendCooldownError';
	}
}

export class MfaInvalidPasswordError extends Error {
	constructor() {
		super('Current password is incorrect.');
		this.name = 'MfaInvalidPasswordError';
	}
}

export interface MfaStatus {
	enabled: boolean;
	method: MfaMethod | null;
	recoveryCodesRemaining: number;
	emailDeliveryAvailable: boolean;
}

export interface TotpSetupStartResult {
	method: 'TOTP';
	secret: string;
	otpauthUrl: string;
	expiresIn: number;
}

export interface EmailSetupStartResult {
	method: 'EMAIL';
	expiresIn: number;
}

export interface MfaLoginChallengeResult {
	method: MfaMethod;
	challengeToken: string;
	expiresIn: number;
	deliveryUnavailable?: boolean;
}

export class MfaService {
	private readonly secret: string;

	constructor(
		private readonly mfaRepository: MfaRepository,
		private readonly users: UserRepository,
		private readonly tokens: TokenService,
		private readonly deliverEmail: MfaEmailDelivery | undefined,
		private readonly now: () => number = () => Date.now(),
		secretOverride?: string,
	) {
		this.secret = resolveMfaSecret(secretOverride);
	}

	async getStatus(user: User): Promise<MfaStatus> {
		const enabled = Boolean(user.mfaEnabled && user.mfaMethod);
		const recoveryCodesRemaining = enabled
			? await this.mfaRepository.countUnusedRecoveryCodes(user.userId)
			: 0;
		return {
			enabled,
			method: enabled ? (user.mfaMethod ?? null) : null,
			recoveryCodesRemaining,
			emailDeliveryAvailable: Boolean(this.deliverEmail),
		};
	}

	async startTotpSetup(user: User): Promise<TotpSetupStartResult> {
		if (user.mfaEnabled) {
			throw new MfaAlreadyEnabledError();
		}
		const nowMs = this.now();
		const totpSecret = generateTotpSecret();
		const encrypted = encryptMfaSecret(totpSecret, this.secret);
		const expiresAt = new Date(nowMs + TOTP_SETUP_TTL_MS);

		await this.mfaRepository.upsertSetup({
			userId: user.userId,
			method: 'TOTP',
			totpSecretEncrypted: encrypted,
			codeHash: null,
			attempts: 0,
			maxAttempts: MFA_MAX_ATTEMPTS,
			expiresAt,
			lastSentAt: null,
			createdAt: new Date(nowMs),
		});

		return {
			method: 'TOTP',
			secret: totpSecret,
			otpauthUrl: buildOtpAuthUri(user.email, totpSecret),
			expiresIn: Math.floor(TOTP_SETUP_TTL_MS / 1000),
		};
	}

	async startEmailSetup(user: User): Promise<EmailSetupStartResult> {
		if (user.mfaEnabled) {
			throw new MfaAlreadyEnabledError();
		}
		if (!this.deliverEmail) {
			throw new MfaUnavailableError();
		}
		const nowMs = this.now();
		const nowDate = new Date(nowMs);
		const cooldownBefore = new Date(nowMs - EMAIL_RESEND_COOLDOWN_MS);

		const code = generateEmailOtpCode();
		const codeHash = hashMfaCode(`setup:${user.userId}`, code, this.secret);
		const expiresAt = new Date(nowMs + EMAIL_OTP_TTL_MS);

		const claimed = await this.mfaRepository.claimEmailSetup(
			{
				userId: user.userId,
				method: 'EMAIL',
				totpSecretEncrypted: null,
				codeHash,
				attempts: 0,
				maxAttempts: MFA_MAX_ATTEMPTS,
				expiresAt,
				lastSentAt: nowDate,
				createdAt: nowDate,
			},
			cooldownBefore,
			nowDate,
		);
		if (!claimed) {
			throw new MfaResendCooldownError();
		}

		try {
			await this.deliverEmail({
				email: user.email,
				code,
				purpose: 'setup',
				expiresMinutes: Math.round(EMAIL_OTP_TTL_MS / 60_000),
			});
		} catch (error) {
			await this.mfaRepository.deleteSetupIfMatch({
				userId: user.userId,
				method: 'EMAIL',
				codeHash,
				lastSentAt: nowDate,
			});
			throw error;
		}

		return {
			method: 'EMAIL',
			expiresIn: Math.floor(EMAIL_OTP_TTL_MS / 1000),
		};
	}

	async verifySetup(
		user: User,
		code: string,
	): Promise<{ method: MfaMethod; recoveryCodes: string[] }> {
		if (user.mfaEnabled) {
			throw new MfaAlreadyEnabledError();
		}
		const nowMs = this.now();
		const nowDate = new Date(nowMs);
		const setup = await this.mfaRepository.findSetup(user.userId);
		if (!setup || setup.expiresAt.getTime() <= nowMs || setup.attempts >= setup.maxAttempts) {
			if (setup) await this.mfaRepository.deleteSetup(user.userId);
			throw new MfaSetupInvalidError(
				'Your MFA setup session has expired. Please start setup again.',
				true,
			);
		}

		let matchedTotpStep: number | null = null;
		let matched = false;

		if (setup.method === 'TOTP') {
			if (setup.totpSecretEncrypted) {
				const decrypted = decryptMfaSecret(setup.totpSecretEncrypted, this.secret);
				const step = verifyTotpCode(decrypted, code, nowMs, null);
				if (step !== null) {
					matched = true;
					matchedTotpStep = step;
				}
			}
		} else if (setup.method === 'EMAIL') {
			if (setup.codeHash && /^\d{6}$/.test(code.trim())) {
				const candidateHash = hashMfaCode(`setup:${user.userId}`, code.trim(), this.secret);
				matched = hashesMatch(setup.codeHash, candidateHash);
			}
		}

		if (!matched) {
			const failure = await this.mfaRepository.recordSetupFailure(user.userId, nowDate);
			if (!failure || failure.exhausted) {
				throw new MfaSetupInvalidError(
					'Too many invalid verification attempts. Please start MFA setup again.',
					true,
				);
			}
			throw new MfaSetupInvalidError('Invalid verification code. Please try again.', false);
		}

		const recoveryCodes = generateRecoveryCodes();
		const recoveryCodeHashes = recoveryCodes.map((raw) => {
			const normalized = normalizeRecoveryCode(raw);
			if (!normalized) throw new Error('Generated invalid recovery code');
			return hashMfaCode(`recovery:${user.userId}`, normalized, this.secret);
		});

		const enabled = await this.mfaRepository.enableMfaFromSetup({
			userId: user.userId,
			method: setup.method,
			expectedTotpSecretEncrypted: setup.totpSecretEncrypted,
			expectedCodeHash: setup.codeHash,
			expectedLastSentAt: setup.lastSentAt,
			...(setup.createdAt ? { expectedCreatedAt: setup.createdAt } : {}),
			totpSecretEncrypted: setup.method === 'TOTP' ? setup.totpSecretEncrypted : null,
			lastTotpStep: matchedTotpStep,
			recoveryCodeHashes,
			now: nowDate,
		});
		if (!enabled) {
			throw new MfaSetupInvalidError(
				'Your MFA setup session was replaced or has expired. Please start setup again.',
				true,
			);
		}

		return { method: setup.method, recoveryCodes };
	}

	async cancelSetup(userId: number): Promise<void> {
		await this.mfaRepository.deleteSetup(userId);
	}

	async disableMfa(user: User, password: string): Promise<void> {
		if (!user.mfaEnabled) {
			throw new MfaNotEnabledError();
		}
		let passwordMatches = false;
		try {
			passwordMatches = await argon2.verify(user.passwordHash, password);
		} catch {
			passwordMatches = false;
		}
		if (!passwordMatches) {
			throw new MfaInvalidPasswordError();
		}
		await this.mfaRepository.disableMfa(user.userId);
	}

	async createLoginChallenge(user: User): Promise<MfaLoginChallengeResult> {
		if (!user.mfaEnabled || !user.mfaMethod) {
			throw new Error('Cannot create MFA login challenge for an account without MFA');
		}
		const method = user.mfaMethod;
		const nowMs = this.now();
		const nowDate = new Date(nowMs);
		const challengeId = randomUUID();
		const expiresAt = new Date(nowMs + MFA_CHALLENGE_TTL_MS);

		let emailCode: string | undefined;
		let codeHash: string | null = null;
		let codeExpiresAt: Date | null = null;
		let lastSentAt: Date | null = null;
		let deliveryUnavailable = false;

		if (method === 'EMAIL') {
			if (this.deliverEmail) {
				emailCode = generateEmailOtpCode();
				codeHash = hashMfaCode(`login:${user.userId}:${challengeId}`, emailCode, this.secret);
				codeExpiresAt = new Date(nowMs + EMAIL_OTP_TTL_MS);
				lastSentAt = nowDate;
			} else {
				deliveryUnavailable = true;
			}
		}

		await this.mfaRepository.createLoginChallenge({
			id: challengeId,
			userId: user.userId,
			method,
			codeHash,
			codeExpiresAt,
			lastSentAt,
			attempts: 0,
			maxAttempts: MFA_MAX_ATTEMPTS,
			expiresAt,
			consumedAt: null,
		});

		if (method === 'EMAIL' && emailCode && codeHash && this.deliverEmail) {
			try {
				await this.deliverEmail({
					email: user.email,
					code: emailCode,
					purpose: 'login',
					expiresMinutes: Math.round(EMAIL_OTP_TTL_MS / 60_000),
				});
			} catch (error) {
				console.error('MFA login email delivery failed; falling back to recovery-only challenge', error);
				// Clear the email OTP while keeping the pending challenge open so recovery codes still work during an outage.
				await this.mfaRepository.clearLoginChallengeCode({
					challengeId,
					userId: user.userId,
					expectedCodeHash: codeHash,
				});
				deliveryUnavailable = true;
			}
		}

		const challengeToken = await this.tokens.signMfaPendingToken(
			{ userId: user.userId, challengeId, method },
			expiresAt,
			nowMs,
		);

		return {
			method,
			challengeToken,
			expiresIn: MFA_PENDING_TOKEN_TTL_SECONDS,
			...(deliveryUnavailable ? { deliveryUnavailable: true } : {}),
		};
	}

	async resendLoginCode(challengeToken: string): Promise<void> {
		const nowMs = this.now();
		const payload = await this.tokens.verifyMfaPendingToken(challengeToken, nowMs);
		if (!payload) {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}
		const user = await this.users.findById(payload.userId);
		if (!user || user.status === 'SUSPENDED' || !user.mfaEnabled || user.mfaMethod !== 'EMAIL') {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}
		if (!this.deliverEmail) {
			throw new MfaUnavailableError();
		}

		const code = generateEmailOtpCode();
		const codeHash = hashMfaCode(`login:${user.userId}:${payload.challengeId}`, code, this.secret);
		const nowDate = new Date(nowMs);
		const cooldownBefore = new Date(nowMs - EMAIL_RESEND_COOLDOWN_MS);
		const result = await this.mfaRepository.updateLoginChallengeCode({
			challengeId: payload.challengeId,
			userId: user.userId,
			codeHash,
			codeExpiresAt: new Date(nowMs + EMAIL_OTP_TTL_MS),
			lastSentAt: nowDate,
			cooldownBefore,
			now: nowDate,
		});
		if (result === 'cooldown') {
			throw new MfaResendCooldownError();
		}
		if (result === 'invalid') {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}

		try {
			await this.deliverEmail({
				email: user.email,
				code,
				purpose: 'login',
				expiresMinutes: Math.round(EMAIL_OTP_TTL_MS / 60_000),
			});
		} catch (error) {
			console.error('MFA login email resend failed', error);
			await this.mfaRepository.clearLoginChallengeCode({
				challengeId: payload.challengeId,
				userId: user.userId,
				expectedCodeHash: codeHash,
			});
			throw new MfaUnavailableError();
		}
	}

	async verifyLoginChallenge(
		challengeToken: string,
		rawCode: string,
	): Promise<{ user: User; usedRecoveryCode: boolean }> {
		const nowMs = this.now();
		const nowDate = new Date(nowMs);
		const payload = await this.tokens.verifyMfaPendingToken(challengeToken, nowMs);
		if (!payload) {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}

		const challenge = await this.mfaRepository.findLoginChallenge(payload.challengeId);
		if (
			!challenge ||
			challenge.userId !== payload.userId ||
			challenge.consumedAt !== null ||
			challenge.expiresAt.getTime() <= nowMs ||
			challenge.attempts >= challenge.maxAttempts
		) {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}

		const user = await this.users.findById(payload.userId);
		if (
			!user ||
			user.status === 'SUSPENDED' ||
			!user.mfaEnabled ||
			user.mfaMethod !== challenge.method
		) {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}

		const trimmed = rawCode.trim();
		let primaryMatched = false;
		let matchedTotpStep: number | undefined;
		let matchedEmailCodeHash: string | undefined;

		if (challenge.method === 'TOTP') {
			if (user.mfaTotpSecretEncrypted && /^\d{6}$/.test(trimmed)) {
				const decrypted = decryptMfaSecret(user.mfaTotpSecretEncrypted, this.secret);
				const step = verifyTotpCode(decrypted, trimmed, nowMs, user.mfaLastTotpStep ?? null);
				if (step !== null) {
					primaryMatched = true;
					matchedTotpStep = step;
				}
			}
		} else if (challenge.method === 'EMAIL') {
			if (
				challenge.codeHash &&
				challenge.codeExpiresAt &&
				challenge.codeExpiresAt.getTime() > nowMs &&
				/^\d{6}$/.test(trimmed)
			) {
				const candidateHash = hashMfaCode(
					`login:${user.userId}:${challenge.id}`,
					trimmed,
					this.secret,
				);
				if (hashesMatch(challenge.codeHash, candidateHash)) {
					primaryMatched = true;
					matchedEmailCodeHash = challenge.codeHash;
				}
			}
		}

		if (primaryMatched) {
			const completed = await this.mfaRepository.completeLoginChallenge({
				challengeId: challenge.id,
				userId: user.userId,
				now: nowDate,
				...(matchedTotpStep !== undefined ? { totpStep: matchedTotpStep } : {}),
				...(matchedEmailCodeHash !== undefined
					? { emailCodeHash: matchedEmailCodeHash }
					: {}),
			});
			if (completed) {
				return { user, usedRecoveryCode: false };
			}
		}

		const normalizedRecovery = normalizeRecoveryCode(rawCode);
		if (!primaryMatched && normalizedRecovery) {
			const recoveryCodeHash = hashMfaCode(
				`recovery:${user.userId}`,
				normalizedRecovery,
				this.secret,
			);
			const completed = await this.mfaRepository.completeLoginChallenge({
				challengeId: challenge.id,
				userId: user.userId,
				now: nowDate,
				recoveryCodeHash,
			});
			if (completed) {
				return { user, usedRecoveryCode: true };
			}
		}

		const failure = await this.mfaRepository.recordLoginFailure(
			challenge.id,
			user.userId,
			nowDate,
		);
		if (!failure) {
			throw new MfaChallengeError(
				'Your verification session has expired. Please log in again.',
				true,
			);
		}
		if (failure.exhausted) {
			throw new MfaChallengeError(
				'Too many invalid verification attempts. Please log in again.',
				true,
			);
		}
		throw new MfaChallengeError('Invalid verification code. Please try again.', false);
	}
}
