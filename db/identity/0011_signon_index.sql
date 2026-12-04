-- D-178 (other products round 2, CO-2): the access review report looks up each person's last good sign-in per
-- product; without an index that read the whole credential_event table once per permission (6.6 s on the demo).
create index credential_event_signon on credential_event (employee_id, product, at) where kind = 'signon_ok';
