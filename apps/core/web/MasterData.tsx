// Master-data screen (slice A4): one list per kind, add, and one item with its versions, links and history.
import { useCallback, useEffect, useState } from 'react';
import { api } from './api.js';
import { form, Link, useAction, usePaged, when } from './ui.js';

type Kind = 'equipment' | 'instrument' | 'room' | 'material' | 'supplier' | 'product' | 'area' | 'equipment_type';
interface Item { id: string; kind: Kind; code: string; name: string; fields: Record<string, unknown>; active: boolean; version: number; changedAt: string; changedBy: string }

const KINDS: { kind: Kind; label: string }[] = [
  { kind: 'equipment', label: 'Equipment' }, { kind: 'instrument', label: 'Instruments' }, { kind: 'room', label: 'Rooms' },
  { kind: 'material', label: 'Materials' }, { kind: 'supplier', label: 'Suppliers' }, { kind: 'product', label: 'Products' },
  // D-178 (CO-4): the lists a room's area and an equipment item's type are picked from.
  { kind: 'area', label: 'Areas' }, { kind: 'equipment_type', label: 'Equipment types' },
];

type Input = 'text' | 'check' | 'category' | 'number' | 'basis' | 'eqclass' | 'grade' | 'prodkind' | 'expiry' | 'microrisk' | 'decimal' | 'wunit' | 'pick' | 'erp';
/** D-24: maintenance, cleaning and requalification parameters (empty = not applicable). */
const CARE: [string, string, Input][] = [
  ['cleanHoldHours', 'Clean hold (hours)', 'number'], ['dirtyHoldHours', 'Dirty hold (hours)', 'number'],
  ['pmFrequencyDays', 'Preventive maintenance every (days)', 'number'], ['calibrationFrequencyDays', 'Calibration every (days)', 'number'],
  ['requalificationFrequencyMonths', 'Requalification every (months)', 'number'],
];
/** Each kind's own fields: [name, label, input]. */
const FIELDS: Record<Kind, [string, string, Input][]> = {
  equipment: [['equipmentClass', 'Category', 'eqclass'], ['stabilityChamber', 'Stability chamber (QC laboratory equipment)', 'check'], ['type', 'Type', 'pick'], ['make', 'Make', 'text'], ['model', 'Model', 'text'], ['serial', 'Serial no.', 'text'], ...CARE,
    // D-38: isolators and RABS, from their qualification.
    ['decontaminationValidDays', 'Decontamination (VHP) valid for (days, isolators and RABS)', 'number'], ['gloveTestEveryDays', 'Glove test every (days, isolators and RABS)', 'number'],
    // D-69: from its qualification.
    ['sipValidDays', 'SIP valid for (days)', 'number'], ['erpCode', 'ERP code (picked from the ERP)', 'erp']],
  instrument: [['type', 'Type', 'text'], ['make', 'Make', 'text'], ['model', 'Model', 'text'], ['serial', 'Serial no.', 'text'], ['needsCalibration', 'Needs calibration', 'check'], ...CARE,
    // D-166: a balance's figures (shown only when the type names a balance), in one weight unit.
    ['weightUnit', 'Weight unit', 'wunit'], ['readability', 'Readability', 'decimal'], ['capacity', 'Capacity', 'decimal'], ['minWeight', 'Minimum weight', 'decimal']],
  room: [['area', 'Area', 'pick'], ['grade', 'Grade', 'grade'], ['cleaningBasis', 'Room cleaning', 'basis'], ['cleaningFrequencyHours', 'Cleaning every (hours, frequency-based rooms)', 'number'],
    ...CARE.filter(([n]) => n !== 'calibrationFrequencyDays')],
  material: [['category', 'Category', 'category'], ['unit', 'Unit', 'text'], ['erpCode', 'ERP code (picked from the ERP)', 'erp']],
  supplier: [['address', 'Address', 'text'], ['erpCode', 'ERP code (picked from the ERP)', 'erp']],
  product: [['kind', 'Product type', 'prodkind'], ['strength', 'Strength', 'text'], ['dosageForm', 'Dosage form', 'text'],
    ['antibiotic', 'Antibiotic (needs product-changeover cleaning)', 'check'],
    // D-125: the approved shelf life of this row (bulk or pack); TrueBatch packing reads it.
    ['shelfLifeMonths', 'Shelf life (months)', 'number'], ['expiryRule', 'Expiry', 'expiry'],
    // D-199: product attributes the automatic auditor reads.
    ['parametricRelease', 'Parametric release', 'check'], ['betaLactam', 'Beta-lactam / penicillin (needs a dedicated facility)', 'check'],
    ['hazardous', 'Hazardous (highly potent or cytotoxic)', 'check'], ['microbialRiskCategory', 'Microbial risk', 'microrisk'], ['veterinary', 'Veterinary product', 'check'], ['erpCode', 'ERP code (picked from the ERP)', 'erp']],
  area: [],
  equipment_type: [],
};
/** D-178 (CO-4): a 'pick' field takes its choices from these master-data lists (the name is the value). */
const PICK_FROM: Record<string, [Kind, string]> = { area: ['area', 'Choose an area…'], type: ['equipment_type', 'Choose a type…'] };

/** D-166: the fields only a balance has; an instrument is a balance when its type names it (Balance, Platform balance, ...). */
const BALANCE_ONLY = new Set(['weightUnit', 'readability', 'capacity', 'minWeight']);
const isBalance = (type: unknown) => /balance/i.test(String(type ?? ''));
const shown = (kind: Kind, name: string, type: unknown) => kind !== 'instrument' || !BALANCE_ONLY.has(name) || isBalance(type);

/** D-64: a product is bulk (made in TrueBatch Tablets) or a finished pack (made in TrueBatch Tablets Packing). */
const PRODUCT_KIND: Record<string, string> = { bulk: 'Bulk product', pack: 'Pack (finished pack)' };
const CATEGORY: Record<string, string> = { starting: 'Starting material', packaging: 'Packaging material', intermediate: 'Intermediate', other: 'Other' };
const EQCLASS: Record<string, string> = { process: 'Process equipment', engineering_system: 'Engineering system', laboratory: 'QC laboratory equipment' };
const BASIS: Record<string, string> = { operation: 'Operation-based', frequency: 'Frequency-based' };
/** D-125: how the expiry follows from the shelf life (the same choices as TrueBatch packing). */
const EXPIRY_RULE: Record<string, string> = { 'month before': 'Month of manufacture + shelf life − 1', 'same month': 'Month of manufacture + shelf life' };
/** D-199: a product's microbial risk category (supports growth, long hold). */
const MICRO_RISK: Record<string, string> = { low: 'Low', medium: 'Medium', high: 'High' };

/** A kind in words, as a field label ("Material", not "material"). */
const KIND_WORD: Record<Kind, string> = { equipment: 'Equipment', instrument: 'Instrument', room: 'Room', material: 'Material', supplier: 'Supplier', product: 'Product', area: 'Area', equipment_type: 'Equipment type' };
/** A link type in words for the history ("uses", "located in"). */
const LINK_WORD: Record<string, string> = { located_in: 'is located in', supplied_by: 'is supplied by', uses: 'uses' };

/** One stored field in words for the history: "Unit: kg", "Antibiotic: yes", "Product type: Bulk product". */
function fieldText(kind: Kind, fields: Record<string, unknown>): string {
  return FIELDS[kind].filter(([n]) => fields[n] !== undefined && fields[n] !== '' && fields[n] !== null).map(([n, label, input]) => {
    const v = fields[n];
    const text = input === 'check' ? (v ? 'yes' : 'no')
      : input === 'prodkind' ? PRODUCT_KIND[String(v)] ?? String(v)
      : input === 'expiry' ? EXPIRY_RULE[String(v)] ?? String(v)
      : input === 'microrisk' ? MICRO_RISK[String(v)] ?? String(v)
      : input === 'category' ? CATEGORY[String(v)] ?? String(v)
      : input === 'eqclass' ? EQCLASS[String(v)] ?? String(v)
      : input === 'basis' ? BASIS[String(v)] ?? String(v)
      : String(v);
    return `${label}: ${text}`;
  }).join('; ');
}

/** The link an item of this kind can have: [type, target kind, label]. */
const LINK: Partial<Record<Kind, [string, Kind, string]>> = {
  equipment: ['located_in', 'room', 'Located in room'],
  instrument: ['located_in', 'room', 'Located in room'],
  material: ['supplied_by', 'supplier', 'Supplied by'],
  product: ['uses', 'material', 'Uses material'],
};

function fieldsFrom(kind: Kind, f: Record<string, string>) {
  const out: Record<string, unknown> = {};
  for (const [name, , input] of FIELDS[kind]) {
    if (input === 'check') out[name] = f[name] === 'on';
    else if (input === 'number' || input === 'decimal') { if (f[name]?.trim()) out[name] = Number(f[name]); }
    else if (f[name]) out[name] = f[name];
  }
  // D-166: the weight unit goes with a balance figure only.
  if (out.weightUnit !== undefined && ['readability', 'capacity', 'minWeight'].every((n) => out[n] === undefined)) delete out.weightUnit;
  return out;
}

function FieldInputs({ kind, values = {} }: { kind: Kind; values?: Record<string, unknown> }) {
  // D-166: the balance figures show while the type names a balance.
  const [type, setType] = useState(String(values.type ?? ''));
  // D-178: the lists this kind's 'pick' fields choose from (active entries; a retired one the item still holds stays shown).
  const [lists, setLists] = useState<Record<string, string[]>>({});
  useEffect(() => {
    for (const [name, , input] of FIELDS[kind]) {
      if (input !== 'pick') continue;
      void api<Item[]>('GET', `/api/items?kind=${PICK_FROM[name]![0]}`).then((x) => setLists((l) => ({ ...l, [name]: x.filter((i) => i.active).map((i) => i.name).sort((a, b) => a.localeCompare(b)) })));
    }
  }, [kind]);
  // D-231: the ERP's own records of this kind, read by core through its link to the ERP Connector (pull, don't type).
  const [erp, setErp] = useState<{ state: string; simulated: boolean; rows: { code: string; name: string; note: string | null }[] } | null>(null);
  useEffect(() => {
    if (FIELDS[kind].some(([, , input]) => input === 'erp')) void api<NonNullable<typeof erp>>('GET', `/api/erp-pick?kind=${kind}`).then(setErp, () => setErp({ state: 'down', simulated: false, rows: [] }));
  }, [kind]);
  const choices = (name: string) => { const l = lists[name] ?? []; const v = String(values[name] ?? ''); return v && !l.includes(v) ? [v, ...l] : l; };
  return (
    <>
      {FIELDS[kind].filter(([name]) => shown(kind, name, type)).map(([name, label, input]) =>
        input === 'check' ? (
          <label key={name} className="check"><input type="checkbox" name={name} defaultChecked={Boolean(values[name])} /> <span>{label}</span></label>
        ) : input === 'number' ? (
          <label key={name}>{label}<input name={name} type="number" min={1} step={1} inputMode="numeric" defaultValue={values[name] === undefined ? '' : String(values[name])} /></label>
        ) : input === 'decimal' ? (
          <label key={name}>{label}<input name={name} type="number" min={0} step="any" inputMode="decimal" defaultValue={values[name] === undefined ? '' : String(values[name])} /></label>
        ) : input === 'pick' ? (
          // key: the saved value shows once its list has loaded.
          <label key={`${name}-${choices(name).length}`}>{label}<select name={name} defaultValue={String(values[name] ?? '')} onChange={name === 'type' ? (e) => setType(e.target.value) : undefined}>
            <option value="">{PICK_FROM[name]![1]}</option>{choices(name).map((v) => <option key={v} value={v}>{v}</option>)}
          </select></label>
        ) : input === 'erp' ? (
          <label key={`${name}-${erp?.rows.length ?? 0}`}>{label}{erp?.simulated ? ' · simulated ERP' : ''}
            {erp && erp.rows.length ? (
              <select name={name} defaultValue={String(values[name] ?? '')}>
                <option value="">Not set</option>
                {values[name] && !erp.rows.some((r) => r.code === values[name]) ? <option value={String(values[name])}>{String(values[name])} (no longer in the ERP)</option> : null}
                {erp.rows.map((r) => <option key={r.code} value={r.code}>{r.code} · {r.name}{r.note ? ` (${r.note})` : ''}</option>)}
              </select>
            ) : (
              <>
                <input type="hidden" name={name} value={String(values[name] ?? '')} />
                <span className="muted">{values[name] ? String(values[name]) : 'Not set'} · {erp === null ? 'reading the ERP…' : erp.state === 'on' ? 'the ERP Connector has no records of this kind yet' : 'no link to the ERP Connector'}</span>
              </>
            )}
          </label>
        ) : input === 'wunit' ? (
          // CO-1: no unit is chosen for the person; empty until picked (a figure without a unit is refused).
          <label key={name}>{label}<select name={name} defaultValue={String(values[name] ?? '')}><option value="">Choose a unit…</option><option value="g">g</option><option value="kg">kg</option></select></label>
        ) : input === 'grade' ? (
          <label key={name}>{label}<select name={name} defaultValue={String(values[name] ?? '')}>
            <option value="">None</option><option value="A">A</option><option value="B">B</option><option value="C">C</option><option value="D">D</option><option value="CNC">CNC (controlled not classified)</option>
          </select></label>
        ) : input === 'prodkind' ? (
          <label key={name}>{label}<select name={name} defaultValue={String(values[name] ?? '')}>
            <option value="">Not set</option>{Object.entries(PRODUCT_KIND).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select></label>
        ) : input === 'expiry' ? (
          <label key={name}>{label}<select name={name} defaultValue={String(values[name] ?? '')}>
            <option value="">Not set</option>{Object.entries(EXPIRY_RULE).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select></label>
        ) : input === 'microrisk' ? (
          <label key={name}>{label}<select name={name} defaultValue={String(values[name] ?? '')}>
            <option value="">Not set</option>{Object.entries(MICRO_RISK).map(([v, t]) => <option key={v} value={v}>{t}</option>)}
          </select></label>
        ) : input === 'basis' ? (
          // CO-1: chosen by the person, never preselected.
          <label key={name}>{label}<select name={name} required defaultValue={String(values[name] ?? '')}>
            <option value="">Choose how the room is cleaned…</option><option value="operation">Operation-based (cleaned after use: dirty hold, clean hold)</option><option value="frequency">Frequency-based (cleaned on a schedule)</option>
          </select></label>
        ) : input === 'eqclass' ? (
          // CO-1: chosen by the person, never preselected.
          <label key={name}>{label}<select name={name} required defaultValue={String(values[name] ?? '')}>
            <option value="">Choose a category…</option><option value="process">Process equipment</option><option value="engineering_system">Engineering system (utility: HVAC, water, steam, gases, power…)</option><option value="laboratory">QC laboratory equipment</option>
          </select></label>
        ) : input === 'category' ? (
          // CO-1: a required choice starts empty, never on the first option.
          <label key={name}>{label}<select name={name} required defaultValue={String(values[name] ?? '')}>
            <option value="">Choose a category…</option><option value="starting">Starting material</option><option value="packaging">Packaging material</option><option value="intermediate">Intermediate</option><option value="other">Other</option>
          </select></label>
        ) : (
          <label key={name}>{label}<input name={name} defaultValue={String(values[name] ?? '')} onChange={name === 'type' ? (e) => setType(e.target.value) : undefined} /></label>
        ),
      )}
    </>
  );
}

export function MasterData({ canEdit }: { canEdit: boolean }) {
  const [kind, setKind] = useState<Kind>('equipment');
  const [open, setOpen] = useState<string | null>(null);
  if (open) return <ItemPage id={open} canEdit={canEdit} back={() => setOpen(null)} />;
  return (
    <>
      <div className="card">
        <h2>Master data</h2>
        <p className="row">{KINDS.map((k) => (k.kind === kind ? <strong key={k.kind}>{k.label}</strong> : <Link key={k.kind} onClick={() => setKind(k.kind)}>{k.label}</Link>))}</p>
        <ItemList key={kind} kind={kind} open={setOpen} canEdit={canEdit} />
      </div>
    </>
  );
}

function ItemList({ kind, open, canEdit }: { kind: Kind; open: (id: string) => void; canEdit: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  // A new blank form after each add (its inputs and what they show, e.g. a balance's figures, start again).
  const [added, setAdded] = useState(0);
  const a = useAction();
  const load = useCallback(() => api<Item[]>('GET', `/api/items?kind=${kind}`).then(setItems), [kind]);
  useEffect(() => { void load(); }, [load]);
  const page = usePaged(items, (i) => `${i.code} ${i.name} ${Object.values(i.fields).join(' ')} ${i.active ? 'active' : 'retired'}`);
  return (
    <>
      {page.search}
      <table>
        <thead><tr><th>Code</th><th>Name</th><th>Status</th><th>Version</th><th>Last change</th></tr></thead>
        <tbody>
          {page.shown.map((i) => (
            <tr key={i.id}>
              <td><Link onClick={() => open(i.id)}>{i.code}</Link></td><td>{i.name}</td><td>{i.active ? 'Active' : 'Retired'}</td>
              <td>{i.version}</td><td>{when(i.changedAt)} by {i.changedBy}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {page.more}
      <p className="muted">Audit trail export: <a href="/api/export/master-data-history.csv">master-data history</a></p>
      {canEdit && (
        <form key={`${kind}-${added}`} onSubmit={(e) => {
          e.preventDefault();
          const f = form(e);
          void a.run(async () => {
            await api('POST', '/api/items', { kind, code: f.code, name: f.name, fields: fieldsFrom(kind, f), reason: f.reason });
            setAdded((n) => n + 1);
            await load();
            page.find((f.code ?? '').trim());   // CO-5: the new item shows even when the list is longer than one page
          });
        }}>
          <h3>Add</h3>
          <label>Code (never reused)<input name="code" required /></label>
          <label>Name<input name="name" required /></label>
          <FieldInputs kind={kind} />
          <label>Reason<input name="reason" required /></label>
          <a.Error />
          <button>Add</button>
        </form>
      )}
    </>
  );
}

interface History {
  item: { kind: Kind; code: string; name: string; fields: Record<string, unknown>; active: boolean; version: number };
  versions: { version: number; name: string; fields: Record<string, unknown>; active: boolean; changed_by_name: string; changed_at: string; reason: string }[];
  links: { type: string; active: boolean; changed_by_name: string; changed_at: string; reason: string; from_code: string; to_code: string }[];
  current: { type: string; fromId: string; toId: string; from_code: string; to_code: string }[];
}

function ItemPage({ id, canEdit, back }: { id: string; canEdit: boolean; back: () => void }) {
  const [h, setH] = useState<History | null>(null);
  const [targets, setTargets] = useState<Item[]>([]);
  // CO-1: no room (supplier, material) is chosen for the person: the list starts on "Choose…" and Link waits for a choice.
  const [target, setTarget] = useState('');
  const a = useAction();
  const load = useCallback(() => api<History>('GET', `/api/items/${id}/history`).then(setH), [id]);
  useEffect(() => { void load(); }, [load]);
  const link = h ? LINK[h.item.kind] : undefined;
  useEffect(() => { if (link) void api<Item[]>('GET', `/api/items?kind=${link[1]}`).then((x) => setTargets(x.filter((i) => i.active))); }, [link?.[1]]);
  if (!h) return null;
  const it = h.item;
  // The reason is typed in the form's own field, never in a browser prompt box.
  const reasonIn = (el: HTMLElement | null, what: string) => {
    const r = (el?.closest('form')?.querySelector<HTMLInputElement>('input[name=reason], input[name=linkReason]')?.value ?? '').trim();
    if (!r) throw new Error(`Type the reason for ${what} first.`);
    return r;
  };
  const outgoing = h.current.filter((l) => l.fromId === id);
  const nameOf = (toId: string) => { const t = targets.find((x) => x.id === toId); return t ? `: ${t.name}` : ''; };
  return (
    <>
      <p><Link onClick={back}>← Master data</Link></p>
      <div className="card">
        <h2>{it.name} <span className="muted">({it.kind} {it.code}, version {it.version}{it.active ? '' : ', retired'})</span></h2>
        {canEdit ? (
          <form key={it.version} onSubmit={(e) => {
            e.preventDefault();
            const f = form(e);
            void a.run(async () => { await api('PATCH', `/api/items/${id}`, { name: f.name, fields: fieldsFrom(it.kind, f), reason: f.reason }); await load(); });
          }}>
            <label>Name<input name="name" defaultValue={it.name} required /></label>
            <FieldInputs kind={it.kind} values={it.fields} />
            <label>Reason for change (also for retiring or bringing back)<input name="reason" required /></label>
            <p className="row">
              <button>Save</button>
              <button type="button" className="plain" onClick={(e) => { const el = e.currentTarget; void a.run(async () => {
                await api('PATCH', `/api/items/${id}`, { active: !it.active, reason: reasonIn(el, it.active ? 'retiring' : 'bringing back') });
                await load();
              }); }}>{it.active ? 'Retire' : 'Bring back'}</button>
            </p>
          </form>
        ) : (
          <table className="facts"><tbody>{FIELDS[it.kind].filter(([n]) => shown(it.kind, n, it.fields.type)).map(([n, l, input]) => <tr key={n}><th>{l}</th><td>{it.fields[n] === undefined || it.fields[n] === '' ? '—' : fieldText(it.kind, { [n]: it.fields[n] }).replace(/^[^:]*: /, '')}</td></tr>)}</tbody></table>
        )}
        <a.Error />
      </div>

      {link && (
        <div className="card">
          <h3>{link[2]}</h3>
          {canEdit ? (
            <form onSubmit={(e) => {
              e.preventDefault();
              const f = form(e);
              const el = e.currentTarget;
              if (!f.target) return;
              void a.run(async () => { await api('POST', '/api/item-links', { fromId: id, toId: f.target, type: link[0], active: true, reason: f.linkReason }); el.reset(); setTarget(''); await load(); });
            }}>
              <ul>
                {outgoing.map((l) => (
                  <li key={l.toId}>{l.to_code}{nameOf(l.toId)} <button type="button" className="plain" onClick={(e) => { const el = e.currentTarget; void a.run(async () => {
                    await api('POST', '/api/item-links', { fromId: id, toId: l.toId, type: l.type, active: false, reason: reasonIn(el, 'removing the link') });
                    el.closest('form')?.reset();
                    await load();
                  }); }}>Remove</button></li>
                ))}
                {outgoing.length === 0 && <li className="muted">None</li>}
              </ul>
              <div className="row">
                <label>{KIND_WORD[link[1]]}<select name="target" required value={target} onChange={(e) => setTarget(e.target.value)}>
                  <option value="">Choose {link[1] === 'room' ? 'a room' : link[1] === 'supplier' ? 'a supplier' : 'a material'}…</option>
                  {targets.map((x) => <option key={x.id} value={x.id}>{x.code}: {x.name}</option>)}
                </select></label>
                <label>Reason for the link (also for removing one)<input name="linkReason" required /></label>
                <button disabled={!target}>Link</button>
              </div>
            </form>
          ) : (
            <ul>
              {outgoing.map((l) => <li key={l.toId}>{l.to_code}{nameOf(l.toId)}</li>)}
              {outgoing.length === 0 && <li className="muted">None</li>}
            </ul>
          )}
        </div>
      )}

      <div className="card">
        <h3>History</h3>
        <table>
          <thead><tr><th>When</th><th>What</th><th>By</th><th>Reason</th></tr></thead>
          <tbody>
            {[
              ...h.versions.map((v) => ({ at: v.changed_at, what: `Version ${v.version}: ${v.name}${v.active ? '' : ' (retired)'}${fieldText(it.kind, v.fields) ? `. ${fieldText(it.kind, v.fields)}` : ''}`, by: v.changed_by_name, reason: v.reason })),
              ...h.links.map((l) => ({ at: l.changed_at, what: `${l.active ? 'Linked' : 'Link removed'}: ${l.from_code} ${LINK_WORD[l.type] ?? l.type.replaceAll('_', ' ')} ${l.to_code}`, by: l.changed_by_name, reason: l.reason })),
            ].sort((x, y) => x.at.localeCompare(y.at)).map((r, i) => <tr key={i}><td>{when(r.at)}</td><td>{r.what}</td><td>{r.by}</td><td>{r.reason}</td></tr>)}
          </tbody>
        </table>
      </div>
    </>
  );
}
