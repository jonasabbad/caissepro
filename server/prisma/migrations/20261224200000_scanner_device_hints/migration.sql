-- Authorized phones: what the phone's browser says about the device (Android model and version, iPad touch screen),
-- kept as reported. Filled when a phone pairs and refreshed each time it connects (phones paired before included).
ALTER TABLE `ScannerDevice` ADD COLUMN `hints` VARCHAR(300) NULL;

-- Undo:
-- ALTER TABLE `ScannerDevice` DROP COLUMN `hints`;
