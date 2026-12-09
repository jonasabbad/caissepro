-- Product exchanges told apart from plain returns, and what became of each item brought back damaged.
ALTER TABLE `Transaction` ADD COLUMN `exchangeId` VARCHAR(191) NULL;
CREATE INDEX `Transaction_exchangeId_idx` ON `Transaction`(`exchangeId`);

ALTER TABLE `TransactionItem` ADD COLUMN `defectiveStatus` VARCHAR(191) NULL,
    ADD COLUMN `defectiveUpdatedAt` DATETIME(3) NULL,
    ADD COLUMN `defectiveNote` TEXT NULL;

-- Exchanges already recorded: tag their return and their replacement sale.
UPDATE `Transaction` t JOIN `Exchange` e ON t.`id` = e.`returnTransactionId` SET t.`exchangeId` = e.`id`;
UPDATE `Transaction` t JOIN `Exchange` e ON t.`id` = e.`saleTransactionId` SET t.`exchangeId` = e.`id`;

-- Damaged lines already recorded: a product was written off; a device is still quarantined, back on sale, or sent
-- back to its supplier after the return.
UPDATE `TransactionItem` i JOIN `Transaction` t ON t.`id` = i.`transactionId`
  SET i.`defectiveStatus` = 'written_off', i.`defectiveUpdatedAt` = t.`createdAt`
  WHERE t.`type` = 'return' AND i.`returnCondition` = 'damaged' AND i.`soldUnitId` IS NULL;
UPDATE `TransactionItem` i JOIN `Transaction` t ON t.`id` = i.`transactionId` JOIN `SoldUnit` u ON u.`id` = i.`soldUnitId`
  SET i.`defectiveStatus` = CASE
        WHEN u.`returnedToSupplierAt` IS NOT NULL AND u.`returnedToSupplierAt` >= t.`createdAt` THEN 'returned_to_supplier'
        WHEN u.`defectiveAt` IS NOT NULL THEN 'quarantined'
        ELSE 'released' END,
      i.`defectiveUpdatedAt` = COALESCE(u.`returnedToSupplierAt`, t.`createdAt`)
  WHERE t.`type` = 'return' AND i.`returnCondition` = 'damaged';
