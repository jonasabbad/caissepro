-- Repair refunds: money given back on a completed and paid repair, in a table of its own. Three columns are added to
-- Repair (0 refunded, no refund status, not a reopening for every existing repair); no existing value is changed.
-- AlterTable
ALTER TABLE `Repair` ADD COLUMN `amountRefunded` DECIMAL(65, 30) NOT NULL DEFAULT 0,
    ADD COLUMN `refundStatus` VARCHAR(191) NULL,
    ADD COLUMN `reopenedFromId` VARCHAR(191) NULL;

-- CreateTable
CREATE TABLE `RepairRefund` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `storeId` VARCHAR(191) NULL,
    `repairId` VARCHAR(191) NOT NULL,
    `refundNumber` VARCHAR(191) NOT NULL,
    `amount` DECIMAL(65, 30) NOT NULL,
    `method` VARCHAR(191) NOT NULL,
    `reference` VARCHAR(191) NULL,
    `reason` TEXT NOT NULL,
    `refundedAt` DATETIME(3) NOT NULL,
    `createdBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `RepairRefund_tenantId_refundedAt_idx`(`tenantId`, `refundedAt`),
    INDEX `RepairRefund_repairId_idx`(`repairId`),
    UNIQUE INDEX `RepairRefund_tenantId_refundNumber_key`(`tenantId`, `refundNumber`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Repair_reopenedFromId_idx` ON `Repair`(`reopenedFromId`);

-- AddForeignKey
ALTER TABLE `RepairRefund` ADD CONSTRAINT `RepairRefund_repairId_fkey` FOREIGN KEY (`repairId`) REFERENCES `Repair`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;

