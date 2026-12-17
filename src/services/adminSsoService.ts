import {
	createCipheriv,
	createDecipheriv,
	createHash,
	hkdfSync,
	randomBytes,
	timingSafeEqual,
} from 'node:crypto';
import { createRemoteJWKSet, errors as joseErrors, jwtVerify, type JWTPayload } from 'jose';
import type { AdminUserService, AuthenticatedAdmin } from './AdminUserService';

export const ADMIN_SSO_STATE_TTL_SECONDS = 10 * 60;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MFA_AMR_VALUES = new Set(['mfa', 'multipleauthn']);

export type AdminSsoErrorReason =
	| 'sso_unavailable'
	| 'invalid_redirect'
	| 'invalid_state'
	| 'sso_failed'
	| 'mfa_required'
	| 'unmapped';

export class AdminSsoError extends Error {
	constructor(
		readonly reason: AdminSsoErrorReason,
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = 'AdminSsoError';
	}
}

const DEFAULT_ENTRA_AUTHORITY = 'https://login.microsoftonline.com';

export interface AdminSsoConfig {
	tenantId: string;
	clientId: string;
	clientSecret: string;
	allowedRedirectOrigins: string[];
	requiredAcr?: string;
	// Non-production loopback override only (for automated E2E against a local OIDC/JWKS server).
	authorityBaseUrl?: string;
}

export interface EntraVerifiedClaims {
	tid: string;
	oid: string;
	nonce: string;
	amr?: string[];
	acrs?: string[];
	acr?: string;
	preferredUsername?: string;
}

export type EntraCodeExchanger = (input: {
	config: AdminSsoConfig;
	code: string;
	codeVerifier: string;
	redirectUri: string;
}) => Promise<{ idToken: string }>;

export type EntraIdTokenVerifier = (input: {
	config: AdminSsoConfig;
	idToken: string;
	expectedNonce: string;
	nowMs: number;
	jwksUri?: string;
}) => Promise<EntraVerifiedClaims>;

interface StatePayload {
	state: string;
	nonce: string;
	codeVerifier: string;
	redirectUri: string;
	returnTo?: string;
	exp: number;
}

function resolveAuthorityBaseUrl(raw?: string): string {
	const trimmed = raw?.trim();
	if (!trimmed) return DEFAULT_ENTRA_AUTHORITY;
	if (process.env.NODE_ENV === 'production') {
		throw new Error('ENTRA_AUTHORITY_URL override is not permitted in production');
	}
	const parsed = new URL(trimmed);
	if (
		parsed.protocol !== 'http:' ||
		!['localhost', '127.0.0.1'].includes(parsed.hostname) ||
		parsed.username ||
		parsed.password ||
		parsed.pathname !== '/' ||
		parsed.search ||
		parsed.hash
	) {
		throw new Error('ENTRA_AUTHORITY_URL must be a local loopback HTTP origin');
	}
	return parsed.origin;
}

export function loadAdminSsoConfigFromEnv(): AdminSsoConfig | null {
	const tenantId = process.env.ENTRA_TENANT_ID?.trim();
	const clientId = process.env.ENTRA_CLIENT_ID?.trim();
	const clientSecret = process.env.ENTRA_CLIENT_SECRET?.trim();
	if (!tenantId || !clientId || !clientSecret) {
		return null;
	}
	if (!UUID_PATTERN.test(tenantId)) {
		throw new Error('ENTRA_TENANT_ID must be a valid tenant GUID');
	}
	const rawOrigins =
		process.env.ENTRA_ALLOWED_REDIRECT_ORIGINS?.trim() ||
		process.env.FRONTEND_BASE_URL?.trim() ||
		'';
	const allowedRedirectOrigins = rawOrigins
		.split(',')
		.map((value) => value.trim())
		.filter(Boolean)
		.map((origin) => new URL(origin).origin);
	const requiredAcr = process.env.ENTRA_REQUIRED_ACR?.trim();
	const authorityBaseUrl = resolveAuthorityBaseUrl(process.env.ENTRA_AUTHORITY_URL);
	return {
		tenantId: tenantId.toLowerCase(),
		clientId,
		clientSecret,
		allowedRedirectOrigins,
		authorityBaseUrl,
		...(requiredAcr ? { requiredAcr } : {}),
	};
}

function deriveStateKey(masterSecret: string): Buffer {
	if (Buffer.byteLength(masterSecret) < 32) {
		throw new Error('SSO state signing secret must contain at least 32 bytes');
	}
	return Buffer.from(hkdfSync('sha256', masterSecret, '', 'star-elephant:admin-sso-state:v1', 32));
}

function encryptState(payload: StatePayload, key: Buffer): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv('aes-256-gcm', key, iv);
	const encrypted = Buffer.concat([
		cipher.update(JSON.stringify(payload), 'utf8'),
		cipher.final(),
	]);
	const tag = cipher.getAuthTag();
	return `v1.${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptState(token: string, key: Buffer): StatePayload | null {
	const parts = token.split('.');
	if (parts.length !== 4 || parts[0] !== 'v1') return null;
	try {
		const [, ivB64, tagB64, dataB64] = parts;
		if (!ivB64 || !tagB64 || !dataB64) return null;
		const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64url'));
		decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
		const raw = Buffer.concat([
			decipher.update(Buffer.from(dataB64, 'base64url')),
			decipher.final(),
		]).toString('utf8');
		const parsed = JSON.parse(raw) as Partial<StatePayload>;
		if (
			typeof parsed.state !== 'string' ||
			typeof parsed.nonce !== 'string' ||
			typeof parsed.codeVerifier !== 'string' ||
			typeof parsed.redirectUri !== 'string' ||
			typeof parsed.exp !== 'number'
		) {
			return null;
		}
		return {
			state: parsed.state,
			nonce: parsed.nonce,
			codeVerifier: parsed.codeVerifier,
			redirectUri: parsed.redirectUri,
			...(typeof parsed.returnTo === 'string' ? { returnTo: parsed.returnTo } : {}),
			exp: parsed.exp,
		};
	} catch {
		return null;
	}
}

function safeEqual(a: string, b: string): boolean {
	const aBuf = Buffer.from(a, 'utf8');
	const bBuf = Buffer.from(b, 'utf8');
	if (aBuf.length !== bBuf.length) return false;
	return timingSafeEqual(aBuf, bBuf);
}

function sanitizeReturnTo(value: string | undefined): string | undefined {
	if (!value) return undefined;
	if (
		(value !== '/admin' && !value.startsWith('/admin/')) ||
		value.startsWith('//') ||
		value.includes('\\') ||
		value.includes('://')
	) {
		return undefined;
	}
	const trimmed = value.replace(/\/+$/, '').toLowerCase();
	if (trimmed === '/admin/login' || trimmed.startsWith('/admin/sso')) {
		return undefined;
	}
	return value;
}

export async function defaultEntraCodeExchanger({
	config,
	code,
	codeVerifier,
	redirectUri,
}: Parameters<EntraCodeExchanger>[0]): Promise<{ idToken: string }> {
	const authority = config.authorityBaseUrl ?? DEFAULT_ENTRA_AUTHORITY;
	const tokenUrl = `${authority}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/token`;
	const body = new URLSearchParams({
		client_id: config.clientId,
		client_secret: config.clientSecret,
		grant_type: 'authorization_code',
		code,
		redirect_uri: redirectUri,
		code_verifier: codeVerifier,
		scope: 'openid profile email',
	});
	const response = await fetch(tokenUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
		body: body.toString(),
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		throw new AdminSsoError('sso_failed', 'Company SSO sign-in could not be verified.', 401);
	}
	const data = (await response.json()) as { id_token?: unknown };
	if (typeof data.id_token !== 'string' || !data.id_token) {
		throw new AdminSsoError('sso_failed', 'Identity provider did not return an ID token.', 401);
	}
	return { idToken: data.id_token };
}

const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function getTenantJwks(jwksUri: string) {
	let jwks = jwksCache.get(jwksUri);
	if (!jwks) {
		jwks = createRemoteJWKSet(new URL(jwksUri));
		jwksCache.set(jwksUri, jwks);
	}
	return jwks;
}

export async function defaultEntraIdTokenVerifier({
	config,
	idToken,
	expectedNonce,
	nowMs,
	jwksUri,
}: Parameters<EntraIdTokenVerifier>[0]): Promise<EntraVerifiedClaims> {
	const authority = config.authorityBaseUrl ?? DEFAULT_ENTRA_AUTHORITY;
	const effectiveJwksUri =
		jwksUri ?? `${authority}/${encodeURIComponent(config.tenantId)}/discovery/v2.0/keys`;
	const issuer = `${authority}/${config.tenantId}/v2.0`;
	let payload: JWTPayload;
	try {
		const verified = await jwtVerify(idToken, getTenantJwks(effectiveJwksUri), {
			issuer,
			audience: config.clientId,
			algorithms: ['RS256'],
			requiredClaims: ['exp', 'iat', 'sub', 'oid', 'tid', 'nonce'],
			currentDate: new Date(nowMs),
		});
		payload = verified.payload;
	} catch (error) {
		if (error instanceof joseErrors.JOSEError) {
			throw new AdminSsoError('sso_failed', 'Company SSO token validation failed.', 401);
		}
		throw error;
	}

	const tid = typeof payload.tid === 'string' ? payload.tid.toLowerCase() : '';
	const oid = typeof payload.oid === 'string' ? payload.oid.toLowerCase() : '';
	const nonce = typeof payload.nonce === 'string' ? payload.nonce : '';
	if (!UUID_PATTERN.test(tid) || !UUID_PATTERN.test(oid) || !nonce || !safeEqual(nonce, expectedNonce)) {
		throw new AdminSsoError('sso_failed', 'Company SSO token claims are invalid.', 401);
	}

	const amr = Array.isArray(payload.amr)
		? payload.amr.filter((item): item is string => typeof item === 'string')
		: undefined;
	const acrs = Array.isArray(payload.acrs)
		? payload.acrs.filter((item): item is string => typeof item === 'string')
		: undefined;
	const acr = typeof payload.acr === 'string' ? payload.acr : undefined;
	const preferredUsername =
		typeof payload.preferred_username === 'string' ? payload.preferred_username : undefined;

	return {
		tid,
		oid,
		nonce,
		...(amr ? { amr } : {}),
		...(acrs ? { acrs } : {}),
		...(acr ? { acr } : {}),
		...(preferredUsername ? { preferredUsername } : {}),
	};
}

export class AdminSsoService {
	private readonly stateKey: Buffer;

	constructor(
		private readonly adminService: AdminUserService,
		private readonly config: AdminSsoConfig | null,
		stateSecret: string,
		private readonly exchangeCode: EntraCodeExchanger = defaultEntraCodeExchanger,
		private readonly verifyIdToken: EntraIdTokenVerifier = defaultEntraIdTokenVerifier,
		private readonly now: () => number = () => Date.now(),
	) {
		this.stateKey = deriveStateKey(stateSecret);
	}

	isConfigured(): boolean {
		return this.config !== null;
	}

	startLogin(input: { redirectUri: string; returnTo?: string }): {
		authorizationUrl: string;
		stateToken: string;
		expiresIn: number;
	} {
		const config = this.requireConfig();
		const redirectUri = this.validateRedirectUri(input.redirectUri, config);
		const state = randomBytes(32).toString('base64url');
		const nonce = randomBytes(32).toString('base64url');
		const codeVerifier = randomBytes(32).toString('base64url');
		const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url');
		const exp = this.now() + ADMIN_SSO_STATE_TTL_SECONDS * 1000;
		const safeReturn = sanitizeReturnTo(input.returnTo);

		const stateToken = encryptState(
			{
				state,
				nonce,
				codeVerifier,
				redirectUri,
				...(safeReturn ? { returnTo: safeReturn } : {}),
				exp,
			},
			this.stateKey,
		);

		const authority = config.authorityBaseUrl ?? DEFAULT_ENTRA_AUTHORITY;
		const authorizeUrl = new URL(
			`${authority}/${encodeURIComponent(config.tenantId)}/oauth2/v2.0/authorize`,
		);
		authorizeUrl.searchParams.set('client_id', config.clientId);
		authorizeUrl.searchParams.set('response_type', 'code');
		authorizeUrl.searchParams.set('redirect_uri', redirectUri);
		authorizeUrl.searchParams.set('response_mode', 'query');
		authorizeUrl.searchParams.set('scope', 'openid profile email');
		authorizeUrl.searchParams.set('state', state);
		authorizeUrl.searchParams.set('nonce', nonce);
		authorizeUrl.searchParams.set('code_challenge', codeChallenge);
		authorizeUrl.searchParams.set('code_challenge_method', 'S256');
		// Request v2.0 MFA proof: Conditional Access auth context (acrs) when configured, plus amr when emitted.
		const idTokenClaims: Record<string, { essential?: boolean; value?: string }> = {};
		if (config.requiredAcr) {
			idTokenClaims.acrs = { essential: true, value: config.requiredAcr };
		} else {
			idTokenClaims.amr = { essential: true };
		}
		authorizeUrl.searchParams.set('claims', JSON.stringify({ id_token: idTokenClaims }));

		return {
			authorizationUrl: authorizeUrl.toString(),
			stateToken,
			expiresIn: ADMIN_SSO_STATE_TTL_SECONDS,
		};
	}

	async completeLogin(input: {
		code: string;
		state: string;
		stateToken: string;
	}): Promise<{ admin: AuthenticatedAdmin; returnTo?: string }> {
		const config = this.requireConfig();
		const nowMs = this.now();
		const statePayload = decryptState(input.stateToken, this.stateKey);
		if (!statePayload || statePayload.exp <= nowMs || !safeEqual(statePayload.state, input.state)) {
			throw new AdminSsoError(
				'invalid_state',
				'Your SSO sign-in session expired or could not be verified. Please try again.',
				401,
			);
		}

		const { idToken } = await this.exchangeCode({
			config,
			code: input.code,
			codeVerifier: statePayload.codeVerifier,
			redirectUri: statePayload.redirectUri,
		});

		const claims = await this.verifyIdToken({
			config,
			idToken,
			expectedNonce: statePayload.nonce,
			nowMs,
		});

		if (claims.tid.toLowerCase() !== config.tenantId.toLowerCase()) {
			throw new AdminSsoError('sso_failed', 'Company SSO tenant mismatch.', 403);
		}

		this.assertMfaCompleted(claims, config);

		const admin = await this.adminService.authenticateSso(claims.tid, claims.oid);
		if (!admin) {
			throw new AdminSsoError(
				'unmapped',
				'Your company account is not provisioned for staff access.',
				403,
			);
		}

		return {
			admin,
			...(statePayload.returnTo ? { returnTo: statePayload.returnTo } : {}),
		};
	}

	private assertMfaCompleted(claims: EntraVerifiedClaims, config: AdminSsoConfig): void {
		// In Entra v2.0 tokens, Conditional Access Authentication Context (acrs) is the primary MFA proof.
		if (config.requiredAcr) {
			const hasAcr =
				claims.acr === config.requiredAcr ||
				(claims.acrs ?? []).includes(config.requiredAcr);
			if (!hasAcr) {
				throw new AdminSsoError(
					'mfa_required',
					'Required multi-factor authentication context was not satisfied.',
					403,
				);
			}
			return;
		}
		const amrValues = (claims.amr ?? []).map((value) => value.toLowerCase());
		const hasMfaAmr = amrValues.some((value) => MFA_AMR_VALUES.has(value));
		if (!hasMfaAmr) {
			throw new AdminSsoError(
				'mfa_required',
				'Multi-factor authentication is required for staff sign-in.',
				403,
			);
		}
	}

	private requireConfig(): AdminSsoConfig {
		if (!this.config) {
			throw new AdminSsoError('sso_unavailable', 'Company SSO is not configured.', 503);
		}
		return this.config;
	}

	private validateRedirectUri(raw: string, config: AdminSsoConfig): string {
		let parsed: URL;
		try {
			parsed = new URL(raw);
		} catch {
			throw new AdminSsoError('invalid_redirect', 'Invalid SSO redirect URI.', 400);
		}
		const localHttp =
			process.env.NODE_ENV !== 'production' &&
			parsed.protocol === 'http:' &&
			['localhost', '127.0.0.1'].includes(parsed.hostname);
		if (
			(!localHttp && parsed.protocol !== 'https:') ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash ||
			parsed.pathname !== '/admin/sso/callback'
		) {
			throw new AdminSsoError('invalid_redirect', 'Invalid SSO redirect URI.', 400);
		}
		if (!config.allowedRedirectOrigins.includes(parsed.origin)) {
			throw new AdminSsoError('invalid_redirect', 'SSO redirect origin is not allowed.', 400);
		}
		return parsed.toString();
	}
}
