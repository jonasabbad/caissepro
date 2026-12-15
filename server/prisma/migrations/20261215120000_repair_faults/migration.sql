-- Reported problems (pannes signalées) of repairs, kept apart from the technician's diagnosis.
-- Adds a column and two new tables; no existing data is changed. Each business gets the default fault catalog the
-- first time it is read (unique tenantId + code: never added twice).

ALTER TABLE `Repair` ADD COLUMN `reportedFaults` TEXT NULL;

CREATE TABLE `RepairFaultCategory` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NULL,
    `name` VARCHAR(191) NULL,
    `sortOrder` INTEGER NOT NULL DEFAULT 0,
    `archivedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `RepairFaultCategory_tenantId_idx`(`tenantId`),
    UNIQUE INDEX `RepairFaultCategory_tenantId_code_key`(`tenantId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `RepairFault` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `categoryId` VARCHAR(191) NOT NULL,
    `code` VARCHAR(191) NULL,
    `name` VARCHAR(191) NULL,
    `isCustom` BOOLEAN NOT NULL DEFAULT false,
    `enabled` BOOLEAN NOT NULL DEFAULT true,
    `sortOrder` INTEGER NOT NULL DEFAULT 0,
    `archivedAt` DATETIME(3) NULL,
    `createdBy` VARCHAR(191) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `RepairFault_tenantId_categoryId_idx`(`tenantId`, `categoryId`),
    UNIQUE INDEX `RepairFault_tenantId_code_key`(`tenantId`, `code`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `RepairFaultCategory` ADD CONSTRAINT `RepairFaultCategory_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `RepairFault` ADD CONSTRAINT `RepairFault_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `RepairFault` ADD CONSTRAINT `RepairFault_categoryId_fkey` FOREIGN KEY (`categoryId`) REFERENCES `RepairFaultCategory`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
