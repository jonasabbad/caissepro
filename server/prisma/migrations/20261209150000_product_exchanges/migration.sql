-- Product exchanges at the till, and quarantine of devices a customer brought back as not working.
ALTER TABLE `SoldUnit` ADD COLUMN `defectiveAt` DATETIME(3) NULL,
    ADD COLUMN `defectiveReason` TEXT NULL;

CREATE TABLE `Exchange` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NULL,
    `exchangeNumber` VARCHAR(191) NOT NULL,
    `originalTransactionId` VARCHAR(191) NOT NULL,
    `returnTransactionId` VARCHAR(191) NOT NULL,
    `saleTransactionId` VARCHAR(191) NOT NULL,
    `customerId` VARCHAR(191) NULL,
    `userId` VARCHAR(191) NOT NULL,
    `employeeId` VARCHAR(191) NULL,
    `reason` VARCHAR(191) NOT NULL,
    `reasonNote` TEXT NULL,
    `returnedValue` DECIMAL(65, 30) NOT NULL,
    `replacementTotal` DECIMAL(65, 30) NOT NULL,
    `discountAmount` DECIMAL(65, 30) NOT NULL DEFAULT 0,
    `balance` DECIMAL(65, 30) NOT NULL,
    `settlementMethod` VARCHAR(191) NULL,
    `settlementReference` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `Exchange_exchangeNumber_key`(`exchangeNumber`),
    INDEX `Exchange_tenantId_createdAt_idx`(`tenantId`, `createdAt`),
    INDEX `Exchange_originalTransactionId_idx`(`originalTransactionId`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
