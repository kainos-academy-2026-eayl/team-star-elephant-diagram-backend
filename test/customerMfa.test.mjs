import assert from 'node:assert/strict';
import { once } from 'node:events';
import { afterEach, beforeEach, test } from 'node:test';
import { createApp } from '../src/app.ts';
import {
	currentTotpStep,
	generateTotpCode,
	resolveMfaSecret,
} from '../src/services/mfaCrypto.ts';
import { createMfaEmailDelivery } from '../src/services/mfaEmailDelivery.ts';
import {
	EMAIL_RESEND_COOLDOWN_MS,
	MFA_CHALLENGE_TTL_MS,
} from '../src/services/mfaService.ts';
import { memoryRefreshSessions } from './helpers/refreshSessions.mjs';
import './helpers/authEnvironment.mjs';

process.env.JWT_SECRET = 'test-secret-key-at-least-32-characters-long-for-security';

function createMemoryMfaStore(usersMap) {
	const setups = new Map();
	const challenges = new Map();
	const recoveryCodes = new Map(); // userId -> Array<{ codeHash, usedAt }>

	return {
		setups,
		challenges,
		recoveryCodes,
		repository: {
			async upsertSetup(setup) {
				setups.set(setup.userId, { ...setup });
			},
			async claimEmailSetup(setup, cooldownBefore, now) {
				const existing = setups.get(setup.userId);
				if (
					existing?.method === 'EMAIL' &&
					existing.expiresAt > now &&
					existing.lastSentAt &&
					existing.lastSentAt > cooldownBefore
				) {
					return false;
				}
				setups.set(setup.userId, { ...setup });
				return true;
			},
			async findSetup(userId) {
				const row = setups.get(userId);
				return row ? { ...row } : null;
			},
			async deleteSetup(userId) {
				setups.delete(userId);
			},
			async deleteSetupIfMatch({ userId, method, codeHash, lastSentAt }) {
				const row = setups.get(userId);
				if (
					row &&
					row.method === method &&
					row.codeHash === codeHash &&
					(row.lastSentAt?.getTime() ?? null) === (lastSentAt?.getTime() ?? null)
				) {
					setups.delete(userId);
				}
			},
			async recordSetupFailure(userId, now) {
				const row = setups.get(userId);
				if (!row || row.expiresAt <= now) {
					setups.delete(userId);
					return null;
				}
				row.attempts += 1;
				const exhausted = row.attempts >= row.maxAttempts;
				if (exhausted) setups.delete(userId);
				return { attempts: row.attempts, maxAttempts: row.maxAttempts, exhausted };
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
				const setup = setups.get(userId);
				if (
					!setup ||
					setup.method !== method ||
					setup.totpSecretEncrypted !== expectedTotpSecretEncrypted ||
					setup.codeHash !== expectedCodeHash ||
					(setup.lastSentAt?.getTime() ?? null) !==
						(expectedLastSentAt?.getTime() ?? null) ||
					(expectedCreatedAt &&
						setup.createdAt?.getTime() !== expectedCreatedAt.getTime()) ||
					setup.expiresAt <= now ||
					setup.attempts >= setup.maxAttempts
				) {
					return false;
				}
				setups.delete(userId);
				const user = usersMap.get(userId);
				if (!user) return false;
				Object.assign(user, {
					mfaEnabled: true,
					mfaMethod: method,
					mfaTotpSecretEncrypted: totpSecretEncrypted,
					mfaLastTotpStep: lastTotpStep,
					mfaEnabledAt: now,
				});
				recoveryCodes.set(
					userId,
					recoveryCodeHashes.map((codeHash) => ({ codeHash, usedAt: null })),
				);
				for (const [id, ch] of challenges) {
					if (ch.userId === userId) challenges.delete(id);
				}
				return true;
			},
			async disableMfa(userId) {
				const user = usersMap.get(userId);
				if (user) {
					Object.assign(user, {
						mfaEnabled: false,
						mfaMethod: null,
						mfaTotpSecretEncrypted: null,
						mfaLastTotpStep: null,
						mfaEnabledAt: null,
					});
				}
				setups.delete(userId);
				recoveryCodes.delete(userId);
				for (const [id, ch] of challenges) {
					if (ch.userId === userId) challenges.delete(id);
				}
			},
			async countUnusedRecoveryCodes(userId) {
				return (recoveryCodes.get(userId) ?? []).filter((r) => r.usedAt === null).length;
			},
			async createLoginChallenge(challenge) {
				challenges.set(challenge.id, { ...challenge });
			},
			async findLoginChallenge(challengeId) {
				const ch = challenges.get(challengeId);
				return ch ? { ...ch } : null;
			},
			async deleteLoginChallenge(challengeId) {
				challenges.delete(challengeId);
			},
			async clearLoginChallengeCode({ challengeId, userId, expectedCodeHash }) {
				const ch = challenges.get(challengeId);
				if (
					ch &&
					ch.userId === userId &&
					ch.codeHash === expectedCodeHash &&
					ch.consumedAt === null
				) {
					Object.assign(ch, { codeHash: null, codeExpiresAt: null, lastSentAt: null });
				}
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
				const ch = challenges.get(challengeId);
				if (
					!ch ||
					ch.userId !== userId ||
					ch.method !== 'EMAIL' ||
					ch.consumedAt !== null ||
					ch.expiresAt <= now ||
					ch.attempts >= ch.maxAttempts
				) {
					return 'invalid';
				}
				if (ch.lastSentAt && ch.lastSentAt > cooldownBefore) {
					return 'cooldown';
				}
				Object.assign(ch, { codeHash, codeExpiresAt, lastSentAt });
				return 'updated';
			},
			async recordLoginFailure(challengeId, userId, now) {
				const ch = challenges.get(challengeId);
				if (
					!ch ||
					ch.userId !== userId ||
					ch.consumedAt !== null ||
					ch.expiresAt <= now
				) {
					return null;
				}
				ch.attempts += 1;
				const exhausted = ch.attempts >= ch.maxAttempts;
				if (exhausted) ch.consumedAt = now;
				return { attempts: ch.attempts, maxAttempts: ch.maxAttempts, exhausted };
			},
			async completeLoginChallenge({
				challengeId,
				userId,
				now,
				totpStep,
				emailCodeHash,
				recoveryCodeHash,
			}) {
				const ch = challenges.get(challengeId);
				if (
					!ch ||
					ch.userId !== userId ||
					ch.consumedAt !== null ||
					ch.expiresAt <= now ||
					ch.attempts >= ch.maxAttempts
				) {
					return false;
				}
				if (
					emailCodeHash !== undefined &&
					(ch.method !== 'EMAIL' ||
						ch.codeHash !== emailCodeHash ||
						!ch.codeExpiresAt ||
						ch.codeExpiresAt <= now)
				) {
					return false;
				}
				const user = usersMap.get(userId);
				if (!user?.mfaEnabled) return false;

				if (totpStep !== undefined) {
					if (user.mfaLastTotpStep !== null && user.mfaLastTotpStep >= totpStep) {
						return false;
					}
					user.mfaLastTotpStep = totpStep;
				}
				if (recoveryCodeHash !== undefined) {
					const rows = recoveryCodes.get(userId) ?? [];
					const match = rows.find(
						(row) => row.codeHash === recoveryCodeHash && row.usedAt === null,
					);
					if (!match) return false;
					match.usedAt = now;
				}
				ch.consumedAt = now;
				return true;
			},
		},
	};
}

let server;
let baseUrl;
let users;
let mfaStore;
let sentEmails;
let clockNow;

async function startServer({ deliverEmail } = {}) {
	if (server?.listening) {
		await new Promise((resolve) => server.close(resolve));
	}
	const userRepository = {
		async findByEmail(email) {
			return [...users.values()].find((u) => u.email === email) ?? null;
		},
		async findById(id) {
			return users.get(id) ?? null;
		},
		async create(data) {
			const user = {
				userId: users.size + 1,
				status: 'ACTIVE',
				mfaEnabled: false,
				mfaMethod: null,
				mfaTotpSecretEncrypted: null,
				mfaLastTotpStep: null,
				mfaEnabledAt: null,
				...data,
			};
			users.set(user.userId, user);
			return user;
		},
	};
	server = createApp({
		userRepository,
		refreshSessionRepository: memoryRefreshSessions(),
		mfaRepository: mfaStore.repository,
		mfaEmailDelivery: deliverEmail,
		mfaNow: () => clockNow,
		authRateLimitOptions: { limit: 1000 },
		startReservationExpirationJob: false,
	}).listen(0, '127.0.0.1');
	await once(server, 'listening');
	baseUrl = `http://127.0.0.1:${server.address().port}`;
}

beforeEach(async () => {
	clockNow = 1_800_000_000_000; // aligned cleanly to a 30s TOTP boundary
	users = new Map();
	sentEmails = [];
	mfaStore = createMemoryMfaStore(users);
	await startServer({
		deliverEmail: async (message) => {
			sentEmails.push(message);
		},
	});
	const reg = await post('/register', {
		forename: 'Ada',
		surname: 'Lovelace',
		email: 'ada@example.com',
		password: 'correct-horse-battery',
	});
	assert.equal(reg.status, 201);
});

afterEach(async () => {
	if (server?.listening) {
		await new Promise((resolve) => server.close(resolve));
	}
});

const post = (path, body, token) =>
	fetch(`${baseUrl}${path}`, {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
		body: JSON.stringify(body),
	});

const get = (path, token) =>
	fetch(`${baseUrl}${path}`, {
		headers: token ? { Authorization: `Bearer ${token}` } : {},
	});

async function loginDirect() {
	const res = await post('/login', {
		email: 'ada@example.com',
		password: 'correct-horse-battery',
	});
	assert.equal(res.status, 200);
	return res.json();
}

test('MFA is optional: customers without MFA log in normally and profile reports disabled status', async () => {
	const login = await loginDirect();
	assert.equal(login.status, 'Success');
	assert.equal(typeof login.accessToken, 'string');

	const profileRes = await get('/profile', login.accessToken);
	assert.equal(profileRes.status, 200);
	const profile = await profileRes.json();
	assert.deepEqual(profile.mfa, {
		enabled: false,
		method: null,
		recoveryCodesRemaining: 0,
		emailDeliveryAvailable: true,
	});
});

test('TOTP setup only enables MFA after valid verification, encrypts the secret, and enforces pending-login + replay protection', async () => {
	const { accessToken } = await loginDirect();

	// 1. Start TOTP setup — must NOT enable MFA yet.
	const startRes = await post('/profile/mfa/setup/totp', {}, accessToken);
	assert.equal(startRes.status, 200);
	assert.equal(startRes.headers.get('cache-control'), 'no-store');
	const setup = await startRes.json();
	assert.equal(setup.method, 'TOTP');
	assert.match(setup.secret, /^[A-Z2-7]{32}$/);
	assert.match(setup.otpauthUrl, /^otpauth:\/\/totp\/Sedshed:ada%40example\.com\?/);

	// Account still logs in directly because setup has not been verified yet.
	const stillDirect = await loginDirect();
	assert.equal(stillDirect.status, 'Success');

	// Stored setup secret must be encrypted, not plaintext.
	const storedSetup = mfaStore.setups.get(1);
	assert.ok(storedSetup.totpSecretEncrypted.startsWith('v1:'));
	assert.notEqual(storedSetup.totpSecretEncrypted, setup.secret);

	// Wrong setup code fails without enabling MFA.
	const badSetup = await post('/profile/mfa/setup/verify', { code: '000000' }, accessToken);
	assert.equal(badSetup.status, 400);
	assert.equal((await badSetup.json()).setupExpired, false);
	assert.equal(users.get(1).mfaEnabled, false);

	// Valid TOTP code enables MFA and yields 8 recovery codes.
	const setupCode = generateTotpCode(setup.secret, currentTotpStep(clockNow));
	const verifySetupRes = await post('/profile/mfa/setup/verify', { code: setupCode }, accessToken);
	assert.equal(verifySetupRes.status, 200);
	const enabled = await verifySetupRes.json();
	assert.equal(enabled.status, 'enabled');
	assert.equal(enabled.method, 'TOTP');
	assert.equal(enabled.recoveryCodes.length, 8);
	for (const rc of enabled.recoveryCodes) {
		assert.match(rc, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
	}
	assert.equal(users.get(1).mfaEnabled, true);
	assert.notEqual(users.get(1).mfaTotpSecretEncrypted, setup.secret);

	// Cannot start another setup while MFA is already enabled.
	const dupSetup = await post('/profile/mfa/setup/totp', {}, accessToken);
	assert.equal(dupSetup.status, 409);

	// 2. Password login now returns a restricted pending-login state with NO tokens or refresh cookie.
	const pendingRes = await post('/login', {
		email: 'ada@example.com',
		password: 'correct-horse-battery',
	});
	assert.equal(pendingRes.status, 200);
	assert.equal(pendingRes.headers.get('set-cookie'), null);
	assert.equal(pendingRes.headers.get('cache-control'), 'no-store');
	const pending = await pendingRes.json();
	assert.equal(pending.status, 'MfaRequired');
	assert.equal(pending.mfaRequired, true);
	assert.equal(pending.method, 'TOTP');
	assert.equal(pending.accessToken, undefined);
	assert.equal(pending.token, undefined);
	assert.equal(typeof pending.challengeToken, 'string');

	// Pending challenge token MUST NOT grant access to protected endpoints or refresh.
	assert.equal((await get('/profile', pending.challengeToken)).status, 401);
	assert.equal((await get('/profile/mfa', pending.challengeToken)).status, 401);
	assert.equal((await get('/admin/me', pending.challengeToken)).status, 401);
	const refreshAttempt = await fetch(`${baseUrl}/auth/refresh`, {
		method: 'POST',
		headers: { cookie: `refreshToken=${pending.challengeToken}` },
	});
	assert.equal(refreshAttempt.status, 401);

	// Replaying the TOTP code already used during setup in the SAME 30s step MUST fail!
	const replaySameStep = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: setupCode,
	});
	assert.equal(replaySameStep.status, 401);
	assert.equal(replaySameStep.headers.get('set-cookie'), null);

	// Advance clock by 30s to next TOTP step -> valid code completes login!
	clockNow += 30_000;
	const nextCode = generateTotpCode(setup.secret, currentTotpStep(clockNow));
	const completeRes = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: nextCode,
	});
	assert.equal(completeRes.status, 200);
	assert.match(completeRes.headers.get('set-cookie') ?? '', /^refreshToken=/);
	const completed = await completeRes.json();
	assert.equal(completed.status, 'Success');
	assert.equal(typeof completed.accessToken, 'string');

	// Access token now accesses /profile and shows TOTP MFA enabled with 8 recovery codes.
	const profileAfter = await (await get('/profile', completed.accessToken)).json();
	assert.deepEqual(profileAfter.mfa, {
		enabled: true,
		method: 'TOTP',
		recoveryCodesRemaining: 8,
		emailDeliveryAvailable: true,
	});

	// Replaying the consumed challenge token MUST fail.
	const reuseChallenge = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: nextCode,
	});
	assert.equal(reuseChallenge.status, 401);
	assert.equal((await reuseChallenge.json()).challengeExpired, true);
});

test('Email MFA setup, login, resend cooldown, previous-code invalidation, and attempt limits', async () => {
	const { accessToken } = await loginDirect();

	// Start email MFA setup -> sends 6-digit code and stores only a hash.
	const startRes = await post('/profile/mfa/setup/email', {}, accessToken);
	assert.equal(startRes.status, 200);
	assert.equal(sentEmails.length, 1);
	assert.equal(sentEmails[0].email, 'ada@example.com');
	assert.equal(sentEmails[0].purpose, 'setup');
	assert.match(sentEmails[0].code, /^\d{6}$/);
	assert.notEqual(mfaStore.setups.get(1).codeHash, sentEmails[0].code);

	// Verify setup with delivered email code.
	const verifyRes = await post(
		'/profile/mfa/setup/verify',
		{ code: sentEmails[0].code },
		accessToken,
	);
	assert.equal(verifyRes.status, 200);
	const { recoveryCodes } = await verifyRes.json();
	assert.equal(recoveryCodes.length, 8);

	// Login triggers email MFA challenge and sends a login code.
	const loginRes = await post('/login', {
		email: 'ada@example.com',
		password: 'correct-horse-battery',
	});
	const pending = await loginRes.json();
	assert.equal(pending.mfaRequired, true);
	assert.equal(pending.method, 'EMAIL');
	assert.equal(sentEmails.length, 2);
	const firstLoginCode = sentEmails[1].code;

	// Immediate resend is blocked by 60s cooldown.
	const tooSoon = await post('/login/mfa/resend', {
		challengeToken: pending.challengeToken,
	});
	assert.equal(tooSoon.status, 429);

	// Advance past 60s cooldown -> resend sends a new code and invalidates the first code.
	clockNow += EMAIL_RESEND_COOLDOWN_MS + 1_000;
	const resent = await post('/login/mfa/resend', {
		challengeToken: pending.challengeToken,
	});
	assert.equal(resent.status, 200);
	assert.equal(sentEmails.length, 3);
	const secondLoginCode = sentEmails[2].code;

	if (firstLoginCode !== secondLoginCode) {
		const oldCodeAttempt = await post('/login/mfa/verify', {
			challengeToken: pending.challengeToken,
			code: firstLoginCode,
		});
		assert.equal(oldCodeAttempt.status, 401);
	}

	// Valid latest email code completes login.
	const ok = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: secondLoginCode,
	});
	assert.equal(ok.status, 200);
	assert.equal((await ok.json()).status, 'Success');

	// Verify 5 failed attempts invalidate a pending challenge even if a valid code is tried on attempt 6.
	const login2 = await (
		await post('/login', {
			email: 'ada@example.com',
			password: 'correct-horse-battery',
		})
	).json();
	const validCode2 = sentEmails[3].code;
	const wrongCode = validCode2 === '000000' ? '111111' : '000000';
	for (let i = 1; i <= 4; i++) {
		const bad = await post('/login/mfa/verify', {
			challengeToken: login2.challengeToken,
			code: wrongCode,
		});
		assert.equal(bad.status, 401);
		assert.equal((await bad.json()).challengeExpired, false);
	}
	const fifth = await post('/login/mfa/verify', {
		challengeToken: login2.challengeToken,
		code: wrongCode,
	});
	assert.equal(fifth.status, 401);
	assert.equal((await fifth.json()).challengeExpired, true);

	const afterExhausted = await post('/login/mfa/verify', {
		challengeToken: login2.challengeToken,
		code: validCode2,
	});
	assert.equal(afterExhausted.status, 401);
	assert.equal((await afterExhausted.json()).challengeExpired, true);
});

test('Pending login challenge expires after 5 minutes and suspended users cannot verify', async () => {
	const { accessToken } = await loginDirect();
	const setup = await (await post('/profile/mfa/setup/totp', {}, accessToken)).json();
	const setupCode = generateTotpCode(setup.secret, currentTotpStep(clockNow));
	await post('/profile/mfa/setup/verify', { code: setupCode }, accessToken);

	const pending = await (
		await post('/login', {
			email: 'ada@example.com',
			password: 'correct-horse-battery',
		})
	).json();

	// Expire the challenge by advancing past 5 minutes.
	clockNow += MFA_CHALLENGE_TTL_MS + 1_000;
	const validNow = generateTotpCode(setup.secret, currentTotpStep(clockNow));
	const expired = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: validNow,
	});
	assert.equal(expired.status, 401);
	assert.equal((await expired.json()).challengeExpired, true);

	// New challenge, then suspend user before MFA verification completes.
	const pending2 = await (
		await post('/login', {
			email: 'ada@example.com',
			password: 'correct-horse-battery',
		})
	).json();
	users.get(1).status = 'SUSPENDED';
	clockNow += 30_000;
	const suspended = await post('/login/mfa/verify', {
		challengeToken: pending2.challengeToken,
		code: generateTotpCode(setup.secret, currentTotpStep(clockNow)),
	});
	assert.equal(suspended.status, 401);
});

test('Recovery codes work once (case/hyphen-insensitive) and disabling MFA requires current password', async () => {
	const { accessToken } = await loginDirect();
	const setup = await (await post('/profile/mfa/setup/totp', {}, accessToken)).json();
	const { recoveryCodes } = await (
		await post(
			'/profile/mfa/setup/verify',
			{ code: generateTotpCode(setup.secret, currentTotpStep(clockNow)) },
			accessToken,
		)
	).json();

	// Complete login with recovery code entered lowercase without hyphen.
	const pending = await (
		await post('/login', {
			email: 'ada@example.com',
			password: 'correct-horse-battery',
		})
	).json();
	const rc = recoveryCodes[0].replace('-', '').toLowerCase();
	const usedRes = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: rc,
	});
	assert.equal(usedRes.status, 200);
	const usedBody = await usedRes.json();
	assert.equal(usedBody.recoveryCodeUsed, true);

	const profile = await (await get('/profile', usedBody.accessToken)).json();
	assert.equal(profile.mfa.recoveryCodesRemaining, 7);

	// Replaying the same recovery code on a new login MUST fail.
	const pending2 = await (
		await post('/login', {
			email: 'ada@example.com',
			password: 'correct-horse-battery',
		})
	).json();
	const replayRc = await post('/login/mfa/verify', {
		challengeToken: pending2.challengeToken,
		code: recoveryCodes[0],
	});
	assert.equal(replayRc.status, 401);

	// Disabling MFA with wrong password returns 400 and keeps MFA enabled.
	const badDisable = await post(
		'/profile/mfa/disable',
		{ password: 'wrong-password' },
		usedBody.accessToken,
	);
	assert.equal(badDisable.status, 400);
	assert.equal(users.get(1).mfaEnabled, true);

	// Disabling MFA with correct password succeeds; next login does not prompt for MFA.
	const okDisable = await post(
		'/profile/mfa/disable',
		{ password: 'correct-horse-battery' },
		usedBody.accessToken,
	);
	assert.equal(okDisable.status, 200);
	assert.equal(users.get(1).mfaEnabled, false);

	const directAgain = await loginDirect();
	assert.equal(directAgain.status, 'Success');
	assert.equal(typeof directAgain.accessToken, 'string');
});

test('Email MFA fails closed (503) when email delivery is unconfigured, and console delivery is rejected in production', async () => {
	await startServer({ deliverEmail: undefined });
	const { accessToken } = await loginDirect();
	const res = await post('/profile/mfa/setup/email', {}, accessToken);
	assert.equal(res.status, 503);

	const savedEnv = {
		SMTP_HOST: process.env.SMTP_HOST,
		MFA_EMAIL_DELIVERY: process.env.MFA_EMAIL_DELIVERY,
		NODE_ENV: process.env.NODE_ENV,
	};
	try {
		delete process.env.SMTP_HOST;
		process.env.MFA_EMAIL_DELIVERY = 'console';
		process.env.NODE_ENV = 'production';
		assert.throws(
			() => createMfaEmailDelivery(),
			/MFA_EMAIL_DELIVERY=console is supported only outside production/,
		);
	} finally {
		for (const [k, v] of Object.entries(savedEnv)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
});

test('MFA endpoints reject unexpected fields via strict Zod validation', async () => {
	const { accessToken } = await loginDirect();
	const badVerify = await post('/login/mfa/verify', {
		challengeToken: 'tok',
		code: '123456',
		userId: 99,
	});
	assert.equal(badVerify.status, 400);
	assert.match((await badVerify.json()).formErrors.join(' '), /userId/);

	const badDisable = await post(
		'/profile/mfa/disable',
		{ password: 'correct-horse-battery', force: true },
		accessToken,
	);
	assert.equal(badDisable.status, 400);
	assert.match((await badDisable.json()).formErrors.join(' '), /force/);
});

test('empty MFA_ENCRYPTION_KEY falls back to JWT_SECRET while short non-empty values fail', () => {
	const saved = process.env.MFA_ENCRYPTION_KEY;
	try {
		process.env.MFA_ENCRYPTION_KEY = '';
		assert.equal(resolveMfaSecret(), process.env.JWT_SECRET);
		process.env.MFA_ENCRYPTION_KEY = '   ';
		assert.equal(resolveMfaSecret(), process.env.JWT_SECRET);
		process.env.MFA_ENCRYPTION_KEY = 'too-short';
		assert.throws(() => resolveMfaSecret(), /at least 32 bytes/);
	} finally {
		if (saved === undefined) delete process.env.MFA_ENCRYPTION_KEY;
		else process.env.MFA_ENCRYPTION_KEY = saved;
	}
});

test('email delivery outage on login returns a recovery-only pending challenge that still accepts recovery codes', async () => {
	const { accessToken } = await loginDirect();
	assert.equal((await post('/profile/mfa/setup/email', {}, accessToken)).status, 200);
	const { recoveryCodes } = await (
		await post('/profile/mfa/setup/verify', { code: sentEmails[0].code }, accessToken)
	).json();

	// Simulate an SMTP outage during login.
	await startServer({
		deliverEmail: async () => {
			throw new Error('SMTP connection refused');
		},
	});
	const pendingRes = await post('/login', {
		email: 'ada@example.com',
		password: 'correct-horse-battery',
	});
	assert.equal(pendingRes.status, 200);
	assert.equal(pendingRes.headers.get('set-cookie'), null);
	const pending = await pendingRes.json();
	assert.equal(pending.mfaRequired, true);
	assert.equal(pending.method, 'EMAIL');
	assert.equal(pending.deliveryUnavailable, true);
	assert.equal(pending.accessToken, undefined);

	// Any 6-digit OTP is rejected because no email code is active on the recovery-only challenge.
	const otpAttempt = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: '123456',
	});
	assert.equal(otpAttempt.status, 401);

	// One-time recovery code completes login cleanly despite the email outage.
	const recoveryRes = await post('/login/mfa/verify', {
		challengeToken: pending.challengeToken,
		code: recoveryCodes[0],
	});
	assert.equal(recoveryRes.status, 200);
	const recoveryBody = await recoveryRes.json();
	assert.equal(recoveryBody.status, 'Success');
	assert.equal(recoveryBody.recoveryCodeUsed, true);
});

test('concurrent email setup and login resend requests enforce atomic cooldowns and replaced setups cannot be verified', async () => {
	const { accessToken } = await loginDirect();

	// Concurrent email setup requests: only one succeeds and sends an email.
	const [s1, s2] = await Promise.all([
		post('/profile/mfa/setup/email', {}, accessToken),
		post('/profile/mfa/setup/email', {}, accessToken),
	]);
	assert.deepEqual([s1.status, s2.status].sort(), [200, 429]);
	assert.equal(sentEmails.length, 1);

	// Replaced TOTP setup snapshot cannot be consumed if another setup replaces it.
	const totp1 = await (await post('/profile/mfa/setup/totp', {}, accessToken)).json();
	clockNow += 1_000;
	const totp2 = await (await post('/profile/mfa/setup/totp', {}, accessToken)).json();
	const oldCode = generateTotpCode(totp1.secret, currentTotpStep(clockNow));
	const newCode = generateTotpCode(totp2.secret, currentTotpStep(clockNow));
	if (oldCode !== newCode) {
		const staleAttempt = await post('/profile/mfa/setup/verify', { code: oldCode }, accessToken);
		assert.equal(staleAttempt.status, 400);
		assert.equal(users.get(1).mfaEnabled, false);
	}

	// Enable email MFA and test concurrent login resends after cooldown.
	clockNow += EMAIL_RESEND_COOLDOWN_MS + 1_000;
	assert.equal((await post('/profile/mfa/setup/email', {}, accessToken)).status, 200);
	assert.equal(
		(await post('/profile/mfa/setup/verify', { code: sentEmails[1].code }, accessToken)).status,
		200,
	);
	const pending = await (
		await post('/login', { email: 'ada@example.com', password: 'correct-horse-battery' })
	).json();
	clockNow += EMAIL_RESEND_COOLDOWN_MS + 1_000;
	const emailsBefore = sentEmails.length;
	const [r1, r2] = await Promise.all([
		post('/login/mfa/resend', { challengeToken: pending.challengeToken }),
		post('/login/mfa/resend', { challengeToken: pending.challengeToken }),
	]);
	assert.deepEqual([r1.status, r2.status].sort(), [200, 429]);
	assert.equal(sentEmails.length, emailsBefore + 1);
});
