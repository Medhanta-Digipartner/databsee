-- D-191 (auditor views round 2, 5 Dec 2026): a QC laboratory equipment item can be marked a stability chamber
-- (stabilityChamber, an optional versioned item field checked by core: only QC laboratory equipment may be one), so
-- readers (QLIMS stability, Qualification, the automated auditor) find chambers by this mark, not by words in a name.
-- equipment_v1 gets it as an added last column stability_chamber (boolean, false when not set).
-- PL-08: columns are added at the end, never removed or renamed; the view names stay.

create or replace view report.equipment_v1 with (security_barrier) as
select c.id, c.code, c.name, c.version, c.active, c.fields->>'type' as type, c.fields->>'make' as make,
  c.fields->>'model' as model, c.fields->>'serial' as serial,
  (select r.code from item_link_current l join item r on r.id = l.to_item where l.from_item = c.id and l.type = 'located_in' limit 1) as room_code,
  now() as read_at, c.changed_at as data_as_of,
  (case when c.fields->>'cleanHoldHours' ~ '^[0-9]{1,6}$' then (c.fields->>'cleanHoldHours')::int end) as clean_hold_hours, (case when c.fields->>'dirtyHoldHours' ~ '^[0-9]{1,6}$' then (c.fields->>'dirtyHoldHours')::int end) as dirty_hold_hours,
  (case when c.fields->>'pmFrequencyDays' ~ '^[0-9]{1,6}$' then (c.fields->>'pmFrequencyDays')::int end) as pm_frequency_days, (case when c.fields->>'calibrationFrequencyDays' ~ '^[0-9]{1,6}$' then (c.fields->>'calibrationFrequencyDays')::int end) as calibration_frequency_days,
  (case when c.fields->>'requalificationFrequencyMonths' ~ '^[0-9]{1,6}$' then (c.fields->>'requalificationFrequencyMonths')::int end) as requalification_frequency_months
  , coalesce(c.fields->>'equipmentClass', 'process') as equipment_class
  , (case when c.fields->>'decontaminationValidDays' ~ '^[0-9]{1,6}$' then (c.fields->>'decontaminationValidDays')::int end) as decontamination_valid_days
  , (case when c.fields->>'gloveTestEveryDays' ~ '^[0-9]{1,6}$' then (c.fields->>'gloveTestEveryDays')::int end) as glove_test_every_days
  , (case when c.fields->>'sipValidDays' ~ '^[0-9]{1,6}$' then (c.fields->>'sipValidDays')::int end) as sip_valid_days
  , coalesce(c.fields->'stabilityChamber' = 'true'::jsonb, false) as stability_chamber
from item_current c where c.kind = 'equipment';
