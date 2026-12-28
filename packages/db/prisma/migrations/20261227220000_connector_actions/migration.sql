-- CreateTable
CREATE TABLE "connector_actions" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "clientName" TEXT NOT NULL,
    "tool" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "ok" BOOLEAN NOT NULL,
    "summary" TEXT,
    "targetKind" TEXT,
    "targetId" TEXT,
    "before" TEXT,
    "after" TEXT,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "connector_actions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "connector_allowances" (
    "accountId" TEXT NOT NULL,
    "day" TEXT NOT NULL,
    "used" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "connector_allowances_pkey" PRIMARY KEY ("accountId","day")
);

-- CreateIndex
CREATE INDEX "connector_actions_accountId_at_idx" ON "connector_actions"("accountId", "at");

-- CreateIndex
CREATE INDEX "connector_actions_connectionId_at_idx" ON "connector_actions"("connectionId", "at");

