-- Authorized phones: a model set by hand on a computer, for phones whose browser never tells it (iPhone, iPad).
ALTER TABLE `ScannerDevice` ADD COLUMN `model` VARCHAR(60) NULL;

-- Undo:
-- ALTER TABLE `ScannerDevice` DROP COLUMN `model`;
