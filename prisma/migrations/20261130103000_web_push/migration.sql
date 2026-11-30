CREATE TYPE "WebPushAudience" AS ENUM ('customer', 'staff');

CREATE TABLE "WebPushSubscription" (
    "id" TEXT NOT NULL,
    "tenantId" TEXT NOT NULL,
    "audience" "WebPushAudience" NOT NULL,
    "userId" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "endpoint" TEXT NOT NULL,
    "auth" TEXT NOT NULL,
    "p256dh" TEXT NOT NULL,
    "enabledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WebPushSubscription_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "WebPushDelivery" (
    "subscriptionId" TEXT NOT NULL,
    "eventKey" TEXT NOT NULL,
    "retryAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "sentAt" TIMESTAMP(3),
    CONSTRAINT "WebPushDelivery_pkey" PRIMARY KEY ("subscriptionId", "eventKey"),
    CONSTRAINT "WebPushDelivery_subscriptionId_fkey" FOREIGN KEY ("subscriptionId")
        REFERENCES "WebPushSubscription"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "WebPushSubscription_tenantId_audience_endpoint_key"
    ON "WebPushSubscription"("tenantId", "audience", "endpoint");
CREATE INDEX "WebPushSubscription_tenantId_audience_userId_idx"
    ON "WebPushSubscription"("tenantId", "audience", "userId");
CREATE INDEX "WebPushDelivery_expiresAt_idx" ON "WebPushDelivery"("expiresAt");
