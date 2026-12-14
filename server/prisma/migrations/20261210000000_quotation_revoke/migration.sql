-- Purchase can revoke an approved quotation while its POs are still unplaced
-- drafts, so a better late quote can be sent for fresh admin approval.
-- IF NOT EXISTS: deploy/deploy.sh runs `prisma db push`, which may already have
-- added these columns before `migrate deploy` gets to this file.
ALTER TABLE "Quotation"
  ADD COLUMN IF NOT EXISTS "revokedAt"    TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "revokedById"  TEXT,
  ADD COLUMN IF NOT EXISTS "revokeReason" TEXT,
  ADD COLUMN IF NOT EXISTS "revokeCount"  INTEGER NOT NULL DEFAULT 0;
