-- Expected completion of a repair may now have a time. Existing repairs only had a day: they keep `false`, so no time
-- is ever shown for them (the stored hour was only the browser's midday). Adds a column, changes no existing data.
ALTER TABLE `Repair` ADD COLUMN `estimatedHasTime` BOOLEAN NOT NULL DEFAULT false;
