-- D-231 (ERP Connector, owner 15 Dec 2026): the ERP's own number for a material, product, supplier or equipment item,
-- picked in core from what the ERP Connector read (Master data, "Pick from the ERP"), never typed by a product. Kept in
-- the item's versioned fields (erpCode) like every other field; the four views get it as the added LAST column erp_code
-- (PL-08: columns are added at the end, never removed or renamed; the view names stay). Null when not set.

create or replace view report.material_v1 with (security_barrier) as
select c.id, c.code, c.name, c.version, c.active, c.fields->>'category' as category, c.fields->>'unit' as unit,
  now() as read_at, c.changed_at as data_as_of
  , nullif(c.fields->>'erpCode', '') as erp_code
from item_current c where c.kind = 'material';

create or replace view report.supplier_v1 with (security_barrier) as
select c.id, c.code, c.name, c.version, c.active, c.fields->>'address' as address,
  now() as read_at, c.changed_at as data_as_of
  , nullif(c.fields->>'erpCode', '') as erp_code
from item_current c where c.kind = 'supplier';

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
  , nullif(c.fields->>'erpCode', '') as erp_code
from item_current c where c.kind = 'equipment';

create or replace view report.product_v1 with (security_barrier) as
select c.id, c.code, c.name, c.version, c.active, c.fields->>'strength' as strength, c.fields->>'dosageForm' as dosage_form,
  now() as read_at, c.changed_at as data_as_of
  , c.fields->>'kind' as kind
  , (case when jsonb_typeof(c.fields->'antibiotic') = 'boolean' then (c.fields->>'antibiotic')::boolean end) as antibiotic
  , (case when c.fields->>'shelfLifeMonths' ~ '^[0-9]{1,3}$' then (c.fields->>'shelfLifeMonths')::int end) as shelf_life_months
  , (case when c.fields->>'expiryRule' in ('month before', 'same month') then c.fields->>'expiryRule' end) as expiry_rule
  , (case when jsonb_typeof(c.fields->'parametricRelease') = 'boolean' then (c.fields->>'parametricRelease')::boolean end) as parametric_release
  , (case when jsonb_typeof(c.fields->'betaLactam') = 'boolean' then (c.fields->>'betaLactam')::boolean end) as beta_lactam
  , (case when jsonb_typeof(c.fields->'hazardous') = 'boolean' then (c.fields->>'hazardous')::boolean end) as hazardous
  , (case when c.fields->>'microbialRiskCategory' in ('low', 'medium', 'high') then c.fields->>'microbialRiskCategory' end) as microbial_risk_category
  , (case when jsonb_typeof(c.fields->'veterinary') = 'boolean' then (c.fields->>'veterinary')::boolean end) as veterinary
  , nullif(c.fields->>'erpCode', '') as erp_code
from item_current c where c.kind = 'product';
