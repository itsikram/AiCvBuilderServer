-- Manual payments by bKash, Nagad and Rocket: the Rocket provider, the number the customer paid
-- from, and what kind of account each payment number is (it decides "Send Money", "Payment" or
-- "Cash Out" in the instructions).
-- AlterTable
ALTER TABLE `payments` MODIFY `provider` ENUM('sslcommerz', 'bkash', 'nagad', 'rocket') NOT NULL,
    ADD COLUMN `senderNumber` VARCHAR(20) NULL;

-- AlterTable
ALTER TABLE `payment_configs` MODIFY `provider` ENUM('sslcommerz', 'bkash', 'nagad', 'rocket') NOT NULL DEFAULT 'bkash',
    ADD COLUMN `accountType` ENUM('personal', 'merchant', 'agent') NOT NULL DEFAULT 'personal';
