-- SBE - privileges for the application database user.
--
-- Runs once, on the first start of an empty data volume, with root privileges.
-- By this point the entrypoint has already created the central database
-- (MARIADB_DATABASE) and the application user (MARIADB_USER) with rights on
-- that database only. All this file adds is the wildcard grant for the
-- per-shop databases.
--
-- In MariaDB a database-level grant with a wildcard also allows CREATE DATABASE
-- and DROP DATABASE for names matching the pattern, so provisioning needs no
-- privileged second user (DECISIONS D-022). The application user gets no global
-- privileges, and never learns the root password.
--
-- The user name is fixed as sbe_app: a wildcard grant cannot be written against
-- a variable here. Keep DB_USER in .env and MARIADB_USER in docker-compose.yml
-- in sync with this file.
--
-- In `sbe\_t\_%` the backslashes escape the LIKE wildcards in `_`, so the
-- pattern matches sbe_t_1, sbe_t_42 and nothing like sbeXtY.

GRANT ALL PRIVILEGES ON `sbe\_t\_%`.* TO 'sbe_app'@'%';

FLUSH PRIVILEGES;
