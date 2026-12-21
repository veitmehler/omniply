-- The plan of a newsletter issue: each section's scene and comparison, and which personal material its letter
-- used (apps/api/src/newsletter/issue-plan.ts). Read back for the next issues so that they do not repeat it.
ALTER TABLE "newsletters" ADD COLUMN IF NOT EXISTS "plan" JSONB;
