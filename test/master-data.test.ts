// Slice A4: master data in core, and its published views read by a linked product.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { coreApp, makeEmployee, run, signIn } from './core.js';
import { enableLogin, sqlstate } from './db.js';

let t: Awaited<ReturnType<typeof coreApp>>;
let editor: Awaited<ReturnType<typeof signIn>>;
const code = (s: string) => `${s}-${run}`.toUpperCase();

beforeAll(async () => {
  t = await coreApp();
  await makeEmployee(`mdedit${run}`, ['core.masterdata.edit']);
  editor = await signIn(t.app, `mdedit${run}`);
  // D-178: an equipment type is picked from its list; the types these tests use are on it.
  for (const name of ['Isolator', 'Tank']) await editor.call('POST', '/api/items', { kind: 'equipment_type', code: code(`T${name}`), name, reason: 'list' });
});
afterAll(async () => { await t.sql.end(); await t.md.end(); });

async function add(kind: string, c: string, name: string, fields: object = {}) {
  const res = await editor.call('POST', '/api/items', { kind, code: c, name, fields, reason: 'initial load' });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().id as string;
}

describe('PL-01 only master-data editors change master data', () => {
  it('PL-01 a viewer reads but cannot add or change', async () => {
    await makeEmployee(`mdview${run}`, ['core.masterdata.view']);
    const viewer = await signIn(t.app, `mdview${run}`);
    expect((await viewer.call('GET', '/api/items?kind=room')).statusCode).toBe(200);
    expect((await viewer.call('POST', '/api/items', { kind: 'room', code: code('VR'), name: 'x', reason: 'r' })).statusCode).toBe(403);
    await makeEmployee(`mdnone${run}`);
    expect((await (await signIn(t.app, `mdnone${run}`)).call('GET', '/api/items')).statusCode).toBe(403);
  });
});

describe('PL-06 audit trail of master data', () => {
  it('PL-06 a change needs a reason; every version stays readable with who, when and why', async () => {
    const id = await add('equipment', code('GR'), 'Granulator', { make: 'Acme' });
    expect((await editor.call('PATCH', `/api/items/${id}`, { name: 'Granulator 2', reason: '' })).statusCode).toBe(400);
    expect((await editor.call('PATCH', `/api/items/${id}`, { name: 'Rapid mixer granulator', reason: 'name per URS' })).statusCode).toBe(200);
    const h = (await editor.call('GET', `/api/items/${id}/history`)).json();
    expect(h.versions.map((v: { name: string; reason: string; changed_by_name: string }) => [v.name, v.reason, v.changed_by_name]))
      .toEqual([['Granulator', 'initial load', `Name of mdedit${run}`], ['Rapid mixer granulator', 'name per URS', `Name of mdedit${run}`]]);
  });

  it('PL-06 versions, items and links cannot be changed or deleted', async () => {
    expect(await sqlstate(t.md`update item_version set name = 'x'`)).toBe('42501');
    expect(await sqlstate(t.md`delete from item`)).toBe('42501');
    expect(await sqlstate(t.md`update link_event set reason = 'x'`)).toBe('42501');
  });

  it('PL-06 a code is never reused within its kind, and fields are checked', async () => {
    await add('room', code('R1'), 'Granulation room');
    expect((await editor.call('POST', '/api/items', { kind: 'room', code: code('R1'), name: 'Other', reason: 'r' })).statusCode).toBe(409);
    expect((await editor.call('POST', '/api/items', { kind: 'material', code: code('M0'), name: 'No unit', fields: { category: 'starting' }, reason: 'r' })).statusCode).toBe(400);
    await add('material', code('MI'), 'Granulate intermediate', { category: 'intermediate', unit: 'kg' });
    expect((await editor.call('POST', '/api/items', { kind: 'material', code: code('MX'), name: 'Bad category', fields: { category: 'bulk', unit: 'kg' }, reason: 'r' })).statusCode).toBe(400);
    expect((await editor.call('POST', '/api/items', { kind: 'room', code: code('R9'), name: 'x', fields: { colour: 'red' }, reason: 'r' })).statusCode).toBe(400);
  });

  it('PL-06 a room grade is picked from A, B, C, D, CNC or none; anything else is refused (D-36)', async () => {
    const room = (grade: unknown) => editor.call('POST', '/api/items', { kind: 'room', code: code(`G${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields: grade === undefined ? {} : { grade }, reason: 'r' });
    for (const g of ['A', 'B', 'C', 'D', 'CNC', undefined]) expect((await room(g)).statusCode).toBe(200);
    for (const g of ['b ', 'b', 'E', 'ISO 5', '']) {
      const res = await room(g);
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Grade must be A, B, C, D, CNC or empty.');
    }
  });

  it('PL-06 the history exports as readable CSV, links included', async () => {
    const res = await editor.call('GET', '/api/export/master-data-history.csv');
    expect(res.body.split('\n')[0]).toBe('kind,code,version,name,fields,active,changed_by_name,changed_at,reason');
    expect(res.body).toContain(`equipment,${code('GR')},2,Rapid mixer granulator`);
  });
});

describe('PL-08 products read master data live through the views', () => {
  it('PL-08 a linked product sees the current version, its room, and retired items as inactive', async () => {
    const room = await add('room', code('R2'), 'Compression room', { grade: 'D' });
    const press = await add('equipment', code('TP'), 'Tablet press', { make: 'Fette' });
    expect((await editor.call('POST', '/api/item-links', { fromId: press, toId: room, type: 'located_in', active: true, reason: 'installed' })).statusCode).toBe(200);

    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['equipment_v1', 'room_v1'], true, 'CC-MD', 'hello reads equipment')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });

    const read = async () => (await hello`select code, name, version, active, room_code, read_at, data_as_of from report.equipment_v1 where code = ${code('TP')}`)[0];
    expect(await read()).toMatchObject({ name: 'Tablet press', version: 1, active: true, room_code: code('R2') });

    await editor.call('PATCH', `/api/items/${press}`, { name: 'Tablet press 2', reason: 'renamed' });
    expect(await read()).toMatchObject({ name: 'Tablet press 2', version: 2 });          // live: no copy anywhere
    await editor.call('PATCH', `/api/items/${press}`, { active: false, reason: 'retired' });
    expect(await read()).toMatchObject({ active: false });

    expect(await sqlstate(hello`select * from public.item_version`)).toBe('42501');            // never the raw tables
    expect(await sqlstate(hello`select * from report.material_v1`)).toBe('42501');         // only the linked views
    await su`select platform.set_link('hello_app', array['equipment_v1', 'room_v1'], false, 'CC-MD2', 'cleanup')`;
    expect(await sqlstate(read())).toBe('42501');
    await hello.end();
    await su.end();
  });

  it('PL-08 moving equipment to another room ends the old location; links only join the right kinds', async () => {
    const r3 = await add('room', code('R3'), 'Room 3');
    const r4 = await add('room', code('R4'), 'Room 4');
    const eq = await add('equipment', code('BL'), 'Blender');
    const supplier = await add('supplier', code('S1'), 'Supplier one');
    await editor.call('POST', '/api/item-links', { fromId: eq, toId: r3, type: 'located_in', active: true, reason: 'installed' });
    await editor.call('POST', '/api/item-links', { fromId: eq, toId: r4, type: 'located_in', active: true, reason: 'moved' });
    const h = (await editor.call('GET', `/api/items/${eq}/history`)).json();
    expect(h.current.map((l: { to_code: string }) => l.to_code)).toEqual([code('R4')]);
    expect((await editor.call('POST', '/api/item-links', { fromId: eq, toId: supplier, type: 'supplied_by', active: true, reason: 'x' })).statusCode).toBe(400);
  });
});

describe('PL-08 maintenance, cleaning and requalification parameters are kept once in master data (D-24)', () => {
  it('PL-08 the parameters are checked: whole numbers in range, and a frequency-based room needs its frequency', async () => {
    const bad = (kind: string, fields: object) => editor.call('POST', '/api/items', { kind, code: code(`P${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields, reason: 'r' });
    expect((await bad('equipment', { cleanHoldHours: 1.5 })).statusCode).toBe(400);
    expect((await bad('equipment', { dirtyHoldHours: 0 })).statusCode).toBe(400);
    expect((await bad('equipment', { pmFrequencyDays: '30' })).statusCode).toBe(400);
    expect((await bad('room', { cleaningBasis: 'frequency' })).json().error).toMatch(/needs its cleaning frequency/);
    expect((await bad('room', { cleaningFrequencyHours: 24 })).json().error).toMatch(/Only a frequency-based room/);
    expect((await bad('room', { calibrationFrequencyDays: 30 })).statusCode).toBe(400);   // rooms are not calibrated
    expect((await bad('equipment', { decontaminationValidDays: 0 })).statusCode).toBe(400);
    expect((await bad('equipment', { gloveTestEveryDays: 2.5 })).statusCode).toBe(400);
    expect((await bad('room', { gloveTestEveryDays: 7 })).statusCode).toBe(400);   // only equipment has glove ports
  });

  it('PL-08 an isolator\'s decontamination validity and glove test interval are equipment fields, read through equipment_v1 (D-38)', async () => {
    await add('equipment', code('ISO'), 'Filling isolator', { type: 'Isolator', decontaminationValidDays: 7, gloveTestEveryDays: 1 });
    await add('equipment', code('MIX'), 'Mixer');
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['equipment_v1'], true, 'CC-MD4', 'hello reads the sterile timings')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    expect(await hello`select code, decontamination_valid_days, glove_test_every_days from report.equipment_v1 where code in (${code('ISO')}, ${code('MIX')}) order by code`)
      .toEqual([{ code: code('ISO'), decontamination_valid_days: 7, glove_test_every_days: 1 }, { code: code('MIX'), decontamination_valid_days: null, glove_test_every_days: null }]);
    await hello.end();
    await su.end();
  });

  it('PL-08 a product is bulk or pack (optional), read through product_v1 as kind (D-64)', async () => {
    const bulk = await add('product', code('PB'), 'Paracetamol tablets 500 mg', { kind: 'bulk', strength: '500 mg', dosageForm: 'Tablet' });
    await add('product', code('PP'), 'Paracetamol tablets 500 mg blister 10 x 10', { kind: 'pack' });
    await add('product', code('PN'), 'Old product, not set');
    for (const k of ['Bulk', 'finished', '']) {
      const res = await editor.call('POST', '/api/items', { kind: 'product', code: code(`PX${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields: { kind: k }, reason: 'r' });
      expect(res.statusCode).toBe(400);
      expect(res.body).toContain('Product type must be bulk, pack or empty.');
    }
    expect((await editor.call('PATCH', `/api/items/${bulk}`, { fields: { kind: 'pack', strength: '500 mg' }, reason: 'set by mistake, corrected' })).statusCode).toBe(200);
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['product_v1'], true, 'CC-MD4', 'hello reads the product type')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    expect(await hello`select code, kind from report.product_v1 where code in (${code('PB')}, ${code('PP')}, ${code('PN')}) order by code`)
      .toEqual([{ code: code('PB'), kind: 'pack' }, { code: code('PN'), kind: null }, { code: code('PP'), kind: 'pack' }]);
    // PL-08: kind was added after data_as_of, so the view only grew (antibiotic followed it, D-69).
    const cols = await su<{ column_name: string; data_type: string }[]>`select column_name, data_type from information_schema.columns
      where table_schema = 'report' and table_name = 'product_v1' order by ordinal_position`;
    expect(cols.map((c) => c.column_name)).toEqual(['id', 'code', 'name', 'version', 'active', 'strength', 'dosage_form', 'read_at', 'data_as_of', 'kind', 'antibiotic', 'shelf_life_months', 'expiry_rule',
      'parametric_release', 'beta_lactam', 'hazardous', 'microbial_risk_category', 'veterinary', 'erp_code']);   // D-199, then D-231 erp_code last
    expect(cols.find((c) => c.column_name === 'kind')!.data_type).toBe('text');
    await su`select platform.set_link('hello_app', array['product_v1'], false, 'CC-MD4', 'cleanup')`;
    await hello.end();
    await su.end();
  });

  it('PL-08 an equipment\'s SIP validity and a product\'s antibiotic flag are optional fields, read through the views as last columns (D-69)', async () => {
    const bad = (kind: string, fields: object) => editor.call('POST', '/api/items', { kind, code: code(`S${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields, reason: 'r' });
    const sip = await add('equipment', code('SIP'), 'Filling line tank', { type: 'Tank', sipValidDays: 3 });
    await add('equipment', code('NOS'), 'Blender');
    const ab = await add('product', code('AB'), 'Amoxicillin capsules 500 mg', { kind: 'bulk', antibiotic: true });
    await add('product', code('AN'), 'Paracetamol tablets 650 mg', { antibiotic: false });
    await add('product', code('AU'), 'Old product, not set');
    expect((await bad('equipment', { sipValidDays: 0 })).statusCode).toBe(400);
    expect((await bad('equipment', { sipValidDays: 1.5 })).statusCode).toBe(400);
    expect((await bad('equipment', { sipValidDays: '3' })).statusCode).toBe(400);
    expect((await bad('room', { sipValidDays: 3 })).statusCode).toBe(400);   // only equipment
    for (const v of ['yes', 1, 'true']) {
      const res = await editor.call('POST', '/api/items', { kind: 'product', code: code(`AX${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields: { antibiotic: v }, reason: 'r' });
      expect(res.statusCode).toBe(400);
    }
    expect((await bad('equipment', { antibiotic: true })).statusCode).toBe(400);   // only products
    // PATCH replaces the whole fields object.
    expect((await editor.call('PATCH', `/api/items/${sip}`, { fields: { type: 'Tank', sipValidDays: 5 }, reason: 'requalified' })).statusCode).toBe(200);
    expect((await editor.call('PATCH', `/api/items/${ab}`, { fields: { kind: 'bulk', antibiotic: true, strength: '500 mg' }, reason: 'strength added' })).statusCode).toBe(200);
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['equipment_v1', 'product_v1'], true, 'CC-MD4', 'hello reads SIP validity and antibiotic')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    expect(await hello`select code, sip_valid_days from report.equipment_v1 where code in (${code('SIP')}, ${code('NOS')}) order by code`)
      .toEqual([{ code: code('NOS'), sip_valid_days: null }, { code: code('SIP'), sip_valid_days: 5 }]);
    expect(await hello`select code, antibiotic from report.product_v1 where code in (${code('AB')}, ${code('AN')}, ${code('AU')}) order by code`)
      .toEqual([{ code: code('AB'), antibiotic: true }, { code: code('AN'), antibiotic: false }, { code: code('AU'), antibiotic: null }]);
    const cols = async (view: string) => su<{ column_name: string; data_type: string }[]>`select column_name, data_type from information_schema.columns
      where table_schema = 'report' and table_name = ${view} order by ordinal_position`;
    const eq = await cols('equipment_v1');
    expect(eq.map((c) => c.column_name)).toEqual(['id', 'code', 'name', 'version', 'active', 'type', 'make', 'model', 'serial', 'room_code', 'read_at', 'data_as_of',
      'clean_hold_hours', 'dirty_hold_hours', 'pm_frequency_days', 'calibration_frequency_days', 'requalification_frequency_months', 'equipment_class',
      'decontamination_valid_days', 'glove_test_every_days', 'sip_valid_days', 'stability_chamber', 'erp_code']);   // D-191 stability_chamber, D-231 erp_code last
    expect(eq.find((c) => c.column_name === 'sip_valid_days')!.data_type).toBe('integer');
    expect(eq.at(-2)!.data_type).toBe('boolean');
    const pr = await cols('product_v1');
    expect(pr.map((c) => c.column_name)).toEqual(['id', 'code', 'name', 'version', 'active', 'strength', 'dosage_form', 'read_at', 'data_as_of', 'kind', 'antibiotic', 'shelf_life_months', 'expiry_rule',
      'parametric_release', 'beta_lactam', 'hazardous', 'microbial_risk_category', 'veterinary', 'erp_code']);   // D-199, then D-231 erp_code last
    expect(pr.find((c) => c.column_name === 'antibiotic')!.data_type).toBe('boolean');
    await su`select platform.set_link('hello_app', array['equipment_v1', 'product_v1'], false, 'CC-MD4', 'cleanup')`;
    await hello.end();
    await su.end();
  });

  it('PL-08 a balance\'s readability, capacity and minimum weight are optional instrument fields, checked, read through instrument_v1 as last columns (D-166)', async () => {
    const bad = (fields: object) => editor.call('POST', '/api/items', { kind: 'instrument', code: code(`W${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields, reason: 'r' });
    const bal = await add('instrument', code('WB'), 'Precision balance 6 kg', { type: 'Balance', readability: 0.01, capacity: 6200, minWeight: 0.5, weightUnit: 'g' });
    await add('instrument', code('WP'), 'Platform balance 300 kg', { type: 'Platform balance', readability: 0.001, capacity: 300, weightUnit: 'kg' });
    await add('instrument', code('WN'), 'Balance set up before D-166', { type: 'Balance' });
    for (const f of [
      { type: 'Balance', readability: 0, capacity: 10, weightUnit: 'g' },             // not above 0
      { type: 'Balance', readability: -0.1, weightUnit: 'g' },
      { type: 'Balance', readability: '0.01', weightUnit: 'g' },                      // a number, not text
      { type: 'Balance', readability: 0.01 },                                         // no unit
      { type: 'Balance', weightUnit: 'g' },                                           // a unit with no figure
      { type: 'Balance', readability: 0.01, weightUnit: 'mg' },                       // g or kg only
      { type: 'Balance', readability: 10, capacity: 10, weightUnit: 'g' },            // readability below the capacity
      { type: 'Balance', capacity: 10, minWeight: 10, weightUnit: 'g' },              // minimum weight below the capacity
      { type: 'Balance', readability: 0.01, minWeight: 0.001, weightUnit: 'g' },      // minimum weight not below the readability
      { type: 'pH meter', readability: 0.01, weightUnit: 'g' },                       // balances only
    ]) expect((await bad(f)).statusCode, JSON.stringify(f)).toBe(400);
    expect((await editor.call('POST', '/api/items', { kind: 'equipment', code: code('WE'), name: 'x', fields: { readability: 0.01, weightUnit: 'g' }, reason: 'r' })).statusCode).toBe(400);
    // A change is a new version with its reason.
    expect((await editor.call('PATCH', `/api/items/${bal}`, { fields: { type: 'Balance', readability: 0.01, capacity: 6100, minWeight: 0.5, weightUnit: 'g' },
      reason: 'capacity per the new calibration certificate' })).statusCode).toBe(200);
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['instrument_v1'], true, 'CC-MD4', 'hello reads the balance figures')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    const rows = await hello`select code, version, readability::text, capacity::text, min_weight::text, weight_unit from report.instrument_v1
      where code in (${code('WB')}, ${code('WP')}, ${code('WN')}) order by code`;
    expect(rows).toEqual([
      { code: code('WB'), version: 2, readability: '0.01', capacity: '6100', min_weight: '0.5', weight_unit: 'g' },
      { code: code('WN'), version: 1, readability: null, capacity: null, min_weight: null, weight_unit: null },
      { code: code('WP'), version: 1, readability: '0.001', capacity: '300', min_weight: null, weight_unit: 'kg' },
    ]);
    const cols = await su<{ column_name: string; data_type: string }[]>`select column_name, data_type from information_schema.columns
      where table_schema = 'report' and table_name = 'instrument_v1' order by ordinal_position`;
    expect(cols.map((c) => c.column_name)).toEqual(['id', 'code', 'name', 'version', 'active', 'type', 'make', 'model', 'serial', 'needs_calibration', 'room_code', 'read_at', 'data_as_of',
      'clean_hold_hours', 'dirty_hold_hours', 'pm_frequency_days', 'calibration_frequency_days', 'requalification_frequency_months',
      'readability', 'capacity', 'min_weight', 'weight_unit']);
    expect(cols.slice(-4).map((c) => c.data_type)).toEqual(['numeric', 'numeric', 'numeric', 'text']);
    await su`select platform.set_link('hello_app', array['instrument_v1'], false, 'CC-MD4', 'cleanup')`;
    await hello.end();
    await su.end();
  });

  it('PL-08 master data owns a product\'s approved shelf life and expiry rule, versioned, read through product_v1 as last columns (D-125)', async () => {
    const bad = (kind: string, fields: object) => editor.call('POST', '/api/items', { kind, code: code(`L${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields, reason: 'r' });
    const pk = await add('product', code('SLP'), 'Metformin 500 mg blister 10 x 10', { kind: 'pack', shelfLifeMonths: 24, expiryRule: 'month before' });
    await add('product', code('SLB'), 'Metformin tablets 500 mg', { kind: 'bulk', shelfLifeMonths: 36 });
    await add('product', code('SLN'), 'Old product, not set');
    for (const f of [{ shelfLifeMonths: 0 }, { shelfLifeMonths: 121 }, { shelfLifeMonths: 1.5 }, { shelfLifeMonths: '24' }, { expiryRule: 'end of month' }])
      expect((await bad('product', f)).statusCode).toBe(400);
    expect((await bad('equipment', { shelfLifeMonths: 24 })).statusCode).toBe(400);   // only products
    // A change is a new version with its reason.
    expect((await editor.call('PATCH', `/api/items/${pk}`, { fields: { kind: 'pack', shelfLifeMonths: 36, expiryRule: 'same month' }, reason: 'stability data: 36 months approved' })).statusCode).toBe(200);
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['product_v1'], true, 'CC-MD4', 'hello reads the shelf life')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    expect(await hello`select code, version, shelf_life_months, expiry_rule from report.product_v1 where code in (${code('SLP')}, ${code('SLB')}, ${code('SLN')}) order by code`)
      .toEqual([{ code: code('SLB'), version: 1, shelf_life_months: 36, expiry_rule: null }, { code: code('SLN'), version: 1, shelf_life_months: null, expiry_rule: null },
        { code: code('SLP'), version: 2, shelf_life_months: 36, expiry_rule: 'same month' }]);
    const cols = await su<{ column_name: string; data_type: string }[]>`select column_name, data_type from information_schema.columns
      where table_schema = 'report' and table_name = 'product_v1' order by ordinal_position`;
    expect(cols.slice(-8, -6).map((c) => [c.column_name, c.data_type])).toEqual([['shelf_life_months', 'integer'], ['expiry_rule', 'text']]);
    await su`select platform.set_link('hello_app', array['product_v1'], false, 'CC-MD4', 'cleanup')`;
    await hello.end();
    await su.end();
  });

  it('PL-08 a product\'s parametric release, beta-lactam, hazardous, microbial risk and veterinary attributes are optional fields, read through product_v1 as last columns (D-199)', async () => {
    const bad = (kind: string, fields: object) => editor.call('POST', '/api/items', { kind, code: code(`Q${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields, reason: 'r' });
    const pen = await add('product', code('QBL'), 'Amoxicillin capsules 250 mg', { kind: 'bulk', antibiotic: true, betaLactam: true, microbialRiskCategory: 'low' });
    await add('product', code('QPR'), 'Water for injection 10 ml', { parametricRelease: true, hazardous: false, microbialRiskCategory: 'high', veterinary: false });
    await add('product', code('QHZ'), 'Methotrexate tablets 2.5 mg', { hazardous: true, veterinary: true });
    await add('product', code('QNS'), 'Old product, not set');
    for (const f of [{ parametricRelease: 'yes' }, { betaLactam: 1 }, { hazardous: 'true' }, { veterinary: 0 }, { microbialRiskCategory: 'Low' },
      { microbialRiskCategory: 'very high' }, { microbialRiskCategory: true }])
      expect((await bad('product', f)).statusCode, JSON.stringify(f)).toBe(400);
    expect((await bad('equipment', { hazardous: true })).statusCode).toBe(400);   // only products
    expect((await bad('room', { microbialRiskCategory: 'low' })).statusCode).toBe(400);
    // A change is a new version with its reason.
    expect((await editor.call('PATCH', `/api/items/${pen}`, { fields: { kind: 'bulk', antibiotic: true, betaLactam: true, microbialRiskCategory: 'medium' }, reason: 'risk assessment updated' })).statusCode).toBe(200);
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['product_v1'], true, 'CC-MD4', 'hello reads the product attributes')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    expect(await hello`select code, version, antibiotic, parametric_release, beta_lactam, hazardous, microbial_risk_category, veterinary from report.product_v1
      where code in (${code('QBL')}, ${code('QPR')}, ${code('QHZ')}, ${code('QNS')}) order by code`).toEqual([
      { code: code('QBL'), version: 2, antibiotic: true, parametric_release: null, beta_lactam: true, hazardous: null, microbial_risk_category: 'medium', veterinary: null },
      { code: code('QHZ'), version: 1, antibiotic: null, parametric_release: null, beta_lactam: null, hazardous: true, microbial_risk_category: null, veterinary: true },
      { code: code('QNS'), version: 1, antibiotic: null, parametric_release: null, beta_lactam: null, hazardous: null, microbial_risk_category: null, veterinary: null },
      { code: code('QPR'), version: 1, antibiotic: null, parametric_release: true, beta_lactam: null, hazardous: false, microbial_risk_category: 'high', veterinary: false },
    ]);
    const cols = await su<{ column_name: string; data_type: string }[]>`select column_name, data_type from information_schema.columns
      where table_schema = 'report' and table_name = 'product_v1' order by ordinal_position`;
    expect(cols.slice(-6, -1).map((c) => [c.column_name, c.data_type])).toEqual([['parametric_release', 'boolean'], ['beta_lactam', 'boolean'], ['hazardous', 'boolean'],
      ['microbial_risk_category', 'text'], ['veterinary', 'boolean']]);
    await su`select platform.set_link('hello_app', array['product_v1'], false, 'CC-MD4', 'cleanup')`;
    await hello.end();
    await su.end();
  });

  it('PL-08 the ERP code of a material, product, supplier or equipment item is an optional, versioned field, read as the last column erp_code (D-231)', async () => {
    const bad = (kind: string, fields: object) => editor.call('POST', '/api/items', { kind, code: code(`E${Math.random().toString(36).slice(2, 6)}`), name: 'x', fields, reason: 'r' });
    const mat = await add('material', code('EM1'), 'Paracetamol', { category: 'starting', unit: 'kg', erpCode: '11000001' });
    await add('supplier', code('ES1'), 'Deccan Molecules', { erpCode: '100004' });
    await add('equipment', code('EE1'), 'Fluid bed dryer', { equipmentClass: 'process', erpCode: '10000104' });
    await add('product', code('EP1'), 'Paracetamol 500 mg tablets', { kind: 'bulk', erpCode: 'MZ-FG/R10' });
    for (const f of [{ erpCode: 'has space' }, { erpCode: '-lead' }, { erpCode: 'x'.repeat(41) }, { erpCode: 11000001 }])
      expect((await bad('supplier', f)).statusCode, JSON.stringify(f)).toBe(400);
    expect((await bad('room', { erpCode: '1' })).statusCode).toBe(400);   // not for rooms
    expect((await editor.call('PATCH', `/api/items/${mat}`, { fields: { category: 'starting', unit: 'kg', erpCode: '11000002' }, reason: 'picked again from the ERP' })).statusCode).toBe(200);
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    const one = async (view: string, c: string) => (await su.unsafe(`select erp_code, version from report.${view} where code = $1`, [c]))[0];
    expect(await one('material_v1', code('EM1'))).toEqual({ erp_code: '11000002', version: 2 });
    expect(await one('supplier_v1', code('ES1'))).toEqual({ erp_code: '100004', version: 1 });
    expect(await one('equipment_v1', code('EE1'))).toEqual({ erp_code: '10000104', version: 1 });
    expect(await one('product_v1', code('EP1'))).toEqual({ erp_code: 'MZ-FG/R10', version: 1 });
    for (const v of ['material_v1', 'supplier_v1', 'equipment_v1', 'product_v1']) {
      const [last] = await su<{ column_name: string }[]>`select column_name from information_schema.columns where table_schema = 'report' and table_name = ${v} order by ordinal_position desc limit 1`;
      expect(last!.column_name, v).toBe('erp_code');
    }
    await su.end();
  });

  it('PL-08 a linked product reads them from the views; a change is a new version with its reason', async () => {
    const press = await add('equipment', code('FP'), 'Rotary press', { cleanHoldHours: 72, dirtyHoldHours: 8, pmFrequencyDays: 90, calibrationFrequencyDays: 180, requalificationFrequencyMonths: 24 });
    const bal = await add('instrument', code('IB'), 'Balance', { needsCalibration: true, calibrationFrequencyDays: 30, requalificationFrequencyMonths: 12 });
    const store = await add('room', code('ST'), 'RM store', { cleaningBasis: 'frequency', cleaningFrequencyHours: 168, requalificationFrequencyMonths: 36 });
    const granulation = await add('room', code('GN'), 'Granulation room', { cleanHoldHours: 24, dirtyHoldHours: 4 });
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    await su`select platform.set_link('hello_app', array['equipment_v1', 'instrument_v1', 'room_v1'], true, 'CC-MD3', 'hello reads the parameters')`;
    await enableLogin('hello_app');
    const hello = postgres({ database: 'master_data', username: 'hello_app', password: 'test-only', onnotice: () => {}, max: 1 });
    const eq = async () => (await hello`select clean_hold_hours, dirty_hold_hours, pm_frequency_days, calibration_frequency_days, requalification_frequency_months
      from report.equipment_v1 where code = ${code('FP')}`)[0];
    expect(await eq()).toEqual({ clean_hold_hours: 72, dirty_hold_hours: 8, pm_frequency_days: 90, calibration_frequency_days: 180, requalification_frequency_months: 24 });
    expect((await hello`select calibration_frequency_days, requalification_frequency_months, needs_calibration from report.instrument_v1 where code = ${code('IB')}`)[0])
      .toEqual({ calibration_frequency_days: 30, requalification_frequency_months: 12, needs_calibration: true });
    expect((await hello`select code, cleaning_basis, cleaning_frequency_hours, clean_hold_hours, dirty_hold_hours, requalification_frequency_months
      from report.room_v1 where code in (${code('ST')}, ${code('GN')}) order by code`)).toEqual([
      { code: code('GN'), cleaning_basis: 'operation', cleaning_frequency_hours: null, clean_hold_hours: 24, dirty_hold_hours: 4, requalification_frequency_months: null },
      { code: code('ST'), cleaning_basis: 'frequency', cleaning_frequency_hours: 168, clean_hold_hours: null, dirty_hold_hours: null, requalification_frequency_months: 36 },
    ]);
    // A change of a hold time is a new version with its reason, and products read it at once (no copy anywhere).
    expect((await editor.call('PATCH', `/api/items/${press}`, { fields: { cleanHoldHours: 48, dirtyHoldHours: 8, pmFrequencyDays: 90, calibrationFrequencyDays: 180, requalificationFrequencyMonths: 24 },
      reason: 'Clean hold per cleaning validation report CV-014' })).statusCode).toBe(200);
    expect((await eq())!.clean_hold_hours).toBe(48);
    const h = (await editor.call('GET', `/api/items/${press}/history`)).json();
    expect(h.versions.at(-1)).toMatchObject({ version: 2, reason: 'Clean hold per cleaning validation report CV-014' });
    expect(bal && store && granulation).toBeTruthy();
    // D-26: equipment is process equipment (default) or an engineering system; anything else is refused.
    const ahu = await add('equipment', code('AH'), 'Air handling unit', { equipmentClass: 'engineering_system' });
    // R7-8: QC laboratory equipment is its own category (kept out of production OEE and cleaning).
    const oven = await add('equipment', code('LO'), 'Hot air oven', { equipmentClass: 'laboratory' });
    expect((await hello`select code, equipment_class from report.equipment_v1 where code in (${code('FP')}, ${code('AH')}, ${code('LO')}) order by code`))
      .toEqual([{ code: code('AH'), equipment_class: 'engineering_system' }, { code: code('FP'), equipment_class: 'process' }, { code: code('LO'), equipment_class: 'laboratory' }]);
    expect(ahu && oven).toBeTruthy();
    expect((await editor.call('PATCH', `/api/items/${press}`, { fields: { equipmentClass: 'utility' }, reason: 'x' })).statusCode).toBe(400);
    // D-191: a QC laboratory item may be marked a stability chamber (found by the mark, not its name); only QC laboratory equipment.
    const ch = await add('equipment', code('WI'), 'Walk-in 25/60', { equipmentClass: 'laboratory', stabilityChamber: true });
    expect(ch).toBeTruthy();
    expect((await editor.call('POST', '/api/items', { kind: 'equipment', code: code('WX'), name: 'x', fields: { stabilityChamber: true }, reason: 'r' })).statusCode).toBe(400);
    expect((await editor.call('POST', '/api/items', { kind: 'equipment', code: code('WY'), name: 'x', fields: { equipmentClass: 'process', stabilityChamber: true }, reason: 'r' })).statusCode).toBe(400);
    expect((await editor.call('POST', '/api/items', { kind: 'instrument', code: code('WZ'), name: 'x', fields: { stabilityChamber: true }, reason: 'r' })).statusCode).toBe(400);
    expect((await hello`select code, stability_chamber from report.equipment_v1 where code in (${code('WI')}, ${code('LO')}, ${code('FP')}) order by code`))
      .toEqual([{ code: code('FP'), stability_chamber: false }, { code: code('LO'), stability_chamber: false }, { code: code('WI'), stability_chamber: true }]);
    await su`select platform.set_link('hello_app', array['equipment_v1', 'instrument_v1', 'room_v1'], false, 'CC-MD4', 'cleanup')`;
    await hello.end();
    await su.end();
  });
});

describe('D-178 other products round 2: master data lists and messages', () => {
  it('CO-5 a duplicate code names the code that clashes', async () => {
    await add('material', code('RM699'), 'Lactose', { category: 'starting', unit: 'kg' });
    const r = await editor.call('POST', '/api/items', { kind: 'material', code: code('RM699'), name: 'Lactose again', fields: { category: 'starting', unit: 'kg' }, reason: 'r' });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe(`Code ${code('RM699')} is already used.`);
  });

  it('CO-1 a material category must be chosen (the screen starts on "Choose a category…")', async () => {
    const r = await editor.call('POST', '/api/items', { kind: 'material', code: code('NOCAT'), name: 'x', fields: { unit: 'kg' }, reason: 'r' });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('Choose a category.');
  });

  it('CO-4 a room\'s area and an equipment item\'s type are picked from master-data lists; views keep their shape', async () => {
    const area = `Area ${run}`;
    await add('area', code('AREA'), area);
    const dup = await editor.call('POST', '/api/items', { kind: 'area', code: code('AREA2'), name: area, reason: 'r' });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toBe(`${area} is already on the list (code ${code('AREA')}).`);
    // Not on the list: refused with words; on it: kept, and room_v1 reads it as before.
    const typed = await editor.call('POST', '/api/items', { kind: 'room', code: code('RA1'), name: 'x', fields: { area: 'Somewhere typed' }, reason: 'r' });
    expect(typed.statusCode).toBe(400);
    expect(typed.json().error).toContain('Area "Somewhere typed" is not on the list');
    const room = await add('room', code('RA2'), 'Picked room', { area });
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    expect((await su`select area from report.room_v1 where code = ${code('RA2')}`)[0]!.area).toBe(area);
    const typeOk = await editor.call('POST', '/api/items', { kind: 'equipment', code: code('EQT'), name: 'Mixer', fields: { type: 'Not a listed type' }, reason: 'r' });
    expect(typeOk.json().error).toContain('Equipment type "Not a listed type" is not on the list');
    const eq = await add('equipment', code('EQT2'), 'Filling tank', { type: 'Tank' });
    expect((await su`select type from report.equipment_v1 where id = ${eq}`)[0]!.type).toBe('Tank');
    // An area taken off the list stays on the rooms that have it: they can still be edited without choosing again.
    const [a] = await su<{ id: string }[]>`select id from item where kind = 'area' and code = ${code('AREA')}`;
    expect((await editor.call('PATCH', `/api/items/${a!.id}`, { active: false, reason: 'area closed' })).statusCode).toBe(200);
    expect((await editor.call('PATCH', `/api/items/${room}`, { fields: { area, grade: 'D' }, reason: 'graded' })).statusCode).toBe(200);
    expect((await editor.call('POST', '/api/items', { kind: 'room', code: code('RA3'), name: 'x', fields: { area }, reason: 'r' })).statusCode).toBe(400);
    // Published views: the same columns as before (PL-08).
    const cols = async (view: string) => (await su<{ column_name: string }[]>`select column_name from information_schema.columns
      where table_schema = 'report' and table_name = ${view} order by ordinal_position`).map((c) => c.column_name);
    expect((await cols('room_v1')).slice(0, 6)).toEqual(['id', 'code', 'name', 'version', 'active', 'area']);
    expect((await cols('equipment_v1')).slice(0, 6)).toEqual(['id', 'code', 'name', 'version', 'active', 'type']);
    await su.end();
  });

  it('CO-4 migration 0010 starts the lists from the areas and types already typed, codes made from the names', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync('db/master_data/0010_area_equipment_type.sql', 'utf8');
    const su = postgres({ database: 'master_data', onnotice: () => {}, max: 1 });
    // Run the seeding part again in a transaction that is rolled back, on rooms and equipment with typed values.
    await su.begin(async (tx) => {
      await tx`set local role master_data_owner`;
      const mk = async (kind: string, c: string, fields: object) => {
        const [i] = await tx<{ id: string }[]>`insert into item (kind, code) values (${kind}, ${c}) returning id`;
        await tx`insert into item_version (item_id, version, name, fields, active, changed_by, changed_by_name, reason)
          values (${i!.id}, 1, 'x', ${tx.json(fields as never)}, true, '00000000-0000-0000-0000-000000000000', 'test', 'test')`;
      };
      await mk('room', code('MR1'), { area: `Sterile filling ${run}` });
      await mk('room', code('MR2'), { area: `Sterile filling ${run}` });
      await mk('equipment', code('ME1'), { type: `Vial washer/${run}` });
      const seedPart = text.slice(text.indexOf('create temporary table seed_list'));
      await tx.unsafe(seedPart.replace(/insert into item \(kind, code\) select kind, code from seed_list;/,
        'insert into item (kind, code) select kind, code from seed_list where not exists (select from item i where i.kind = seed_list.kind and i.code = seed_list.code);')
        .replace('join item i on i.kind = s.kind and i.code = s.code;', 'join item i on i.kind = s.kind and i.code = s.code where not exists (select from item_version v where v.item_id = i.id);'));
      const got = await tx<{ kind: string; code: string; name: string }[]>`select kind, code, name from item_current
        where kind in ('area', 'equipment_type') and name in (${`Sterile filling ${run}`}, ${`Vial washer/${run}`}) order by kind`;
      expect(got).toEqual([
        { kind: 'area', code: `STERILE-FILLING-${run}`.toUpperCase(), name: `Sterile filling ${run}` },
        { kind: 'equipment_type', code: `VIAL-WASHER-${run}`.toUpperCase(), name: `Vial washer/${run}` },
      ]);
      throw new Error('rollback');
    }).catch((e: Error) => { if (e.message !== 'rollback') throw e; });
    await su.end();
  });
});
