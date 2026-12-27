-- The name the wallet app shows for each payment number (Admin -> Payments), shown at checkout so
-- customers can check who they are paying before they send money. Empty until an admin enters it.

-- AlterTable
ALTER TABLE `payment_configs` ADD COLUMN `accountName` VARCHAR(80) NOT NULL DEFAULT '';
