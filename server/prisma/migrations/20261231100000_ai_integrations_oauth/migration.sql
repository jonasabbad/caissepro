-- AlterTable
ALTER TABLE `Integration` ADD COLUMN `oauthClientId` VARCHAR(36) NULL,
    MODIFY `keyHash` VARCHAR(64) NULL;

-- CreateTable
CREATE TABLE `OAuthClient` (
    `id` VARCHAR(191) NOT NULL,
    `name` VARCHAR(100) NOT NULL,
    `redirectUris` TEXT NOT NULL,
    `authMethod` VARCHAR(30) NOT NULL DEFAULT 'none',
    `clientSecretHash` VARCHAR(64) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthCode` (
    `id` VARCHAR(191) NOT NULL,
    `codeHash` VARCHAR(64) NOT NULL,
    `clientId` VARCHAR(36) NOT NULL,
    `integrationId` VARCHAR(36) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `redirectUri` TEXT NOT NULL,
    `codeChallenge` VARCHAR(128) NOT NULL,
    `resource` VARCHAR(300) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `OAuthCode_codeHash_key`(`codeHash`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `OAuthToken` (
    `id` VARCHAR(191) NOT NULL,
    `tokenHash` VARCHAR(64) NOT NULL,
    `kind` VARCHAR(10) NOT NULL,
    `family` VARCHAR(36) NOT NULL,
    `clientId` VARCHAR(36) NOT NULL,
    `integrationId` VARCHAR(36) NOT NULL,
    `tenantId` VARCHAR(191) NOT NULL,
    `resource` VARCHAR(300) NOT NULL,
    `expiresAt` DATETIME(3) NOT NULL,
    `usedAt` DATETIME(3) NULL,
    `revokedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `OAuthToken_tokenHash_key`(`tokenHash`),
    INDEX `OAuthToken_integrationId_idx`(`integrationId`),
    INDEX `OAuthToken_family_idx`(`family`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

