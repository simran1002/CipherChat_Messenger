-- Inbox listing and retention indexes.
--
-- The inbox list (every notification for a user, newest first) could not use the existing
-- partial index, which only covers unread rows; it walked the table. A plain (user_id,
-- created_at DESC) index serves the list and the retention sweep's user-scoped deletes alike.
CREATE INDEX notifications_user_created_idx ON notifications (user_id, created_at DESC);

-- audit_logs is append-only and never swept, but time-bounded reads ("everything in the last
-- 24 h", incident review) had no index on created_at alone.
CREATE INDEX audit_logs_created_idx ON audit_logs (created_at);
