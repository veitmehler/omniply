-- CreateTable
CREATE TABLE "content_versions" (
    "id" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connectionId" TEXT,
    "summary" TEXT,
    "before" JSONB NOT NULL,
    "afterHash" TEXT NOT NULL,
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "content_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_approvals" (
    "tokenHash" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "clientName" TEXT NOT NULL,
    "targetKind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "usedAt" TIMESTAMP(3),
    "usedByUserId" TEXT,

    CONSTRAINT "connector_approvals_pkey" PRIMARY KEY ("tokenHash")
);

-- CreateIndex
CREATE INDEX "content_versions_targetKind_targetId_createdAt_idx" ON "content_versions"("targetKind", "targetId", "createdAt");

-- CreateIndex
CREATE INDEX "connector_approvals_accountId_createdAt_idx" ON "connector_approvals"("accountId", "createdAt");

-- CreateIndex
CREATE INDEX "connector_approvals_targetKind_targetId_idx" ON "connector_approvals"("targetKind", "targetId");
