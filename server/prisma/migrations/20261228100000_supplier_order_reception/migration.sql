-- Supplier order reception: actual price kept apart from the ordered one, and orders closed with missing items.
ALTER TABLE `SupplierOrder` ADD COLUMN `closedAt` DATETIME(3) NULL;
ALTER TABLE `SupplierOrderItem` ADD COLUMN `orderedUnitCost` DECIMAL(65, 30) NULL;
