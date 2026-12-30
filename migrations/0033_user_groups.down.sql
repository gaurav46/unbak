-- 0033_user_groups.down.sql
-- Roll back native user groups tables.

DROP TABLE IF EXISTS user_group_members;
DROP TABLE IF EXISTS user_group_roles;
DROP TABLE IF EXISTS user_groups;
