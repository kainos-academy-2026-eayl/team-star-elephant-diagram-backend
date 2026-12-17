export interface NewUser {
  forename: string;
  surname: string;
  email: string;
  passwordHash: string;
  createdAt: Date;
  modifiedAt: Date;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postcode: string;
}

export interface CreatedUser {
  userId: number;
  forename: string;
  surname: string;
  email: string;
  createdAt: Date;
  modifiedAt: Date;
  addressLine1: string;
  addressLine2: string;
  city: string;
  postcode: string;
}

export interface ShippingAddress {
  addressLine1: string;
  addressLine2?: string;
  city: string;
  postcode: string;
}

export type UserStatus = 'ACTIVE' | 'SUSPENDED';

export type MfaMethod = 'EMAIL' | 'TOTP';

export interface User extends NewUser {
  userId: number;
  email: string;
  passwordHash: string;
  status: UserStatus;
  mfaEnabled?: boolean;
  mfaMethod?: MfaMethod | null;
  mfaTotpSecretEncrypted?: string | null;
  mfaLastTotpStep?: number | null;
  mfaEnabledAt?: Date | null;
}
