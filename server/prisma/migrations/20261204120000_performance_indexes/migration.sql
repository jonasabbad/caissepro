-- Lookups that scanned whole tables on a busy shop: sale lines by device / product, devices by date / sale,
-- repairs by device and by income date, supplier orders and customer payments by date.
CREATE INDEX `TransactionItem_soldUnitId_idx` ON `TransactionItem`(`soldUnitId`);
CREATE INDEX `TransactionItem_productId_idx` ON `TransactionItem`(`productId`);
CREATE INDEX `SoldUnit_tenantId_createdAt_idx` ON `SoldUnit`(`tenantId`, `createdAt`);
CREATE INDEX `SoldUnit_transactionId_idx` ON `SoldUnit`(`transactionId`);
CREATE INDEX `Repair_tenantId_realizedAt_idx` ON `Repair`(`tenantId`, `realizedAt`);
CREATE INDEX `Repair_soldUnitId_idx` ON `Repair`(`soldUnitId`);
CREATE INDEX `SupplierOrder_tenantId_createdAt_idx` ON `SupplierOrder`(`tenantId`, `createdAt`);
CREATE INDEX `CustomerPayment_tenantId_createdAt_idx` ON `CustomerPayment`(`tenantId`, `createdAt`);
