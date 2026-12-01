-- D-166 (round 3, 1 Dec 2026: MMS read a balance's readability from its NAME, "..., readability 0.01 g"): a balance
-- (an instrument whose type names it a balance) gets three optional, versioned item fields checked by core:
-- readability, capacity and minWeight (numbers above 0, readability and minimum weight below the capacity), all in
-- weightUnit ('g' or 'kg'). instrument_v1 gets them as added last columns readability, capacity, min_weight (numeric)
-- and weight_unit (text), null when not set; a value that is not a plain number reads as null, so one bad value cannot
-- stop the view. PL-08: columns are added at the end, never removed or renamed; the view name stays.

create or replace view report.instrument_v1 with (security_barrier) as
select c.id, c.code, c.name, c.version, c.active, c.fields->>'type' as type, c.fields->>'make' as make,
  c.fields->>'model' as model, c.fields->>'serial' as serial, coalesce((c.fields->>'needsCalibration')::boolean, false) as needs_calibration,
  (select r.code from item_link_current l join item r on r.id = l.to_item where l.from_item = c.id and l.type = 'located_in' limit 1) as room_code,
  now() as read_at, c.changed_at as data_as_of,
  (case when c.fields->>'cleanHoldHours' ~ '^[0-9]{1,6}$' then (c.fields->>'cleanHoldHours')::int end) as clean_hold_hours, (case when c.fields->>'dirtyHoldHours' ~ '^[0-9]{1,6}$' then (c.fields->>'dirtyHoldHours')::int end) as dirty_hold_hours,
  (case when c.fields->>'pmFrequencyDays' ~ '^[0-9]{1,6}$' then (c.fields->>'pmFrequencyDays')::int end) as pm_frequency_days, (case when c.fields->>'calibrationFrequencyDays' ~ '^[0-9]{1,6}$' then (c.fields->>'calibrationFrequencyDays')::int end) as calibration_frequency_days,
  (case when c.fields->>'requalificationFrequencyMonths' ~ '^[0-9]{1,6}$' then (c.fields->>'requalificationFrequencyMonths')::int end) as requalification_frequency_months
  , (case when c.fields->>'readability' ~ '^[0-9]{1,9}(\.[0-9]{1,9})?$' then (c.fields->>'readability')::numeric end) as readability
  , (case when c.fields->>'capacity' ~ '^[0-9]{1,9}(\.[0-9]{1,9})?$' then (c.fields->>'capacity')::numeric end) as capacity
  , (case when c.fields->>'minWeight' ~ '^[0-9]{1,9}(\.[0-9]{1,9})?$' then (c.fields->>'minWeight')::numeric end) as min_weight
  , (case when c.fields->>'weightUnit' in ('g', 'kg') then c.fields->>'weightUnit' end) as weight_unit
from item_current c where c.kind = 'instrument';
