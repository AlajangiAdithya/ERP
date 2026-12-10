-- Purchase can revoke an approved quotation while its POs are still unplaced
-- drafts, so a better late quote can be sent for fresh admin approval.
ALTER TABLE "Quotation"
  ADD COLUMN "revokedAt"    TIMESTAMP(3),
  ADD COLUMN "revokedById"  TEXT,
  ADD COLUMN "revokeReason" TEXT,
  ADD COLUMN "revokeCount"  INTEGER NOT NULL DEFAULT 0;
