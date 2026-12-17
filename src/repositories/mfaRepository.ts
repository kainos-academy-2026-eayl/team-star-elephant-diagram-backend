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

export interface MfaRepository {
	upsertSetup(setup: MfaSetupRecord): Promise<void>;
	findSetup(userId: number): Promise<MfaSetupRecord | null>;
	deleteSetup(userId: number): Promise<void>;
	recordSetupFailure(userId: number, now: Date): Promise<AttemptFailureResult | null>;
	enableMfaFromSetup(input: {
		userId: number;
		method: MfaMethod;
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
	updateLoginChallengeCode(input: {
		challengeId: string;
		userId: number;
		codeHash: string;
		codeExpiresAt: Date;
		lastSentAt: Date;
		now: Date;
	}): Promise<boolean>;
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
		recoveryCodeHash?: string;
	}): Promise<boolean>;
}

class AtomicClaimFailedError extends Error {}

export const prismaMfaRepository: MfaRepository = {
	async upsertSetup(setup) {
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
			},
			update: {
				method: setup.method,
				totpSecretEncrypted: setup.totpSecretEncrypted,
				codeHash: setup.codeHash,
				attempts: setup.attempts,
				maxAttempts: setup.maxAttempts,
				expiresAt: setup.expiresAt,
				lastSentAt: setup.lastSentAt,
				createdAt: new Date(),
			},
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
			},
		});
	},

	async deleteSetup(userId) {
		await prisma.mfaSetup.deleteMany({ where: { userId } });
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

	async updateLoginChallengeCode({
		challengeId,
		userId,
		codeHash,
		codeExpiresAt,
		lastSentAt,
		now,
	}) {
		const existing = await prisma.mfaLoginChallenge.findUnique({
			where: { id: challengeId },
			select: { maxAttempts: true },
		});
		if (!existing) return false;
		const { count } = await prisma.mfaLoginChallenge.updateMany({
			where: {
				id: challengeId,
				userId,
				method: 'EMAIL',
				consumedAt: null,
				expiresAt: { gt: now },
				attempts: { lt: existing.maxAttempts },
			},
			data: { codeHash, codeExpiresAt, lastSentAt },
		});
		return count === 1;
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

	async completeLoginChallenge({ challengeId, userId, now, totpStep, recoveryCodeHash }) {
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
