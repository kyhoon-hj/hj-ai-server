ALTER TABLE "console_organization"
ADD COLUMN "generation_model_ids" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
