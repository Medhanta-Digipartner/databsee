-- D-178 (other products round 2, CO-4): a room's area and an equipment item's type are picked from lists managed in
-- master data, not typed. Two new item kinds, kept like every other kind (code never reused, versions with reasons,
-- retire): 'area' and 'equipment_type'; the name is what a room's "area" and an equipment item's "type" hold.
-- room_v1 and equipment_v1 are unchanged (they still read fields->>'area' and fields->>'type').
-- Each list starts with the distinct values in use now, so nothing is lost; the code is made from the name
-- (upper case, other characters as '-'), with -2, -3, ... when two names give the same code.

alter table item drop constraint item_kind_check;
alter table item add constraint item_kind_check
  check (kind in ('equipment', 'instrument', 'room', 'material', 'supplier', 'product', 'area', 'equipment_type'));

create temporary table seed_list on commit drop as
with used as (
  select distinct 'area' as kind, btrim(fields->>'area') as name from item_current where kind = 'room' and btrim(coalesce(fields->>'area', '')) <> ''
  union
  select distinct 'equipment_type', btrim(fields->>'type') from item_current where kind = 'equipment' and btrim(coalesce(fields->>'type', '')) <> ''
), based as (
  select kind, name, coalesce(nullif(left(btrim(upper(regexp_replace(name, '[^A-Za-z0-9]+', '-', 'g')), '-'), 34), ''), 'ITEM') as base from used
), numbered as (
  select kind, name, base, row_number() over (partition by kind, base order by name) as n from based
)
select kind, name, case when n = 1 then base else base || '-' || n end as code from numbered;

insert into item (kind, code) select kind, code from seed_list;

insert into item_version (item_id, version, name, fields, active, changed_by, changed_by_name, reason)
select i.id, 1, s.name, '{}', true, '00000000-0000-0000-0000-000000000000', 'migration 0010',
  case s.kind when 'area' then 'List of areas started from the areas the rooms had (D-178)'
    else 'List of equipment types started from the types the equipment had (D-178)' end
from seed_list s join item i on i.kind = s.kind and i.code = s.code;
