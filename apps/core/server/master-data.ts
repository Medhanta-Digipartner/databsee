// Master data API (slice A4): items with insert-only versions and reasons (PL-06), links between items, history
// and CSV export. Read: core.masterdata.view or core.masterdata.edit; write: core.masterdata.edit (PL-01).
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { Sql, TransactionSql } from 'postgres';
import { z } from 'zod';
import { csv, HttpError } from './app.js';

type Need = (req: FastifyRequest, codes: string[]) => { id: string; fullName: string };

const text = z.string().trim().max(200).optional();
// D-24: the maintenance and cleaning parameters of an item, kept once here for every product (Logbook, TrueBatch,
// Qualification): hold times in hours, frequencies in days (calibration, preventive maintenance) or hours (cleaning of a
// frequency-based room), months (requalification). Whole numbers; empty means "not applicable". Due dates are never stored: products work them
// out from the last time the activity was done and these values.
const hours = z.number({ error: 'Hours must be a whole number.' }).int('Hours must be a whole number.').min(1).max(24 * 365).optional();
const days = z.number({ error: 'Days must be a whole number.' }).int('Days must be a whole number.').min(1).max(3650).optional();
const months = z.number({ error: 'Months must be a whole number.' }).int('Months must be a whole number.').min(1).max(240).optional();
// Owner 2026-11-16 (D-36): a room's grade is a pick list (EU GMP Annex 1 grades A to D, CNC = controlled not
// classified); no grade means none. Products compare grades, so a typo ("b ") must not get in.
export const GRADES = ['A', 'B', 'C', 'D', 'CNC'] as const;
// D-125: how the expiry follows from the shelf life, the same choices as TrueBatch packing.
export const EXPIRY_RULES = ['month before', 'same month'] as const;
// D-199: a product's microbial risk category (supports growth, long hold), for the automatic auditor.
export const MICROBIAL_RISKS = ['low', 'medium', 'high'] as const;
// D-166: a balance's weight figures: a number above 0 (to 9 decimals, as instrument_v1 publishes them).
const weight = (what: string) => z.number({ error: `${what} must be a number.` }).min(0.000000001, `${what} must be more than 0.`)
  .max(999999999, `${what} is too large.`).refine((n) => Number(n.toFixed(9)) === n, `${what} has more than 9 decimals.`).optional();
/** A balance among the instruments: its type names it (Balance, Analytical balance, Platform balance, ...). */
export const isBalance = (type: string | undefined | null) => /balance/i.test(type ?? '');
// D-231: the ERP's own number of the item (SAP material, vendor or equipment number), picked from the ERP Connector's
// data on the item screen ("Pick from the ERP"); empty means not set.
export const erpCode = z.string().trim().max(40, 'ERP code: up to 40 characters.').regex(/^([A-Za-z0-9][A-Za-z0-9._\/-]*)?$/, 'ERP code: letters, digits and . _ / - only.').optional();
const care = { cleanHoldHours: hours, dirtyHoldHours: hours, pmFrequencyDays: days, calibrationFrequencyDays: days, requalificationFrequencyMonths: months };
/** The system checks on each kind's own fields (A11 6 / SchM 20.6: no critical batch data is entered here). */
export const FIELDS = {
  // Owner 2026-11-14 (D-26): process equipment or an engineering (utility) system; products group them by it.
  // D-38 (owner, 2026-11-16): an isolator's or RABS's validated sterile timings, from its qualification (days, empty = not
  // applicable): how long a passed decontamination (VHP) stays valid, and how often every glove port is tested.
  // D-69 (owner, 2026-11-17): and how long a passed SIP (steam in place) stays valid (days, empty = not applicable).
  // D-191 (auditor views round 2): a QC laboratory equipment item may be marked a stability chamber, so readers find
  // chambers by the mark, not by words in the name.
  equipment: z.object({ type: text, make: text, model: text, serial: text, equipmentClass: z.enum(['process', 'engineering_system', 'laboratory']).optional(), ...care,
    decontaminationValidDays: days, gloveTestEveryDays: days, sipValidDays: days, stabilityChamber: z.boolean().optional(), erpCode }).strict()
    .refine((f) => !f.stabilityChamber || f.equipmentClass === 'laboratory', { message: 'A stability chamber is QC laboratory equipment: choose that category.' }),
  // D-166 (round 3, 1 Dec 2026): a balance's readability, capacity and minimum weight, in its weight unit (g or kg), from
  // its specification and qualification; optional; products that weigh (MMS dispensing) read them instead of the name.
  instrument: z.object({ type: text, make: text, model: text, serial: text, needsCalibration: z.boolean().optional(), ...care,
    readability: weight('Readability'), capacity: weight('Capacity'), minWeight: weight('Minimum weight'),
    weightUnit: z.enum(['g', 'kg'], { error: 'Weight unit must be g or kg.' }).optional() }).strict()
    .superRefine((f, ctx) => {
      const given = [f.readability, f.capacity, f.minWeight].some((x) => x !== undefined);
      const problem = (message: string) => ctx.addIssue({ code: 'custom', message });
      if (given && !isBalance(f.type)) problem('Readability, capacity and minimum weight are for a balance only (its type names it a balance).');
      if (given && !f.weightUnit) problem('Give the weight unit (g or kg) of the readability, capacity and minimum weight.');
      if (!given && f.weightUnit) problem('A weight unit goes with a readability, capacity or minimum weight.');
      if (f.capacity !== undefined && f.readability !== undefined && f.readability >= f.capacity) problem('The readability must be below the capacity.');
      if (f.capacity !== undefined && f.minWeight !== undefined && f.minWeight >= f.capacity) problem('The minimum weight must be below the capacity.');
      if (f.readability !== undefined && f.minWeight !== undefined && f.minWeight < f.readability) problem('The minimum weight cannot be below the readability.');
    }),
  // A room is operation-based (cleaned after use: dirty hold, clean hold) or frequency-based (cleaned every N hours).
  room: z.object({ area: text, grade: z.enum(GRADES, { error: 'Grade must be A, B, C, D, CNC or empty.' }).optional(), cleaningBasis: z.enum(['operation', 'frequency']).optional(), cleaningFrequencyHours: hours,
    cleanHoldHours: hours, dirtyHoldHours: hours, pmFrequencyDays: days, requalificationFrequencyMonths: months }).strict()
    .refine((f) => f.cleaningBasis !== 'frequency' || f.cleaningFrequencyHours !== undefined, { message: 'A frequency-based room needs its cleaning frequency (hours).' })
    .refine((f) => f.cleaningFrequencyHours === undefined || f.cleaningBasis === 'frequency', { message: 'Only a frequency-based room has a cleaning frequency.' }),
  material: z.object({ category: z.enum(['starting', 'packaging', 'intermediate', 'other'], { error: 'Choose a category.' }), unit: z.string().trim().min(1, 'Unit is required.').max(20), erpCode }).strict(),
  supplier: z.object({ address: text, erpCode }).strict(),
  // D-64 (owner, 2026-11-17): a bulk product (made in TrueBatch Tablets, e.g. tablets) or a pack (finished pack, made in
  // TrueBatch Tablets Packing, e.g. blister 10 x 10), so the designers offer only the right ones. Empty means not set.
  // D-69 (owner, 2026-11-17): antibiotic, the product needs product-changeover cleaning. Empty means not set.
  // D-125 (owner, 2026-11-20): master data owns the approved shelf life (whole months) and the expiry rule of the row it
  // is entered on (bulk or pack); TrueBatch packing reads them. Empty means not set.
  product: z.object({ strength: text, dosageForm: text,
    antibiotic: z.boolean({ error: 'Antibiotic must be yes or no.' }).optional(),
    shelfLifeMonths: z.number({ error: 'Shelf life must be a whole number of months.' }).int('Shelf life must be a whole number of months.')
      .min(1, 'Shelf life must be 1 to 120 months.').max(120, 'Shelf life must be 1 to 120 months.').optional(),
    expiryRule: z.enum(EXPIRY_RULES, { error: 'Expiry rule must be month before, same month or empty.' }).optional(),
    // D-199 (automatic auditor): product attributes. Empty means not set.
    parametricRelease: z.boolean({ error: 'Parametric release must be yes or no.' }).optional(),
    betaLactam: z.boolean({ error: 'Beta-lactam must be yes or no.' }).optional(),
    hazardous: z.boolean({ error: 'Hazardous must be yes or no.' }).optional(),
    microbialRiskCategory: z.enum(MICROBIAL_RISKS, { error: 'Microbial risk must be low, medium, high or empty.' }).optional(),
    veterinary: z.boolean({ error: 'Veterinary must be yes or no.' }).optional(),
    kind: z.enum(['bulk', 'pack'], { error: 'Product type must be bulk, pack or empty.' }).optional(), erpCode }).strict(),
  // D-178 (CO-4): the lists a room's area and an equipment item's type are picked from; the name is the value.
  area: z.object({}).strict(),
  equipment_type: z.object({}).strict(),
};
/** D-178: the fields picked from a list kept in master data: kind -> [field, list kind, words]. */
export const PICKED: Partial<Record<keyof typeof FIELDS, [string, 'area' | 'equipment_type', string]>> = {
  room: ['area', 'area', 'Area'],
  equipment: ['type', 'equipment_type', 'Equipment type'],
};
export type Kind = keyof typeof FIELDS;
const kind = z.enum(Object.keys(FIELDS) as [Kind, ...Kind[]]);

/** Which kinds each link type connects. */
const LINKS = {
  located_in: { from: ['equipment', 'instrument'], to: ['room'] },
  supplied_by: { from: ['material'], to: ['supplier'] },
  uses: { from: ['product'], to: ['material'] },
} as const;

const reason = z.string().trim().min(1, 'A reason is required.');
const READ = ['core.masterdata.view', 'core.masterdata.edit'];
const WRITE = ['core.masterdata.edit'];

/** D-178 (CO-4): an area or equipment type must be on its list (active), unless the item keeps the value it had. */
async function checkPicked(tx: Sql | TransactionSql, kind: Kind, fields: Record<string, unknown>, before: Record<string, unknown> = {}) {
  const picked = PICKED[kind];
  if (!picked) return;
  const [field, list, words] = picked;
  const value = fields[field];
  if (value === undefined || value === '' || value === before[field]) return;
  const [on] = await tx`select 1 from item_current where kind = ${list} and name = ${String(value)} and active`;
  if (!on) throw new HttpError(400, `${words} "${String(value)}" is not on the list: add it under Master data, ${list === 'area' ? 'Areas' : 'Equipment types'}, first.`);
}

export function registerMasterData(app: FastifyInstance, md: Sql, need: Need) {
  app.get('/api/items', async (req) => {
    need(req, READ);
    const q = z.object({ kind: kind.optional() }).parse(req.query);
    return md`select id, kind, code, name, fields, active, version, changed_at as "changedAt", changed_by_name as "changedBy"
      from item_current where ${q.kind ? md`kind = ${q.kind}` : md`true`} order by kind, code`;
  });

  app.post('/api/items', async (req) => {
    const me = need(req, WRITE);
    const b = z.object({ kind, code: z.string().trim(), name: z.string().trim().min(1, 'Name is required.'), fields: z.record(z.string(), z.unknown()).default({}), reason }).parse(req.body);
    const fields = FIELDS[b.kind].parse(b.fields);
    return md.begin(async (tx) => {
      // D-178 (CO-5): a clash names what clashes.
      const [used] = await tx`select 1 from item where kind = ${b.kind} and code = ${b.code}`;
      if (used) throw new HttpError(409, `Code ${b.code} is already used.`);
      if (b.kind === 'area' || b.kind === 'equipment_type') {   // a list holds each name once
        const [same] = await tx<{ code: string }[]>`select code from item_current where kind = ${b.kind} and name = ${b.name} and active`;
        if (same) throw new HttpError(409, `${b.name} is already on the list (code ${same.code}).`);
      }
      await checkPicked(tx, b.kind, fields);
      const [i] = await tx<{ id: string }[]>`insert into item (kind, code) values (${b.kind}, ${b.code}) returning id`;
      await tx`insert into item_version (item_id, version, name, fields, active, changed_by, changed_by_name, reason)
        values (${i!.id}, 1, ${b.name}, ${md.json(fields)}, true, ${me.id}, ${me.fullName}, ${b.reason})`;
      return { id: i!.id };
    });
  });

  app.patch('/api/items/:id', async (req) => {
    const me = need(req, WRITE);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const b = z.object({ name: z.string().trim().min(1).optional(), fields: z.record(z.string(), z.unknown()).optional(), active: z.boolean().optional(), reason }).parse(req.body);
    await md.begin(async (tx) => {
      const [cur] = await tx<{ kind: Kind; name: string; fields: object; active: boolean; version: number }[]>`
        select kind, name, fields, active, version from item_current where id = ${id}`;
      if (!cur) throw new HttpError(404, 'No such item.');
      const fields = b.fields ? FIELDS[cur.kind].parse(b.fields) : cur.fields;
      if (b.fields) await checkPicked(tx, cur.kind, fields as Record<string, unknown>, cur.fields as Record<string, unknown>);
      await tx`insert into item_version (item_id, version, name, fields, active, changed_by, changed_by_name, reason)
        values (${id}, ${cur.version + 1}, ${b.name ?? cur.name}, ${md.json(fields as never)}, ${b.active ?? cur.active}, ${me.id}, ${me.fullName}, ${b.reason})`;
    });
    return { ok: true };
  });

  app.get('/api/items/:id/history', async (req) => {
    need(req, READ);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const [item] = await md`select * from item_current where id = ${id}`;
    if (!item) throw new HttpError(404, 'No such item.');
    return {
      item,
      versions: await md`select version, name, fields, active, changed_by_name, changed_at, reason from item_version where item_id = ${id} order by version`,
      links: await md`select l.type, l.active, l.changed_by_name, l.changed_at, l.reason, f.kind as from_kind, f.code as from_code, t.kind as to_kind, t.code as to_code
        from link_event l join item f on f.id = l.from_item join item t on t.id = l.to_item where ${id} in (l.from_item, l.to_item) order by l.id`,
      current: await md`select l.type, l.from_item as "fromId", l.to_item as "toId", f.code as from_code, t.code as to_code, f.kind as from_kind, t.kind as to_kind
        from item_link_current l join item f on f.id = l.from_item join item t on t.id = l.to_item where ${id} in (l.from_item, l.to_item) order by l.type, f.code, t.code`,
    };
  });

  // Switch a link between two items on or off, with a reason.
  app.post('/api/item-links', async (req) => {
    const me = need(req, WRITE);
    const b = z.object({ fromId: z.string().uuid(), toId: z.string().uuid(), type: z.enum(['located_in', 'supplied_by', 'uses']), active: z.boolean(), reason }).parse(req.body);
    await md.begin(async (tx) => {
      const kinds = await tx<{ id: string; kind: string }[]>`select id, kind from item where id in (${b.fromId}, ${b.toId})`;
      const k = (id: string) => kinds.find((x) => x.id === id)?.kind;
      const rule = LINKS[b.type];
      if (!(rule.from as readonly string[]).includes(k(b.fromId) ?? '') || !(rule.to as readonly string[]).includes(k(b.toId) ?? '')) {
        throw new HttpError(400, `"${b.type}" links ${rule.from.join('/')} to ${rule.to.join('/')}.`);
      }
      const [has] = await tx`select 1 from item_link_current where from_item = ${b.fromId} and to_item = ${b.toId} and type = ${b.type}`;
      if (Boolean(has) === b.active) throw new HttpError(409, b.active ? 'Already linked.' : 'Not linked.');
      // An item is located in one room at a time: moving it ends the old link in the same transaction.
      if (b.active && b.type === 'located_in') {
        const old = await tx<{ to_item: string }[]>`select to_item from item_link_current where from_item = ${b.fromId} and type = 'located_in'`;
        for (const o of old) {
          await tx`insert into link_event (from_item, to_item, type, active, changed_by, changed_by_name, reason)
            values (${b.fromId}, ${o.to_item}, 'located_in', false, ${me.id}, ${me.fullName}, ${b.reason})`;
        }
      }
      await tx`insert into link_event (from_item, to_item, type, active, changed_by, changed_by_name, reason)
        values (${b.fromId}, ${b.toId}, ${b.type}, ${b.active}, ${me.id}, ${me.fullName}, ${b.reason})`;
    });
    return { ok: true };
  });

  // PL-06: readable audit trail of master data.
  app.get('/api/export/master-data-history.csv', async (req, reply) => {
    need(req, READ);
    const rows = await md`select i.kind, i.code, v.version, v.name, v.fields::text as fields, v.active, v.changed_by_name, v.changed_at, v.reason
      from item_version v join item i on i.id = v.item_id
      union all
      select 'link:' || l.type, f.code || ' -> ' || t.code, null, null, null, l.active, l.changed_by_name, l.changed_at, l.reason
      from link_event l join item f on f.id = l.from_item join item t on t.id = l.to_item
      order by changed_at`;
    reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="master-data-history.csv"');
    return csv(rows as unknown as Record<string, unknown>[]);
  });
}
