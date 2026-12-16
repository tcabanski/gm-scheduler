-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "CampaignStatus" AS ENUM ('setup', 'active', 'paused', 'ended');

-- CreateEnum
CREATE TYPE "Pattern" AS ENUM ('weekly', 'biweekly', 'monthly', 'manual');

-- CreateEnum
CREATE TYPE "ProcessStatus" AS ENUM ('pending', 'processing', 'succeeded', 'failed');

-- CreateTable
CREATE TABLE "Account" (
    "id" TEXT NOT NULL,
    "handle" TEXT NOT NULL,
    "timezone" TEXT NOT NULL DEFAULT 'UTC',

    CONSTRAINT "Account_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "LoginSession" (
    "hash" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "csrf" TEXT NOT NULL,
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "LoginSession_pkey" PRIMARY KEY ("hash")
);

-- CreateTable
CREATE TABLE "Campaign" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "shortName" TEXT NOT NULL,
    "system" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "status" "CampaignStatus" NOT NULL DEFAULT 'setup',
    "gmId" TEXT NOT NULL,
    "startNumber" INTEGER NOT NULL,
    "settings" JSONB NOT NULL,

    CONSTRAINT "Campaign_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CastMember" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "discordId" TEXT,
    "discordName" TEXT NOT NULL,
    "realName" TEXT NOT NULL,
    "characterName" TEXT NOT NULL,
    "companions" JSONB NOT NULL,
    "isGm" BOOLEAN NOT NULL DEFAULT false,
    "retired" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "CastMember_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Rule" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "effective" TEXT NOT NULL,
    "firstDate" TEXT NOT NULL,
    "localTime" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "honorsDst" BOOLEAN NOT NULL,
    "duration" INTEGER NOT NULL,
    "pattern" "Pattern" NOT NULL,
    "ordinal" INTEGER,

    CONSTRAINT "Rule_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Content" (
    "campaignId" TEXT NOT NULL,
    "number" INTEGER NOT NULL,
    "title" TEXT NOT NULL DEFAULT '',
    "teaser" TEXT NOT NULL DEFAULT '',
    "titleManual" BOOLEAN NOT NULL DEFAULT false,
    "teaserManual" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Content_pkey" PRIMARY KEY ("campaignId","number")
);

-- CreateTable
CREATE TABLE "Slot" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "timezone" TEXT NOT NULL,
    "startsAt" TIMESTAMPTZ(3) NOT NULL,
    "duration" INTEGER NOT NULL,
    "durationOverride" INTEGER,
    "timeOverride" TIMESTAMPTZ(3),
    "extra" BOOLEAN NOT NULL DEFAULT false,
    "sessionZero" BOOLEAN NOT NULL DEFAULT false,
    "cancelled" BOOLEAN NOT NULL DEFAULT false,
    "skipped" BOOLEAN NOT NULL DEFAULT false,
    "number" INTEGER,
    "processStatus" "ProcessStatus" NOT NULL DEFAULT 'pending',
    "lastError" TEXT,
    "reason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "processUpdatedAt" TIMESTAMPTZ(3),
    "retryRequestedAt" TIMESTAMPTZ(3),
    "retryClaimedAt" TIMESTAMPTZ(3),

    CONSTRAINT "Slot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Audit" (
    "id" TEXT NOT NULL,
    "campaignId" TEXT NOT NULL,
    "actor" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "detail" JSONB NOT NULL,
    "at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Audit_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApiKey" (
    "id" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "hash" TEXT NOT NULL,
    "scopes" TEXT[],
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ApiKey_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "LoginSession_expiresAt_idx" ON "LoginSession"("expiresAt");

-- CreateIndex
CREATE INDEX "Campaign_gmId_idx" ON "Campaign"("gmId");

-- CreateIndex
CREATE INDEX "CastMember_campaignId_idx" ON "CastMember"("campaignId");

-- CreateIndex
CREATE UNIQUE INDEX "Rule_campaignId_effective_key" ON "Rule"("campaignId", "effective");

-- CreateIndex
CREATE INDEX "Slot_campaignId_startsAt_idx" ON "Slot"("campaignId", "startsAt");

-- CreateIndex
CREATE UNIQUE INDEX "Slot_campaignId_number_key" ON "Slot"("campaignId", "number");

-- CreateIndex
CREATE UNIQUE INDEX "Slot_campaignId_date_key" ON "Slot"("campaignId", "date");

-- CreateIndex
CREATE INDEX "Audit_campaignId_at_idx" ON "Audit"("campaignId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "ApiKey_hash_key" ON "ApiKey"("hash");

-- Only one live GM and one explicit Session 0 per campaign.
CREATE UNIQUE INDEX "CastMember_current_gm_key" ON "CastMember"("campaignId") WHERE "isGm" AND NOT "retired";
CREATE UNIQUE INDEX "Slot_session_zero_key" ON "Slot"("campaignId") WHERE "sessionZero";

-- AddForeignKey
ALTER TABLE "LoginSession" ADD CONSTRAINT "LoginSession_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "Account"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CastMember" ADD CONSTRAINT "CastMember_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Rule" ADD CONSTRAINT "Rule_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Content" ADD CONSTRAINT "Content_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Slot" ADD CONSTRAINT "Slot_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Slot" ADD CONSTRAINT "Slot_campaignId_number_fkey" FOREIGN KEY ("campaignId", "number") REFERENCES "Content"("campaignId", "number") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Audit" ADD CONSTRAINT "Audit_campaignId_fkey" FOREIGN KEY ("campaignId") REFERENCES "Campaign"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
