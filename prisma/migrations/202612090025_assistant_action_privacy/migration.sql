ALTER TABLE "AssistantAction" ADD COLUMN "contentClearedAt" TIMESTAMPTZ(3);

-- Retain execution receipts, never the deleted conversation's issue content.
CREATE FUNCTION clear_assistant_conversation_actions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE "AssistantAction"
  SET payload='{}'::jsonb, result=NULL,
      "contentClearedAt"=COALESCE("contentClearedAt",NOW()),
      state=CASE WHEN state='PENDING' THEN 'EXPIRED' ELSE state END
  WHERE "conversationId"=OLD.id;
  RETURN OLD;
END;
$$;
CREATE TRIGGER assistant_conversation_action_privacy
BEFORE DELETE ON "AssistantConversation"
FOR EACH ROW EXECUTE FUNCTION clear_assistant_conversation_actions();

-- A concurrent/late worker must not restore content after deletion.
CREATE FUNCTION protect_cleared_assistant_action() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."contentClearedAt" IS NOT NULL THEN
    NEW."contentClearedAt"=OLD."contentClearedAt";
    NEW.payload='{}'::jsonb;
    NEW.result=NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER assistant_action_content_guard
BEFORE UPDATE ON "AssistantAction"
FOR EACH ROW EXECUTE FUNCTION protect_cleared_assistant_action();

-- Repair pre-existing orphan receipts without deleting issues or execution status.
UPDATE "AssistantAction"
SET payload='{}'::jsonb, result=NULL, "contentClearedAt"=NOW(),
    state=CASE WHEN state='PENDING' THEN 'EXPIRED' ELSE state END
WHERE "conversationId" IS NULL;
