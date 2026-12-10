-- Platform connector (plan muse-connector): one endpoint for reviewed directories such as Meta Muse.
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "agentDirectoryEnabled" BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE "agent_appointments" ADD COLUMN IF NOT EXISTS "phoneE164" TEXT;
ALTER TABLE "agent_appointments" ADD COLUMN IF NOT EXISTS "patientName" TEXT;
ALTER TABLE "agent_appointments" ADD COLUMN IF NOT EXISTS "source" TEXT;
ALTER TABLE "agent_appointments" ADD COLUMN IF NOT EXISTS "serviceKey" TEXT;
ALTER TABLE "agent_appointments" ADD COLUMN IF NOT EXISTS "practitioner" TEXT;
CREATE INDEX IF NOT EXISTS "agent_appointments_accountId_startTime_idx" ON "agent_appointments"("accountId", "startTime");

CREATE TABLE IF NOT EXISTS "agent_platform_keys" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "keyHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMP(3),
    "lastUsedAt" TIMESTAMP(3),

    CONSTRAINT "agent_platform_keys_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "agent_platform_keys_keyHash_key" ON "agent_platform_keys"("keyHash");
