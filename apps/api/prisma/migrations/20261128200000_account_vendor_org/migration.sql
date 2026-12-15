-- Which subscription an account's login is (src/subscriptions.ts): logins of one subscription on
-- several computers share its usage and its limits. Only adds: older APIs neither read nor write it.
ALTER TABLE "Account" ADD COLUMN "vendorOrg" TEXT;
