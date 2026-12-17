import type { MfaMethod } from '../models/user';
import prisma from '../prismaClient';

export interface MfaSetupRecord {
	userId: number;
	method: MfaMethod;
	totpSecretEncrypted: string | null;
	codeHash: string | null;
	attempts: number;
	maxAttempts: number;
	expiresAt: Date;
	lastSentAt: Date | null;
	createdAt?: Date;
}

export interface MfaLoginChallengeRecord {
	id: string;
	userId: number;
	method: MfaMethod;
	codeHash: string | null;
	codeExpiresAt: Date | null;
	lastSentAt: Date | null;
	attempts: number;
	maxAttempts: number;
	expiresAt: Date;
	consumedAt: Date | null;
}

export interface AttemptFailureResult {
	attempts: number;
	maxAttempts: number;
	exhausted: boolean;
}

export type ResendUpdateResult = 'updated' | 'cooldown' | 'invalid';

export interface MfaRepository {
	upsertSetup(setup: MfaSetupRecord): Promise<void>;
	claimEmailSetup(setup: MfaSetupRecord, cooldownBefore: Date, now: Date): Promise<boolean>;
	findSetup(userId: number): Promise<MfaSetupRecord | null>;
	deleteSetup(userId: number): Promise<void>;
	deleteSetupIfMatch(input: {
		userId: number;
		method: MfaMethod;
		codeHash: string | null;
		lastSentAt: Date | null;
	}): Promise<void>;
	recordSetupFailure(userId: number, now: Date): Promise<AttemptFailureResult | null>;
	enableMfaFromSetup(input: {
		userId: number;
		method: MfaMethod;
		expectedTotpSecretEncrypted: string | null;
		expectedCodeHash: string | null;
		expectedLastSentAt: Date | null;
		expectedCreatedAt?: Date;
		totpSecretEncrypted: string | null;
		lastTotpStep: number | null;
		recoveryCodeHashes: string[];
		now: Date;
	}): Promise<boolean>;
	disableMfa(userId: number): Promise<void>;
	countUnusedRecoveryCodes(userId: number): Promise<number>;
	createLoginChallenge(challenge: MfaLoginChallengeRecord): Promise<void>;
	findLoginChallenge(challengeId: string): Promise<MfaLoginChallengeRecord | null>;
	deleteLoginChallenge(challengeId: string): Promise<void>;
	clearLoginChallengeCode(input: {
		challengeId: string;
		userId: number;
		expectedCodeHash: string;
	}): Promise<void>;
	updateLoginChallengeCode(input: {
		challengeId: string;
		userId: number;
		codeHash: string;
		codeExpiresAt: Date;
		lastSentAt: Date;
		cooldownBefore: Date;
		now: Date;
	}): Promise<ResendUpdateResult>;
	recordLoginFailure(
		challengeId: string,
		userId: number,
		now: Date,
	): Promise<AttemptFailureResult | null>;
	completeLoginChallenge(input: {
		challengeId: string;
		userId: number;
		now: Date;
		totpStep?: number;
		emailCodeHash?: string;
		recoveryCodeHash?: string;
	}): Promise<boolean>;
}

class AtomicClaimFailedError extends Error {}

export const prismaMfaRepository: MfaRepository = {
	async upsertSetup(setup) {
		const createdAt = setup.createdAt ?? new Date();
		await prisma.mfaSetup.upsert({
			where: { userId: setup.userId },
			create: {
				userId: setup.userId,
				method: setup.method,
				totpSecretEncrypted: setup.totpSecretEncrypted,
				codeHash: setup.codeHash,
				attempts: setup.attempts,
				maxAttempts: setup.maxAttempts,
				expiresAt: setup.expiresAt,
				lastSentAt: setup.lastSentAt,
				createdAt,
			},
			update: {
				method: setup.method,
				totpSecretEncrypted: setup.totpSecretEncrypted,
				codeHash: setup.codeHash,
				attempts: setup.attempts,
				maxAttempts: setup.maxAttempts,
				expiresAt: setup.expiresAt,
				lastSentAt: setup.lastSentAt,
				createdAt,
			},
		});
	},

	claimEmailSetup(setup, cooldownBefore, now) {
		return prisma.$transaction(async (tx) => {
			// Lock the user row to serialize concurrent email setup requests even when no MfaSetup row exists yet.
			const locked = await tx.$queryRaw<{ userId: number }[]>`
				SELECT "userId" FROM "User" WHERE "userId" = ${setup.userId} FOR UPDATE
			`;
			if (locked.length === 0) return false;
			const existing = await tx.mfaSetup.findUnique({
				where: { userId: setup.userId },
				select: { method: true, expiresAt: true, lastSentAt: true },
			});
			if (
				existing?.method === 'EMAIL' &&
				existing.expiresAt > now &&
				existing.lastSentAt &&
				existing.lastSentAt > cooldownBefore
			) {
				return false;
			}
			const createdAt = setup.createdAt ?? now;
			await tx.mfaSetup.upsert({
				where: { userId: setup.userId },
				create: {
					userId: setup.userId,
					method: setup.method,
					totpSecretEncrypted: setup.totpSecretEncrypted,
					codeHash: setup.codeHash,
					attempts: setup.attempts,
					maxAttempts: setup.maxAttempts,
					expiresAt: setup.expiresAt,
					lastSentAt: setup.lastSentAt,
					createdAt,
				},
				update: {
					method: setup.method,
					totpSecretEncrypted: setup.totpSecretEncrypted,
					codeHash: setup.codeHash,
					attempts: setup.attempts,
					maxAttempts: setup.maxAttempts,
					expiresAt: setup.expiresAt,
					lastSentAt: setup.lastSentAt,
					createdAt,
				},
			});
			return true;
		});
	},

	findSetup(userId) {
		return prisma.mfaSetup.findUnique({
			where: { userId },
			select: {
				userId: true,
				method: true,
				totpSecretEncrypted: true,
				codeHash: true,
				attempts: true,
				maxAttempts: true,
				expiresAt: true,
				lastSentAt: true,
				createdAt: true,
			},
		});
	},

	async deleteSetup(userId) {
		await prisma.mfaSetup.deleteMany({ where: { userId } });
	},

	async deleteSetupIfMatch({ userId, method, codeHash, lastSentAt }) {
		await prisma.mfaSetup.deleteMany({
			where: { userId, method, codeHash, lastSentAt },
		});
	},

	recordSetupFailure(userId, now) {
		return prisma.$transaction(async (tx) => {
			const existing = await tx.mfaSetup.findUnique({
				where: { userId },
				select: { attempts: true, maxAttempts: true, expiresAt: true },
			});
			if (!existing || existing.expiresAt <= now) {
				if (existing) await tx.mfaSetup.deleteMany({ where: { userId } });
				return null;
			}
			const nextAttempts = existing.attempts + 1;
			const exhausted = nextAttempts >= existing.maxAttempts;
			if (exhausted) {
				await tx.mfaSetup.deleteMany({ where: { userId } });
			} else {
				await tx.mfaSetup.update({
					where: { userId },
					data: { attempts: { increment: 1 } },
				});
			}
			return { attempts: nextAttempts, maxAttempts: existing.maxAttempts, exhausted };
		});
	},

	async enableMfaFromSetup({
		userId,
		method,
		expectedTotpSecretEncrypted,
		expectedCodeHash,
		expectedLastSentAt,
		expectedCreatedAt,
		totpSecretEncrypted,
		lastTotpStep,
		recoveryCodeHashes,
		now,
	}) {
		try {
			return await prisma.$transaction(async (tx) => {
				const setup = await tx.mfaSetup.findUnique({
					where: { userId },
					select: { attempts: true, maxAttempts: true, expiresAt: true, method: true },
				});
				if (
					!setup ||
					setup.method !== method ||
					setup.expiresAt <= now ||
					setup.attempts >= setup.maxAttempts
				) {
					return false;
				}
				const deleted = await tx.mfaSetup.deleteMany({
					where: {
						userId,
						method,
						totpSecretEncrypted: expectedTotpSecretEncrypted,
						codeHash: expectedCodeHash,
						lastSentAt: expectedLastSentAt,
						...(expectedCreatedAt ? { createdAt: expectedCreatedAt } : {}),
						expiresAt: { gt: now },
						attempts: { lt: setup.maxAttempts },
					},
				});
				if (deleted.count !== 1) return false;

				await tx.user.update({
					where: { userId },
					data: {
						mfaEnabled: true,
						mfaMethod: method,
						mfaTotpSecretEncrypted: totpSecretEncrypted,
						mfaLastTotpStep: lastTotpStep,
						mfaEnabledAt: now,
					},
				});
				await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
				await tx.mfaRecoveryCode.createMany({
					data: recoveryCodeHashes.map((codeHash) => ({ userId, codeHash })),
				});
				await tx.mfaLoginChallenge.deleteMany({ where: { userId } });
				return true;
			});
		} catch (error) {
			if (error instanceof AtomicClaimFailedError) return false;
			throw error;
		}
	},

	async disableMfa(userId) {
		await prisma.$transaction(async (tx) => {
			await tx.user.update({
				where: { userId },
				data: {
					mfaEnabled: false,
					mfaMethod: null,
					mfaTotpSecretEncrypted: null,
					mfaLastTotpStep: null,
					mfaEnabledAt: null,
				},
			});
			await tx.mfaSetup.deleteMany({ where: { userId } });
			await tx.mfaRecoveryCode.deleteMany({ where: { userId } });
			await tx.mfaLoginChallenge.deleteMany({ where: { userId } });
		});
	},

	countUnusedRecoveryCodes(userId) {
		return prisma.mfaRecoveryCode.count({
			where: { userId, usedAt: null },
		});
	},

	async createLoginChallenge(challenge) {
		const now = new Date();
		await prisma.$transaction([
			prisma.mfaLoginChallenge.deleteMany({
				where: {
					userId: challenge.userId,
					OR: [{ expiresAt: { lte: now } }, { consumedAt: { not: null } }],
				},
			}),
			prisma.mfaLoginChallenge.create({
				data: {
					id: challenge.id,
					userId: challenge.userId,
					method: challenge.method,
					codeHash: challenge.codeHash,
					codeExpiresAt: challenge.codeExpiresAt,
					lastSentAt: challenge.lastSentAt,
					attempts: challenge.attempts,
					maxAttempts: challenge.maxAttempts,
					expiresAt: challenge.expiresAt,
					consumedAt: challenge.consumedAt,
				},
			}),
		]);
	},

	findLoginChallenge(challengeId) {
		return prisma.mfaLoginChallenge.findUnique({
			where: { id: challengeId },
			select: {
				id: true,
				userId: true,
				method: true,
				codeHash: true,
				codeExpiresAt: true,
				lastSentAt: true,
				attempts: true,
				maxAttempts: true,
				expiresAt: true,
				consumedAt: true,
			},
		});
	},

	async deleteLoginChallenge(challengeId) {
		await prisma.mfaLoginChallenge.deleteMany({ where: { id: challengeId } });
	},

	async clearLoginChallengeCode({ challengeId, userId, expectedCodeHash }) {
		await prisma.mfaLoginChallenge.updateMany({
			where: {
				id: challengeId,
				userId,
				codeHash: expectedCodeHash,
				consumedAt: null,
			},
			data: { codeHash: null, codeExpiresAt: null, lastSentAt: null },
		});
	},

	async updateLoginChallengeCode({
		challengeId,
		userId,
		codeHash,
		codeExpiresAt,
		lastSentAt,
		cooldownBefore,
		now,
	}) {
		return prisma.$transaction(async (tx) => {
			const existing = await tx.mfaLoginChallenge.findUnique({
				where: { id: challengeId },
				select: {
					userId: true,
					method: true,
					consumedAt: true,
					expiresAt: true,
					attempts: true,
					maxAttempts: true,
				},
			});
			if (
				!existing ||
				existing.userId !== userId ||
				existing.method !== 'EMAIL' ||
				existing.consumedAt !== null ||
				existing.expiresAt <= now ||
				existing.attempts >= existing.maxAttempts
			) {
				return 'invalid';
			}
			const { count } = await tx.mfaLoginChallenge.updateMany({
				where: {
					id: challengeId,
					userId,
					method: 'EMAIL',
					consumedAt: null,
					expiresAt: { gt: now },
					attempts: { lt: existing.maxAttempts },
					OR: [{ lastSentAt: null }, { lastSentAt: { lte: cooldownBefore } }],
				},
				data: { codeHash, codeExpiresAt, lastSentAt },
			});
			if (count === 1) return 'updated';

			const current = await tx.mfaLoginChallenge.findUnique({
				where: { id: challengeId },
				select: {
					userId: true,
					method: true,
					consumedAt: true,
					expiresAt: true,
					attempts: true,
					maxAttempts: true,
				},
			});
			if (
				current &&
				current.userId === userId &&
				current.method === 'EMAIL' &&
				current.consumedAt === null &&
				current.expiresAt > now &&
				current.attempts < current.maxAttempts
			) {
				return 'cooldown';
			}
			return 'invalid';
		});
	},

	recordLoginFailure(challengeId, userId, now) {
		return prisma.$transaction(async (tx) => {
			const existing = await tx.mfaLoginChallenge.findUnique({
				where: { id: challengeId },
				select: { userId: true, attempts: true, maxAttempts: true, expiresAt: true, consumedAt: true },
			});
			if (
				!existing ||
				existing.userId !== userId ||
				existing.consumedAt !== null ||
				existing.expiresAt <= now
			) {
				return null;
			}
			const nextAttempts = existing.attempts + 1;
			const exhausted = nextAttempts >= existing.maxAttempts;
			await tx.mfaLoginChallenge.update({
				where: { id: challengeId },
				data: {
					attempts: { increment: 1 },
					...(exhausted ? { consumedAt: now } : {}),
				},
			});
			return { attempts: nextAttempts, maxAttempts: existing.maxAttempts, exhausted };
		});
	},

	async completeLoginChallenge({
		challengeId,
		userId,
		now,
		totpStep,
		emailCodeHash,
		recoveryCodeHash,
	}) {
		try {
			return await prisma.$transaction(async (tx) => {
				const existing = await tx.mfaLoginChallenge.findUnique({
					where: { id: challengeId },
					select: { maxAttempts: true },
				});
				if (!existing) return false;

				const claimed = await tx.mfaLoginChallenge.updateMany({
					where: {
						id: challengeId,
						userId,
						consumedAt: null,
						expiresAt: { gt: now },
						attempts: { lt: existing.maxAttempts },
						...(emailCodeHash !== undefined
							? {
									method: 'EMAIL',
									codeHash: emailCodeHash,
									codeExpiresAt: { gt: now },
								}
							: {}),
					},
					data: { consumedAt: now },
				});
				if (claimed.count !== 1) return false;

				if (totpStep !== undefined) {
					const updatedUser = await tx.user.updateMany({
						where: {
							userId,
							mfaEnabled: true,
							OR: [{ mfaLastTotpStep: null }, { mfaLastTotpStep: { lt: totpStep } }],
						},
						data: { mfaLastTotpStep: totpStep },
					});
					if (updatedUser.count !== 1) {
						throw new AtomicClaimFailedError('TOTP code already used');
					}
				}

				if (recoveryCodeHash !== undefined) {
					const usedRecovery = await tx.mfaRecoveryCode.updateMany({
						where: {
							userId,
							codeHash: recoveryCodeHash,
							usedAt: null,
						},
						data: { usedAt: now },
					});
					if (usedRecovery.count !== 1) {
						throw new AtomicClaimFailedError('Recovery code invalid or already used');
					}
				}

				return true;
			});
		} catch (error) {
			if (error instanceof AtomicClaimFailedError) return false;
			throw error;
		}
	},
};
