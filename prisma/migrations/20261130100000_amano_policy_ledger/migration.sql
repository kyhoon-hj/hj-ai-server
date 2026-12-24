BEGIN;
CREATE TABLE amano_policy_document (
  id UUID PRIMARY KEY, "appId" UUID NOT NULL REFERENCES appinfo(id) ON DELETE RESTRICT,
  "organizationId" UUID NOT NULL REFERENCES console_organization(id) ON DELETE RESTRICT,
  "policyId" TEXT NOT NULL, "parkingId" TEXT NOT NULL, "productCode" TEXT,
  "searchTerms" TEXT[] NOT NULL, synthetic BOOLEAN NOT NULL, "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE ("appId","organizationId","policyId"), UNIQUE (id,"appId","organizationId")
);
CREATE INDEX amano_policy_document_scope_idx ON amano_policy_document ("appId","organizationId","parkingId","productCode");
-- Single-point UUID ranges support equality in GiST without installing btree_gist.
CREATE TYPE amano_lineage_range AS RANGE (subtype = uuid);
CREATE TABLE amano_policy_revision (
  id UUID PRIMARY KEY, "documentId" UUID NOT NULL, "appId" UUID NOT NULL, "organizationId" UUID NOT NULL,
  "revisionId" TEXT NOT NULL, "previousRevisionId" TEXT, "sourceId" TEXT NOT NULL, "sourceLocation" TEXT NOT NULL,
  content TEXT NOT NULL, "contentHash" CHAR(64) NOT NULL, "originalBytes" BYTEA NOT NULL, "originalHash" CHAR(64) NOT NULL,
  "knowledgeSource" JSONB, "changeReason" TEXT NOT NULL, "fromMs" BIGINT NOT NULL, "toMs" BIGINT,
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','APPROVED','WITHDRAWN')),
  "createdBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "approvedBy" TEXT, "approvedAt" TIMESTAMP(3), "closedAtMs" BIGINT, "closedByRevisionId" TEXT,
  "withdrawnBy" TEXT, "withdrawnAt" TIMESTAMP(3), "withdrawalReason" TEXT,
  CHECK ("toMs" IS NULL OR "fromMs" < "toMs"),
  CHECK ((status = 'DRAFT') = ("approvedAt" IS NULL) AND ("approvedAt" IS NULL) = ("approvedBy" IS NULL)),
  CHECK ((status = 'WITHDRAWN') = ("withdrawnAt" IS NOT NULL) AND ("withdrawnAt" IS NULL) = ("withdrawnBy" IS NULL)
     AND ("withdrawnAt" IS NULL) = ("withdrawalReason" IS NULL)),
  CHECK (("closedAtMs" IS NULL) = ("closedByRevisionId" IS NULL)),
  CHECK ("closedAtMs" IS NULL OR ("fromMs" < "closedAtMs" AND "toMs" IS NULL)),
  UNIQUE ("documentId","revisionId"), UNIQUE ("appId","organizationId","sourceId"),
  FOREIGN KEY ("documentId","appId","organizationId") REFERENCES amano_policy_document(id,"appId","organizationId") ON DELETE RESTRICT,
  FOREIGN KEY ("documentId","previousRevisionId") REFERENCES amano_policy_revision ("documentId","revisionId")
);
ALTER TABLE amano_policy_revision ADD CONSTRAINT amano_approved_periods_disjoint
EXCLUDE USING gist (
  amano_lineage_range("documentId","documentId",'[]') WITH &&,
  int8range("fromMs",coalesce("closedAtMs","toMs"),'[)') WITH &&
) WHERE (status = 'APPROVED');
-- Keep snapshots independent of the mutable knowledge index, including after chunk replacement.
CREATE FUNCTION amano_preserve_policy_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR TG_TABLE_NAME = 'amano_policy_document' THEN
    RAISE EXCEPTION 'policy history is immutable';
  END IF;
  IF (to_jsonb(NEW) - ARRAY['status','approvedBy','approvedAt','closedAtMs','closedByRevisionId','withdrawnBy','withdrawnAt','withdrawalReason'])
    IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','approvedBy','approvedAt','closedAtMs','closedByRevisionId','withdrawnBy','withdrawnAt','withdrawalReason']) THEN
    RAISE EXCEPTION 'create a new policy revision to correct a snapshot';
  END IF;
  IF (OLD.status = 'WITHDRAWN') OR
     (OLD.status = 'APPROVED' AND (NEW.status = 'DRAFT' OR NEW."approvedBy" IS DISTINCT FROM OLD."approvedBy"
       OR NEW."approvedAt" IS DISTINCT FROM OLD."approvedAt")) OR
     (OLD."closedAtMs" IS NOT NULL AND (NEW."closedAtMs" IS DISTINCT FROM OLD."closedAtMs"
       OR NEW."closedByRevisionId" IS DISTINCT FROM OLD."closedByRevisionId")) THEN
    RAISE EXCEPTION 'policy lifecycle history is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER amano_preserve_document BEFORE UPDATE OR DELETE ON amano_policy_document
FOR EACH ROW EXECUTE FUNCTION amano_preserve_policy_snapshot();
CREATE TRIGGER amano_preserve_revision BEFORE UPDATE OR DELETE ON amano_policy_revision
FOR EACH ROW EXECUTE FUNCTION amano_preserve_policy_snapshot();
COMMIT;
