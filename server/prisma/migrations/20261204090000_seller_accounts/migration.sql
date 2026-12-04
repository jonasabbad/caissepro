-- Seller accounts: phone and per-module permissions on users. Additive only: two nullable columns, no existing data changed.
-- AlterTable
ALTER TABLE `User` ADD COLUMN `permissions` TEXT NULL,
    ADD COLUMN `phone` VARCHAR(191) NULL;

