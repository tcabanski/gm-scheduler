-- Standalone scheduler state; preserve existing campaign and slot identities.
BEGIN;
-- Only one active identity per campaign; retired cast remain historical.
CREATE UNIQUE INDEX "CastMember_active_discordId_key" ON "CastMember"("campaignId", "discordId") WHERE NOT "retired" AND "discordId" IS NOT NULL;

CREATE TABLE "Absence" (
    "slotId" TEXT NOT NULL,
    "castId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "private" BOOLEAN NOT NULL,
    CONSTRAINT "Absence_pkey" PRIMARY KEY ("slotId", "castId")
);
CREATE INDEX "Absence_castId_idx" ON "Absence"("castId");

CREATE TABLE "DiscordGuild" (
    "guildId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "hour" INTEGER NOT NULL,
    CONSTRAINT "DiscordGuild_pkey" PRIMARY KEY ("guildId")
);

CREATE TABLE "DiscordPreference" (
    "accountId" TEXT NOT NULL,
    "enabled" BOOLEAN NOT NULL DEFAULT false,
    "failed" BOOLEAN NOT NULL DEFAULT false,
    "enabledAt" TIMESTAMPTZ(3),
    CONSTRAINT "DiscordPreference_pkey" PRIMARY KEY ("accountId")
);

CREATE TABLE "DiscordJob" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "due" TIMESTAMPTZ(3) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "sentAt" TIMESTAMPTZ(3),
    "error" TEXT,
    "messageId" TEXT,
    CONSTRAINT "DiscordJob_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "DiscordJob_key_key" ON "DiscordJob"("key");
CREATE INDEX "DiscordJob_sentAt_due_idx" ON "DiscordJob"("sentAt", "due");

CREATE TABLE "DiscordReceipt" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "DiscordReceipt_pkey" PRIMARY KEY ("id")
);
COMMIT;
