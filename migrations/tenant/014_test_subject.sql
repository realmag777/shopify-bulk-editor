-- Stage 6, fixes to step 3 (D-117 item 2): the measuring scripts' perf-script is
-- not a person. It is a subject of its own kind, `test`, which exists only in
-- development: no online exchange, no row in `people`, and its rights are its
-- own rows here - the main checkbox or a level by tool. In production no
-- request is ever this subject (core/access/check.js, subjectOf).
--
-- Only a value added to the ENUMs: every row there stays as it is.
--
-- Safe to run again (migrate.js).

ALTER TABLE `access_subjects`
  MODIFY COLUMN `subject_kind` ENUM('person','agent','test') NOT NULL;

ALTER TABLE `access_rights`
  MODIFY COLUMN `subject_kind` ENUM('person','agent','test') NOT NULL;

ALTER TABLE `access_changes`
  MODIFY COLUMN `subject_kind` ENUM('person','agent','test') NOT NULL;
