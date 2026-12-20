-- AlterTable
-- Phase 10: who started a run, from the verified token, so deferred work keeps an
-- identity without keeping the token itself. All nullable and additive: existing
-- runs keep NULL, nothing is backfilled.
-- sub: stable Keycloak user id. session_id: SSO session (sid). client_id: the
-- client that requested the token (azp). parent_run_id: the spawning run, on
-- sub-agent runs only (no foreign key, see schema.prisma).
ALTER TABLE "Run" ADD COLUMN "sub" TEXT;
ALTER TABLE "Run" ADD COLUMN "session_id" TEXT;
ALTER TABLE "Run" ADD COLUMN "client_id" TEXT;
ALTER TABLE "Run" ADD COLUMN "parent_run_id" TEXT;
