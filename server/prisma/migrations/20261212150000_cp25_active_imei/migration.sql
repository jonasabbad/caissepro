-- CP-25 (Security Batch 4, approved by the owner on 2026-12-12): one IMEI in stock only once per business.
--
-- "In stock" = not sold and not sent back to the supplier (reserved and defective phones are in stock). The column is
-- computed by the database from the existing fields and never written by the app. Sold and returned devices get NULL,
-- and NULLs never collide in a unique key, so every past device record stays valid: buy-backs, repeated sales and
-- history are allowed. IMEIs are compared by their digits only ("35 6789…" = "356789…").
--
-- Before running it in production: run CP-25-DUPLICATE-IMEI-AUDIT.sql (read-only). If any business has two devices
-- in stock with the same IMEI, this migration stops with "Duplicate entry … for key 'SoldUnit_tenantId_activeImei_key'"
-- and changes nothing (one ALTER, applied whole or not at all); those devices are then resolved by the owner first.
--
-- Prisma does not describe computed columns: schema.prisma does not list it (see the comment on model SoldUnit).
-- Undo, if ever needed (the previous app version does not use the column):
--   ALTER TABLE `SoldUnit` DROP INDEX `SoldUnit_tenantId_activeImei_key`, DROP COLUMN `activeImei`;
ALTER TABLE `SoldUnit`
  ADD COLUMN `activeImei` VARCHAR(191)
    AS (IF(`soldAt` IS NULL AND `returnedToSupplierAt` IS NULL, NULLIF(REGEXP_REPLACE(`imei`, '[^0-9]', ''), ''), NULL)) PERSISTENT,
  ADD UNIQUE INDEX `SoldUnit_tenantId_activeImei_key` (`tenantId`, `activeImei`);
