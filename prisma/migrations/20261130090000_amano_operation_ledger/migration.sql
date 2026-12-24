CREATE TABLE "amano_operation" (
  "id" UUID PRIMARY KEY,
  "appId" UUID NOT NULL,
  "operationId" TEXT NOT NULL,
  "jobId" TEXT NOT NULL,
  "scopeHash" CHAR(64) NOT NULL,
  "inputHash" CHAR(64) NOT NULL,
  "kind" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "requestId" TEXT NOT NULL,
  "executions" INTEGER NOT NULL DEFAULT 0 CHECK ("executions" IN (0, 1)),
  "deadlineEpochMs" BIGINT,
  "body" JSONB NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "amano_operation_appId_operationId_key" ON "amano_operation"("appId", "operationId");
CREATE TABLE "amano_settlement" (
  "operationKey" UUID PRIMARY KEY REFERENCES "amano_operation"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "totalTokens" INTEGER NOT NULL CHECK ("totalTokens" >= 0),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
