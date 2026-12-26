-- The saved pricing text still promised SSLCommerz and card payments, which the site doesn't take.
-- Only that exact old wording is replaced, so text an admin has changed since is left alone.
UPDATE `page_contents`
SET `content` = JSON_SET(`content`, '$.footer', 'Pay with bKash, Nagad or Rocket'),
    `updatedAt` = UTC_TIMESTAMP(3)
WHERE `pageId` = 'pricing'
  AND JSON_UNQUOTE(JSON_EXTRACT(`content`, '$.footer')) = 'Pay with bKash, Nagad, SSLCommerz, or any Bangladeshi card';

UPDATE `page_contents`
SET `content` = JSON_SET(`content`, '$.paymentMethods', 'bKash, Nagad, Rocket'),
    `updatedAt` = UTC_TIMESTAMP(3)
WHERE `pageId` = 'pricing'
  AND JSON_UNQUOTE(JSON_EXTRACT(`content`, '$.paymentMethods')) = 'bKash, Nagad, SSLCommerz';
