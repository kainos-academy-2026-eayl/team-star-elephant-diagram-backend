-- CreateEnum
CREATE TYPE "MfaMethod" AS ENUM ('EMAIL', 'TOTP');

-- AlterTable
ALTER TABLE "User"
ADD COLUMN "mfa_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "mfa_method" "MfaMethod",
ADD COLUMN "mfa_totp_secret_encrypted" TEXT,
ADD COLUMN "mfa_last_totp_step" INTEGER,
ADD COLUMN "mfa_enabled_at" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "MfaSetup" (
    "user_id" INTEGER NOT NULL,
    "method" "MfaMethod" NOT NULL,
    "totp_secret_encrypted" TEXT,
    "code_hash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "last_sent_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MfaSetup_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "MfaLoginChallenge" (
    "id" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "method" "MfaMethod" NOT NULL,
    "code_hash" TEXT,
    "code_expires_at" TIMESTAMP(3),
    "last_sent_at" TIMESTAMP(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL DEFAULT 5,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "consumed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MfaLoginChallenge_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "MfaRecoveryCode" (
    "id" TEXT NOT NULL,
    "user_id" INTEGER NOT NULL,
    "code_hash" TEXT NOT NULL,
    "used_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MfaRecoveryCode_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "MfaLoginChallenge_user_id_idx" ON "MfaLoginChallenge"("user_id");

-- CreateIndex
CREATE INDEX "MfaLoginChallenge_expires_at_idx" ON "MfaLoginChallenge"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "MfaRecoveryCode_user_id_code_hash_key" ON "MfaRecoveryCode"("user_id", "code_hash");

-- CreateIndex
CREATE INDEX "MfaRecoveryCode_user_id_used_at_idx" ON "MfaRecoveryCode"("user_id", "used_at");

-- AddForeignKey
ALTER TABLE "MfaSetup" ADD CONSTRAINT "MfaSetup_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MfaLoginChallenge" ADD CONSTRAINT "MfaLoginChallenge_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("userId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "MfaRecoveryCode" ADD CONSTRAINT "MfaRecoveryCode_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("userId") ON DELETE CASCADE ON UPDATE CASCADE;
