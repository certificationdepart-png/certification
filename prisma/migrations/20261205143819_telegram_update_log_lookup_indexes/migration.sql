-- CreateIndex
CREATE INDEX "TelegramUpdateLog_schoolId_chatId_idx"
ON "TelegramUpdateLog"("schoolId", "chatId");

-- CreateIndex
CREATE INDEX "TelegramUpdateLog_schoolId_telegramUserId_idx"
ON "TelegramUpdateLog"("schoolId", "telegramUserId");
