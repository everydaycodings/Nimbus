-- Review fixes for libraries: owner_id and moves into a library are refused (same function as library-guard.sql).
CREATE OR REPLACE FUNCTION nimbus_library_nodes_guard() RETURNS trigger AS $$
BEGIN
  IF current_setting('nimbus.library_sync', true) = 'on' THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP = 'DELETE' THEN
    IF OLD.library_id IS NOT NULL THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.library_id IS NOT NULL OR EXISTS (SELECT 1 FROM nodes p WHERE p.id = NEW.parent_id AND p.library_id IS NOT NULL) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  ELSE
    IF OLD.library_id IS NOT NULL AND (
      NEW.name IS DISTINCT FROM OLD.name
      OR NEW.parent_id IS DISTINCT FROM OLD.parent_id
      OR NEW.s3_key IS DISTINCT FROM OLD.s3_key
      OR NEW.trashed_at IS DISTINCT FROM OLD.trashed_at
      OR NEW.library_id IS DISTINCT FROM OLD.library_id
      OR NEW.owner_id IS DISTINCT FROM OLD.owner_id
    ) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.library_id IS NULL AND (
      NEW.library_id IS NOT NULL
      OR (NEW.parent_id IS DISTINCT FROM OLD.parent_id
        AND EXISTS (SELECT 1 FROM nodes p WHERE p.id = NEW.parent_id AND p.library_id IS NOT NULL))
    ) THEN
      RAISE EXCEPTION 'Library files are read-only' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
END
$$ LANGUAGE plpgsql;
