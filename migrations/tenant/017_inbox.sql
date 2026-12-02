-- Stage 8, step 1: the inbox (docs/mintwort-platform-foundations.md, §5;
-- STATUS, the plan of stage 8, accepted by the Revizor 17.10).
--
-- events.status gains `resolved`: what the producer no longer finds - a
-- catalogue check down to 0 - closes the event by itself. Not `applied`,
-- which is a person's reaction (R-152 b).
--
-- events.reacted_count: the count the event showed when a person dismissed
-- or snoozed it. A producer that raises again "when more" (the catalogue
-- checks) opens the event again only above it, and while the event stays
-- closed it is never lowered: dismissed at 12, then 5, then 6 - still closed;
-- 13 - open (R-152 a). NULL - nobody reacted.
--
-- Safe to run again (migrate.js).

ALTER TABLE `events`
  MODIFY COLUMN `status` ENUM('open','snoozed','applied','delegated','dismissed','resolved') NOT NULL DEFAULT 'open',
  ADD COLUMN IF NOT EXISTS `reacted_count` INT NULL AFTER `resolved_by`;
