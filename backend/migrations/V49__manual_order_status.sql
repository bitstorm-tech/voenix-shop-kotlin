-- An admin may move an order by hand (PENDING to PAID, any status to CANCELLED) and must say
-- why: the reason is the `note` of the event that records the change. Only those two events
-- carry one, so every other event keeps NULL.
ALTER TABLE order_events
    ADD COLUMN note text,
    ADD CONSTRAINT ck_order_events_note_length CHECK (note IS NULL OR char_length(note) BETWEEN 1 AND 1000);

-- Cancelling a paid order stops its production: every production stage skips the jobs of a
-- cancelled request. Work already handed to a supplier or the partner is not taken back.
ALTER TABLE production_requests
    ADD COLUMN cancelled_at timestamptz;
