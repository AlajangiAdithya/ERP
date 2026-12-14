-- Gate pass receipt that Accounts uploads at the invoice step; attached to every
-- download of the gate pass PDF.
-- IF NOT EXISTS: deploy/deploy.sh runs `prisma db push`, which may already have
-- added these columns before `migrate deploy` gets to this file.
ALTER TABLE "GatePass"
  ADD COLUMN IF NOT EXISTS "accountsReceiptUrl"  TEXT,
  ADD COLUMN IF NOT EXISTS "accountsReceiptName" TEXT,
  ADD COLUMN IF NOT EXISTS "accountsReceiptAt"   TIMESTAMP(3);
