-- Customer reviews: written by signed-in users about their own use of the site (one per account),
-- checked by an admin (Admin -> Reviews) and then shown on the public pages.

-- CreateTable
CREATE TABLE IF NOT EXISTS `reviews` (
    `id` VARCHAR(36) NOT NULL,
    `userId` VARCHAR(36) NOT NULL,
    `rating` INTEGER NOT NULL,
    `text` TEXT NOT NULL,
    `displayName` VARCHAR(60) NOT NULL,
    `detail` VARCHAR(80) NOT NULL DEFAULT '',
    `language` ENUM('en', 'bn') NOT NULL DEFAULT 'en',
    `status` ENUM('pending', 'published', 'hidden') NOT NULL DEFAULT 'pending',
    `hiddenReason` ENUM('spam', 'abusive', 'private_info', 'not_genuine') NULL,
    `reply` TEXT NULL,
    `publishedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    UNIQUE INDEX `reviews_userId_key`(`userId`),
    INDEX `reviews_status_publishedAt_idx`(`status`, `publishedAt`),
    PRIMARY KEY (`id`),
    CONSTRAINT `reviews_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `users`(`id`) ON DELETE CASCADE ON UPDATE CASCADE
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
