-- Batch 5 (CP-13, H-06): two new columns on accounts. No existing row changes.
-- sessionVersion: raised on password change, reset, role change and sign out; access tokens carry it, so older
--   tokens stop working at once. Tokens made before this version carry none: everyone signs in again once.
-- signInLockedAt: last time too many wrong passwords locked this account's sign-in; shown to the business admin.
-- Undo: ALTER TABLE `User` DROP COLUMN `sessionVersion`, DROP COLUMN `signInLockedAt`;
ALTER TABLE `User` ADD COLUMN `sessionVersion` INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN `signInLockedAt` DATETIME(3) NULL;
