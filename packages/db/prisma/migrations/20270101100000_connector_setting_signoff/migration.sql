-- A sign-off request can now carry a change to a setting (client AI connector, settings round, 2027-01-01).
-- AlterTable
ALTER TABLE "connector_approvals" ADD COLUMN "payload" JSONB;
