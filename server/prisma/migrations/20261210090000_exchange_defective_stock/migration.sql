-- Product exchanges: a damaged product brought back is now kept in the shop's defective stock at its cost (no loss)
-- until a manager puts it back on sale or writes it off. Exchanges recorded before this wrote it off at once; they are
-- brought in line here. Plain returns are not touched (still written off at once).

-- 1. The exchange's return line takes back the cost its sale recorded, and the item waits in defective stock.
UPDATE `TransactionItem` i
  JOIN `Transaction` t ON t.`id` = i.`transactionId`
  JOIN `TransactionItem` o ON o.`id` = i.`originalItemId`
  SET i.`costPrice` = o.`costPrice`,
      i.`profit` = o.`costPrice` * i.`quantity` - i.`totalPrice`,
      i.`defectiveStatus` = 'quarantined',
      i.`defectiveUpdatedAt` = t.`createdAt`
  WHERE t.`type` = 'return' AND t.`exchangeId` IS NOT NULL
    AND i.`returnCondition` = 'damaged' AND i.`soldUnitId` IS NULL
    AND i.`defectiveStatus` = 'written_off' AND i.`costPrice` = 0;

-- 2. Those returns' totals follow their lines (profit = cost taken back − value credited).
UPDATE `Transaction` t
  JOIN (SELECT `transactionId`, SUM(`costPrice` * `quantity`) AS cost FROM `TransactionItem` GROUP BY `transactionId`) s ON s.`transactionId` = t.`id`
  SET t.`totalCost` = s.cost, t.`totalProfit` = s.cost - t.`totalAmount`
  WHERE t.`type` = 'return' AND t.`exchangeId` IS NOT NULL;

-- 3. Their stock movement: moved to defective stock, not breakage (the sellable quantity is the same).
UPDATE `InventoryMovement` m
  JOIN `Transaction` t ON t.`transactionNumber` = m.`reference` AND t.`tenantId` = m.`tenantId`
  SET m.`type` = 'defective', m.`notes` = REPLACE(m.`notes`, 'Retour client défectueux', 'Mis en stock défectueux')
  WHERE m.`type` = 'damage' AND t.`type` = 'return' AND t.`exchangeId` IS NOT NULL;
