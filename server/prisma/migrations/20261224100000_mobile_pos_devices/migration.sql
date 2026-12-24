-- Mobile POS: a paired phone may also sell (as the user who authorized it), in the store chosen when it was paired.
-- Existing phones keep scanning only (canSell false) until a manager allows sales from a computer.
ALTER TABLE `ScannerDevice` ADD COLUMN `canSell` BOOLEAN NOT NULL DEFAULT false, ADD COLUMN `storeId` VARCHAR(191) NULL;
ALTER TABLE `ScannerPairing` ADD COLUMN `canSell` BOOLEAN NOT NULL DEFAULT false, ADD COLUMN `storeId` VARCHAR(191) NULL;

-- Undo:
-- ALTER TABLE `ScannerDevice` DROP COLUMN `canSell`, DROP COLUMN `storeId`;
-- ALTER TABLE `ScannerPairing` DROP COLUMN `canSell`, DROP COLUMN `storeId`;
