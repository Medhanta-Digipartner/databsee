-- D-199 (automatic auditor, views-wanted-2 request 4): five optional, versioned product item fields checked by core.
-- parametricRelease (true/false: the product is released by parametric release), betaLactam (true/false: penicillin or
-- other beta-lactam, needs a dedicated facility; the antibiotic flag of D-69 stays as it is), hazardous (true/false:
-- hazardous, highly potent or cytotoxic, a hazardous-contaminant process), microbialRiskCategory ('low', 'medium' or
-- 'high': supports growth, long hold) and veterinary (true/false: a veterinary product).
-- product_v1 gets them as added last columns parametric_release, beta_lactam, hazardous (boolean),
-- microbial_risk_category (text) and veterinary (boolean), null when not set.
-- PL-08: columns are added at the end, never removed or renamed; the view name stays.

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
from item_current c where c.kind = 'product';
