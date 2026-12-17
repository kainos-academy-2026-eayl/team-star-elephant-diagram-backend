-- CreateTable
CREATE TABLE "AdminSsoIdentity" (
    "admin_id" INTEGER NOT NULL,
    "tenant_id" UUID NOT NULL,
    "object_id" UUID NOT NULL,
    "linked_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AdminSsoIdentity_pkey" PRIMARY KEY ("admin_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "AdminSsoIdentity_tenant_id_object_id_key" ON "AdminSsoIdentity"("tenant_id", "object_id");

-- AddForeignKey
ALTER TABLE "AdminSsoIdentity" ADD CONSTRAINT "AdminSsoIdentity_admin_id_fkey" FOREIGN KEY ("admin_id") REFERENCES "AdminUser"("adminId") ON DELETE CASCADE ON UPDATE CASCADE;

-- Revoke existing password-authenticated admin refresh sessions so staff must re-authenticate via SSO + MFA.
UPDATE "RefreshSession"
SET "revokedAt" = CURRENT_TIMESTAMP
WHERE "principalKind" = 'admin'
  AND "revokedAt" IS NULL;
