-- Product warranty (Garantie). Only new, empty columns: no existing row changes.
-- Product.warrantyValue / warrantyUnit: the warranty given with the product (unit: day | month | year); empty = none.
-- TransactionItem.warranty*: the warranty as it was when sold (product, or the device's own), and the last day it
--   covers. Kept on the sale so receipts and reprints never change when a product's warranty is changed later.
-- Undo: ALTER TABLE `Product` DROP COLUMN `warrantyValue`, DROP COLUMN `warrantyUnit`;
--       ALTER TABLE `TransactionItem` DROP COLUMN `warrantyValue`, DROP COLUMN `warrantyUnit`, DROP COLUMN `warrantyExpiresAt`;
ALTER TABLE `Product` ADD COLUMN `warrantyValue` INTEGER NULL,
    ADD COLUMN `warrantyUnit` VARCHAR(191) NULL;
ALTER TABLE `TransactionItem` ADD COLUMN `warrantyValue` INTEGER NULL,
    ADD COLUMN `warrantyUnit` VARCHAR(191) NULL,
    ADD COLUMN `warrantyExpiresAt` DATETIME(3) NULL;
