-- TI-4 (other products round 4): a published view of the current permission grants, so a linked product can list the
-- people who hold one of its rights (Recruitment's staff list: everyone with a recruitment right, also those who have
-- not signed in to it yet). One row per person and current grant; revoked grants and withdrawn codes are not shown.
-- Like every published view: no right for anyone here; a reader gets SELECT through its link (platform.set_link).
create view report.permission_grant_v1 with (security_barrier) as
select employee_id, product, code, now() as read_at, granted_at as data_as_of from current_permission_grant;
revoke all on report.permission_grant_v1 from public;
