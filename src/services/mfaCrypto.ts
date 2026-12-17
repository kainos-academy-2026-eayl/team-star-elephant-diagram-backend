import {
	createCipheriv,
	createDecipheriv,
	createHmac,
	hkdfSync,
	randomBytes,
	randomInt,
	timingSafeEqual,
} from 'node:crypto';

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;
export const TOTP_SKEW_STEPS = 1;
export const RECOVERY_CODE_COUNT = 8;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// Excludes visually ambiguous characters (0, 1, I, O) for user-typed backup codes.
const RECOVERY_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function encodeBase32(bytes: Uint8Array): string {
	let bits = 0;
	let value = 0;
	let output = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) {
		output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	}
	return output;
}

export function decodeBase32(input: string): Buffer {
	const cleaned = input.trim().toUpperCase().replace(/=+$/, '');
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];
	for (const char of cleaned) {
		const idx = BASE32_ALPHABET.indexOf(char);
		if (idx === -1) {
			throw new Error('Invalid base32 character in TOTP secret');
		}
		value = (value << 5) | idx;
		bits += 5;
		if (bits >= 8) {
			bytes.push((value >>> (bits - 8)) & 0xff);
			bits -= 8;
		}
	}
	return Buffer.from(bytes);
}

export function generateTotpSecret(): string {
	return encodeBase32(randomBytes(20));
}

export function currentTotpStep(nowMs = Date.now()): number {
	return Math.floor(nowMs / 1000 / TOTP_PERIOD_SECONDS);
}

export function generateTotpCode(secretBase32: string, step = currentTotpStep()): string {
	const key = decodeBase32(secretBase32);
	const counter = Buffer.alloc(8);
	counter.writeBigUInt64BE(BigInt(step), 0);
	const hmac = createHmac('sha1', key).update(counter).digest();
	const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
	const binary =
		(((hmac[offset] ?? 0) & 0x7f) << 24) |
		(((hmac[offset + 1] ?? 0) & 0xff) << 16) |
		(((hmac[offset + 2] ?? 0) & 0xff) << 8) |
		((hmac[offset + 3] ?? 0) & 0xff);
	return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

export function verifyTotpCode(
	secretBase32: string,
	code: string,
	nowMs = Date.now(),
	lastUsedStep: number | null = null,
): number | null {
	const normalized = code.trim();
	if (!/^\d{6}$/.test(normalized)) {
		return null;
	}
	const actualBuf = Buffer.from(normalized, 'utf8');
	const baseStep = currentTotpStep(nowMs);
	let matchedStep: number | null = null;
	for (let offset = -TOTP_SKEW_STEPS; offset <= TOTP_SKEW_STEPS; offset++) {
		const step = baseStep + offset;
		if (step < 0) continue;
		const expectedBuf = Buffer.from(generateTotpCode(secretBase32, step), 'utf8');
		if (timingSafeEqual(expectedBuf, actualBuf) && matchedStep === null) {
			matchedStep = step;
		}
	}
	if (matchedStep === null) return null;
	if (lastUsedStep !== null && matchedStep <= lastUsedStep) {
		return null;
	}
	return matchedStep;
}

export function buildOtpAuthUri(email: string, secretBase32: string, issuer = 'Sedshed'): string {
	const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
	const params = new URLSearchParams({
		secret: secretBase32,
		issuer,
		algorithm: 'SHA1',
		digits: String(TOTP_DIGITS),
		period: String(TOTP_PERIOD_SECONDS),
	});
	return `otpauth://totp/${label}?${params.toString()}`;
}

export function generateEmailOtpCode(): string {
	return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

export function generateRecoveryCodes(count = RECOVERY_CODE_COUNT): string[] {
	const codes = new Set<string>();
	while (codes.size < count) {
		let raw = '';
		for (let i = 0; i < 8; i++) {
			raw += RECOVERY_ALPHABET[randomInt(0, RECOVERY_ALPHABET.length)];
		}
		codes.add(`${raw.slice(0, 4)}-${raw.slice(4)}`);
	}
	return [...codes];
}

export function normalizeRecoveryCode(input: string): string | null {
	const cleaned = input.trim().toUpperCase().replace(/[\s-]+/g, '');
	if (cleaned.length !== 8) return null;
	for (const char of cleaned) {
		if (!RECOVERY_ALPHABET.includes(char)) return null;
	}
	return cleaned;
}

function deriveKey(masterSecret: string, info: string): Buffer {
	if (Buffer.byteLength(masterSecret) < 32) {
		throw new Error('MFA encryption/signing secret must contain at least 32 bytes');
	}
	return Buffer.from(hkdfSync('sha256', masterSecret, '', info, 32));
}

export function resolveMfaSecret(override?: string): string {
	const configured =
		override !== undefined ? override : process.env.MFA_ENCRYPTION_KEY;
	const trimmedConfigured = configured?.trim();
	const secret = trimmedConfigured ? configured : process.env.JWT_SECRET;
	if (!secret || Buffer.byteLength(secret) < 32) {
		throw new Error('MFA_ENCRYPTION_KEY or JWT_SECRET must be set with at least 32 bytes');
	}
	return secret;
}

export function encryptMfaSecret(plaintext: string, masterSecret: string): string {
	const key = deriveKey(masterSecret, 'star-elephant:mfa-totp-secret:v1');
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
	const authTag = cipher.getAuthTag();
	return `v1:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptMfaSecret(payload: string, masterSecret: string): string {
	const parts = payload.split(':');
	if (parts.length !== 4 || parts[0] !== 'v1') {
		throw new Error('Invalid encrypted MFA secret format');
	}
	const [, ivHex, tagHex, dataHex] = parts;
	if (!ivHex || !tagHex || !dataHex) {
		throw new Error('Invalid encrypted MFA secret payload');
	}
	const key = deriveKey(masterSecret, 'star-elephant:mfa-totp-secret:v1');
	const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
	decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
	const decrypted = Buffer.concat([
		decipher.update(Buffer.from(dataHex, 'hex')),
		decipher.final(),
	]);
	return decrypted.toString('utf8');
}

export function hashMfaCode(scope: string, value: string, masterSecret: string): string {
	const key = deriveKey(masterSecret, 'star-elephant:mfa-code-hash:v1');
	return createHmac('sha256', key).update(`${scope}:${value}`).digest('hex');
}

export function hashesMatch(expectedHex: string, actualHex: string): boolean {
	if (expectedHex.length !== actualHex.length) return false;
	return timingSafeEqual(Buffer.from(expectedHex, 'utf8'), Buffer.from(actualHex, 'utf8'));
}
