-- Refunds and returns. Additive only: new nullable columns and two new tables; no existing data changed.
-- AlterTable
ALTER TABLE `SoldUnit` ADD COLUMN `returnedToSupplierAt` DATETIME(3) NULL,
    ADD COLUMN `supplierReturnId` VARCHAR(191) NULL;

-- AlterTable
ALTER TABLE `Transaction` ADD COLUMN `returnReason` TEXT NULL;

-- AlterTable
ALTER TABLE `TransactionItem` ADD COLUMN `returnCondition` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `SupplierReturn` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NULL,
    `supplierId` VARCHAR(191) NOT NULL,
    `number` VARCHAR(191) NOT NULL,
    `supplierOrderId` VARCHAR(191) NULL,
    `supplierInvoiceId` VARCHAR(191) NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'pending',
    `reason` TEXT NOT NULL,
    `notes` TEXT NULL,
    `totalValue` DECIMAL(65, 30) NOT NULL DEFAULT 0,
    `refundedAmount` DECIMAL(65, 30) NOT NULL DEFAULT 0,
    `creditedAmount` DECIMAL(65, 30) NOT NULL DEFAULT 0,
    `replacedValue` DECIMAL(65, 30) NOT NULL DEFAULT 0,
    `settlements` TEXT NOT NULL DEFAULT '[]',
    `createdBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,
    `settledAt` DATETIME(3) NULL,
    `cancelledAt` DATETIME(3) NULL,
    `cancelReason` TEXT NULL,

    INDEX `SupplierReturn_tenantId_createdAt_idx`(`tenantId`, `createdAt`),
    INDEX `SupplierReturn_tenantId_supplierId_idx`(`tenantId`, `supplierId`),
    INDEX `SupplierReturn_supplierOrderId_idx`(`supplierOrderId`),
    UNIQUE INDEX `SupplierReturn_tenantId_number_key`(`tenantId`, `number`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `SupplierReturnItem` (
    `id` VARCHAR(191) NOT NULL,
    `returnId` VARCHAR(191) NOT NULL,
    `orderItemId` VARCHAR(191) NULL,
    `invoiceItemId` VARCHAR(191) NULL,
    `productId` VARCHAR(191) NULL,
    `soldUnitId` VARCHAR(191) NULL,
    `productName` VARCHAR(191) NOT NULL,
    `imei` VARCHAR(191) NULL,
    `quantity` INTEGER NOT NULL,
    `unitCost` DECIMAL(65, 30) NOT NULL,
    `total` DECIMAL(65, 30) NOT NULL,
    `replacedQuantity` INTEGER NOT NULL DEFAULT 0,
    `replacementUnitId` VARCHAR(191) NULL,

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `SupplierReturnItem` ADD CONSTRAINT `SupplierReturnItem_returnId_fkey` FOREIGN KEY (`returnId`) REFERENCES `SupplierReturn`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

