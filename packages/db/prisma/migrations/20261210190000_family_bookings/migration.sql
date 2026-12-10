-- Family bookings through the agent links (plan muse-connector): the parent's contact beside the patient's.
ALTER TABLE "agent_appointments" ADD COLUMN IF NOT EXISTS "guardianContactId" TEXT;
