-- AlterTable
ALTER TABLE "accounts" ADD COLUMN     "aiConnectorEnabled" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "connector_clients" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "redirectUris" TEXT[],
    "metadataJson" JSONB,
    "fetchedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_clients_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_connections" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "scopes" TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastUsedAt" TIMESTAMP(3),
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "connector_connections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_tokens" (
    "id" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "accessHash" TEXT NOT NULL,
    "accessExpiresAt" TIMESTAMP(3) NOT NULL,
    "refreshHash" TEXT,
    "refreshExpiresAt" TIMESTAMP(3),
    "rotatedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_tokens_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_auth_requests" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "state" TEXT,
    "codeChallenge" TEXT NOT NULL,
    "scopesAsked" TEXT[],
    "resource" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_auth_requests_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_auth_codes" (
    "codeHash" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "redirectUri" TEXT NOT NULL,
    "codeChallenge" TEXT NOT NULL,
    "scopes" TEXT[],
    "resource" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "connectionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_auth_codes_pkey" PRIMARY KEY ("codeHash")
);

-- CreateTable
CREATE TABLE "connector_email_codes" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "codeHash" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "usedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_email_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_sessions" (
    "sessionHash" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeenAt" TIMESTAMP(3),

    CONSTRAINT "connector_sessions_pkey" PRIMARY KEY ("sessionHash")
);

-- CreateIndex
CREATE INDEX "connector_connections_accountId_revokedAt_idx" ON "connector_connections"("accountId", "revokedAt");

-- CreateIndex
CREATE INDEX "connector_connections_userId_idx" ON "connector_connections"("userId");

-- CreateIndex
CREATE UNIQUE INDEX "connector_tokens_accessHash_key" ON "connector_tokens"("accessHash");

-- CreateIndex
CREATE UNIQUE INDEX "connector_tokens_refreshHash_key" ON "connector_tokens"("refreshHash");

-- CreateIndex
CREATE INDEX "connector_tokens_connectionId_idx" ON "connector_tokens"("connectionId");

-- CreateIndex
CREATE INDEX "connector_auth_requests_expiresAt_idx" ON "connector_auth_requests"("expiresAt");

-- CreateIndex
CREATE INDEX "connector_auth_codes_expiresAt_idx" ON "connector_auth_codes"("expiresAt");

-- CreateIndex
CREATE INDEX "connector_email_codes_userId_createdAt_idx" ON "connector_email_codes"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "connector_sessions_userId_idx" ON "connector_sessions"("userId");

-- CreateIndex
CREATE INDEX "connector_sessions_expiresAt_idx" ON "connector_sessions"("expiresAt");

-- AddForeignKey
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_connections" ADD CONSTRAINT "connector_connections_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "connector_clients"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_tokens" ADD CONSTRAINT "connector_tokens_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "connector_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;

