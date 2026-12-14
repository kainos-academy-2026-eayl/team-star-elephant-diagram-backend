import { createHash } from 'node:crypto';

const HIBP_RANGE_URL = 'https://api.pwnedpasswords.com/range/';
const DEFAULT_TIMEOUT_MS = 3000;

export class BreachedPasswordError extends Error {
	constructor() {
		super(
			'This password has appeared in a known data breach. Please choose a different password.',
		);
		this.name = 'BreachedPasswordError';
	}
}

export type BreachedPasswordChecker = (password: string) => Promise<boolean>;

// Fallback set of notoriously breached passwords (>= 8 chars) enforced even when offline.
export const COMMON_BREACHED_PASSWORDS: ReadonlySet<string> = new Set([
	'12345678',
	'123456789',
	'1234567890',
	'123456789a',
	'1q2w3e4r',
	'1q2w3e4r5t',
	'abc12345',
	'admin123',
	'administrator',
	'baseball',
	'changeme',
	'computer',
	'dragon123',
	'football',
	'iloveyou',
	'letmein1',
	'letmein123',
	'liverpool',
	'master123',
	'monkey123',
	'p@ssw0rd',
	'p@ssword',
	'passw0rd',
	'password',
	'password1',
	'password12',
	'password123',
	'password1234',
	'princess',
	'qwerty12',
	'qwerty123',
	'qwertyui',
	'qwertyuiop',
	'starwars',
	'sunshine',
	'superman',
	'trustno1',
	'welcome1',
	'welcome123',
]);

export interface BreachedPasswordCheckerOptions {
	fetchApi?: typeof fetch;
	enableRemoteLookup?: boolean;
	timeoutMs?: number;
}

function sha1HexUpper(password: string): string {
	return createHash('sha1').update(password, 'utf8').digest('hex').toUpperCase();
}

function parseRangeResponse(body: string, suffix: string): boolean {
	for (const line of body.split(/\r?\n/)) {
		const [candidateSuffix, rawCount] = line.trim().split(':');
		if (candidateSuffix?.toUpperCase() === suffix) {
			const count = Number.parseInt(rawCount ?? '0', 10);
			if (Number.isFinite(count) && count > 0) {
				return true;
			}
		}
	}
	return false;
}

export function createBreachedPasswordChecker({
	fetchApi = fetch,
	enableRemoteLookup = process.env.BREACHED_PASSWORD_HIBP !== 'false',
	timeoutMs = DEFAULT_TIMEOUT_MS,
}: BreachedPasswordCheckerOptions = {}): BreachedPasswordChecker {
	return async (password: string): Promise<boolean> => {
		if (COMMON_BREACHED_PASSWORDS.has(password.toLowerCase())) {
			return true;
		}
		if (!enableRemoteLookup) {
			return false;
		}

		// k-anonymity: only the first 5 hex characters of the SHA-1 hash leave this service.
		const hash = sha1HexUpper(password);
		const prefix = hash.slice(0, 5);
		const suffix = hash.slice(5);

		try {
			const response = await fetchApi(`${HIBP_RANGE_URL}${prefix}`, {
				method: 'GET',
				headers: {
					'Add-Padding': 'true',
					'User-Agent': 'star-elephant-diagram-backend',
				},
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) {
				console.warn(
					'Breached password remote lookup returned a non-OK status; falling back to local check.',
				);
				return false;
			}
			const body = await response.text();
			return parseRangeResponse(body, suffix);
		} catch {
			// Never log the password, its hash, or the error payload from the lookup.
			console.warn(
				'Breached password remote lookup unavailable; falling back to local check.',
			);
			return false;
		}
	};
}
