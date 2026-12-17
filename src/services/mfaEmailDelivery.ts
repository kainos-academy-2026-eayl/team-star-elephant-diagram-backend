import nodemailer from 'nodemailer';

export interface MfaEmailMessage {
	email: string;
	code: string;
	purpose: 'setup' | 'login';
	expiresMinutes: number;
}

export type MfaEmailDelivery = (message: MfaEmailMessage) => Promise<void>;

export function createMfaEmailDelivery(): MfaEmailDelivery | undefined {
	const smtpHost = process.env.SMTP_HOST?.trim();
	if (smtpHost) {
		const rawPort = process.env.SMTP_PORT?.trim();
		const port = rawPort ? Number(rawPort) : 587;
		if (!Number.isInteger(port) || port < 1 || port > 65535) {
			throw new Error(`Invalid SMTP_PORT: ${process.env.SMTP_PORT}`);
		}
		const from = process.env.MFA_EMAIL_FROM?.trim();
		if (!from) {
			throw new Error('MFA_EMAIL_FROM is required when SMTP_HOST is configured.');
		}
		const secure = process.env.SMTP_SECURE === 'true' || port === 465;
		const user = process.env.SMTP_USER?.trim();
		const pass = process.env.SMTP_PASS;
		if ((user && !pass) || (!user && pass)) {
			throw new Error('SMTP_USER and SMTP_PASS must both be set when configuring SMTP auth.');
		}

		const transporter = nodemailer.createTransport({
			host: smtpHost,
			port,
			secure,
			...(user && pass ? { auth: { user, pass } } : {}),
			connectionTimeout: 5_000,
			greetingTimeout: 5_000,
			socketTimeout: 10_000,
		});

		return async ({ email, code, purpose, expiresMinutes }) => {
			const action =
				purpose === 'setup'
					? 'finish setting up email two-factor authentication'
					: 'complete signing in to your Sedshed account';
			await transporter.sendMail({
				from,
				to: email,
				subject: 'Your Sedshed verification code',
				text: [
					`Use this 6-digit code to ${action}:`,
					'',
					code,
					'',
					`This code expires in ${expiresMinutes} minutes and can only be used once.`,
					'If you did not request this code, you can ignore this email and consider changing your password.',
				].join('\n'),
			});
		};
	}

	const mode = process.env.MFA_EMAIL_DELIVERY?.trim();
	if (!mode) return undefined;
	if (mode !== 'console' || process.env.NODE_ENV === 'production') {
		throw new Error('MFA_EMAIL_DELIVERY=console is supported only outside production.');
	}

	return async ({ email, code, purpose, expiresMinutes }) => {
		console.info(
			`Local MFA ${purpose} code for ${email} (expires in ${expiresMinutes} minutes): ${code}`,
		);
	};
}
