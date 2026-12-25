-- Product brands: one list per business; a product may have one (optional). Existing products keep no brand.
CREATE TABLE `Brand` (
    `id` VARCHAR(191) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `name` VARCHAR(80) NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `Brand_tenantId_name_key`(`tenantId`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `Product` ADD COLUMN `brandId` VARCHAR(191) NULL;
CREATE INDEX `Product_tenantId_brandId_idx` ON `Product`(`tenantId`, `brandId`);

ALTER TABLE `Brand` ADD CONSTRAINT `Brand_tenantId_fkey` FOREIGN KEY (`tenantId`) REFERENCES `Tenant`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `Product` ADD CONSTRAINT `Product_brandId_fkey` FOREIGN KEY (`brandId`) REFERENCES `Brand`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;

-- Undo:
-- ALTER TABLE `Product` DROP FOREIGN KEY `Product_brandId_fkey`;
-- DROP INDEX `Product_tenantId_brandId_idx` ON `Product`;
-- ALTER TABLE `Product` DROP COLUMN `brandId`;
-- DROP TABLE `Brand`;
