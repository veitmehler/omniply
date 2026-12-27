-- The spend link (apps/api/src/lib/system-health/spend-link.ts): when this server last read the other server's
-- measured spend, and why the last reading failed. Both optional; nothing existing changes.
ALTER TABLE "platform_settings" ADD COLUMN "spendLinkAt" TIMESTAMP(3);
ALTER TABLE "platform_settings" ADD COLUMN "spendLinkError" TEXT;
