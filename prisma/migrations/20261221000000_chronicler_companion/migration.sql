ALTER TABLE "Slot" ADD COLUMN "progressSequence" INTEGER,
ADD COLUMN "progressStage" TEXT,
ADD COLUMN "progressState" TEXT;

CREATE TYPE "NotesStatus" AS ENUM ('sending', 'verified', 'uncertain');
CREATE TABLE "NotesPublication" (
    "slotId" TEXT NOT NULL,
    "guildId" TEXT NOT NULL,
    "channelId" TEXT NOT NULL,
    "status" "NotesStatus" NOT NULL DEFAULT 'sending',
    "messageId" TEXT NOT NULL DEFAULT '',
    "attachments" JSONB NOT NULL,
    "startedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "NotesPublication_pkey" PRIMARY KEY ("slotId"),
    CONSTRAINT "NotesPublication_slotId_fkey" FOREIGN KEY ("slotId") REFERENCES "Slot"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
