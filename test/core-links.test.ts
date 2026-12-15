// D-75 to D-79: core reads Recruitment (hires, training) through its own link, the Links screen, plant time, logos.
// A stand-in provider: report.hire_v1 and report.training_v1 in the hello database, read by core_app through a link.
import { readdirSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import postgres from 'postgres';
import { buildApp } from '../apps/core/server/app.js';
import { PRODUCTS } from '../apps/core/products.js';
import { plantDate, plantTime } from '../apps/core/time.js';
import { admin } from './db.js';
import { coreApp, makeEmployee, run, signIn, superuser } from './core.js';

let t: Awaited<ReturnType<typeof coreApp>>;
let hello: pg.Client;
let rec: postgres.Sql;
let app: ReturnType<typeof buildApp>;
const ref = `CAND-${run}`;

beforeAll(async () => {
  t = await coreApp();
  hello = admin('hello');
  await hello.connect();
  await hello.query(`
    set role hello_owner;
    create table if not exists hire_probe (candidate_ref text primary key, full_name text, job_title text, department text, joining_date date, hired_at timestamptz);
    alter table hire_probe add column if not exists email text;
    drop view if exists report.hire_v1; -- a re-run starts from the hire_v1 without an email column (D-82 test adds it)
    create table if not exists training_probe (person_id uuid, person_login text, person_name text, skill_code text, skill_title text,
      trained_on date, valid_until date, qualified boolean, approved_at timestamptz);
    create view report.hire_v1 with (security_barrier) as select candidate_ref, full_name, job_title, department, joining_date, hired_at,
      now() as data_as_of from hire_probe;
    create or replace view report.training_v1 with (security_barrier) as select person_id, person_login, person_name, skill_code, skill_title,
      trained_on, valid_until, qualified, approved_at, now() as read_at, approved_at as data_as_of from training_probe;
    reset role;
    select platform.set_link('core_app', array['hire_v1', 'training_v1'], true, 'CC-CORE', 'core reads recruitment (test)');`);
  await hello.query(`insert into hire_probe values ($1, $2, 'QA Officer', 'Quality Assurance', '2026-12-01', now())`, [ref, `Asha Rao ${run}`]);
  rec = postgres({ database: 'hello', username: 'core_app', password: 'test-only', onnotice: () => {} });
  app = buildApp({ ...t.deps, links: { recruitment: rec } });
});

afterAll(async () => {
  // Other test files expect core_app not to reach the hello database.
  await hello.query(`select platform.set_link('core_app', array['hire_v1', 'training_v1'], false, 'CC-CORE', 'test cleanup')`);
  await hello.end();
  await rec.end();
  await app.close();
  await t.app.close(); await t.sql.end(); await t.md.end();
});

describe('D-75 add a person from a Recruitment hire', () => {
  it('PL-08 D-75 the hire list pre-fills a new person; once added, the hire is gone from the list and cannot be added twice', async () => {
    await makeEmployee(`hireadm${run}`, ['core.people.manage']);
    const a = await signIn(app, `hireadm${run}`);
    const list = (await a.call('GET', '/api/hires')).json();
    expect(list.state).toBe('on');
    expect(list.hires).toContainEqual(expect.objectContaining({ candidateRef: ref, fullName: `Asha Rao ${run}`, jobTitle: 'QA Officer', joiningDate: '2026-12-01' }));
    const body = { login: `asha${run}`, fullName: `Asha Rao ${run}`, identityVerifiedHow: 'ID card seen', reason: 'new joiner', hireRef: ref };
    expect((await a.call('POST', '/api/employees', body)).statusCode).toBe(200);
    const su = superuser();
    expect(await su`select hire_ref from employee where login = ${`asha${run}`}`).toEqual([{ hire_ref: ref }]);
    await su.end();
    expect((await a.call('GET', '/api/hires')).json().hires.map((h: { candidateRef: string }) => h.candidateRef)).not.toContain(ref);
    expect((await a.call('POST', '/api/employees', { ...body, login: `asha2${run}` })).statusCode).toBe(409);
    expect((await a.call('POST', '/api/employees', { ...body, login: `nobody${run}`, hireRef: 'NO-SUCH' })).json().error).toBe('No such hire in TIDE.');
  });

  it('PL-08 D-82 a hire who is already an active person (same name, or the login the name gives) is left out; the email is pulled', async () => {
    await makeEmployee(`hireadm3${run}`, ['core.people.manage']);
    const a = await signIn(app, `hireadm3${run}`);
    const [byName, byLogin, keep] = [`NAME-${run}`, `LOGIN-${run}`, `KEEP-${run}`];
    await hello.query(`insert into hire_probe (candidate_ref, full_name, job_title, department, hired_at, email) values
      ($1, $4, 'Operator', 'Production', now(), null), ($2, $5, 'Operator', 'Production', now(), null),
      ($3, $6, 'Chemist', 'QC', now(), 'nita@example.com')`,
      [byName, byLogin, keep, `RAVI   shah ${run}`, `Meera Iyer ${run}`, `Nita Desai ${run}`]);
    await a.call('POST', '/api/employees', { login: `rshah${run}`, fullName: `Ravi Shah ${run}`, identityVerifiedHow: 'ID', reason: 'typed by hand' });
    await a.call('POST', '/api/employees', { login: `meera.iyer.${run}`, fullName: 'M. Iyer', identityVerifiedHow: 'ID', reason: 'typed by hand' });
    let hires = (await a.call('GET', '/api/hires')).json().hires as { candidateRef: string; email: string | null }[];
    expect(hires.map((h) => h.candidateRef)).not.toContain(byName);
    expect(hires.map((h) => h.candidateRef)).not.toContain(byLogin);
    expect(hires.find((h) => h.candidateRef === keep)).toMatchObject({ email: null }); // hire_v1 has no email column yet
    await hello.query(`set role hello_owner;
      create or replace view report.hire_v1 with (security_barrier) as select candidate_ref, full_name, job_title, department, joining_date, hired_at,
        now() as data_as_of, email from hire_probe;
      reset role;`);
    hires = (await a.call('GET', '/api/hires')).json().hires;
    expect(hires.find((h) => h.candidateRef === keep)).toMatchObject({ email: 'nita@example.com' });
  });

  it('PL-08 D-75 without a link the list is off (hidden) and a person is typed by hand; a hire reference is refused', async () => {
    await makeEmployee(`nolink${run}`, ['core.people.manage']);
    const a = await signIn(t.app, `nolink${run}`);
    expect((await a.call('GET', '/api/hires')).json()).toEqual({ state: 'off', hires: [] });
    expect((await a.call('POST', '/api/employees', { login: `typed${run}`, fullName: 'Typed Person', identityVerifiedHow: 'ID', reason: 'new joiner' })).statusCode).toBe(200);
    const r = await a.call('POST', '/api/employees', { login: `typed2${run}`, fullName: 'X', identityVerifiedHow: 'ID', reason: 'r', hireRef: ref });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toMatch(/typed by hand/);
  });

  it('PL-08 D-75 a cut link reads as off, a missing database as down; neither is an error', async () => {
    await makeEmployee(`cut${run}`, ['core.people.manage']);
    await hello.query(`select platform.set_link('core_app', array['hire_v1'], false, 'CC-CUT', 'test cut')`);
    try {
      expect((await (await signIn(app, `cut${run}`)).call('GET', '/api/hires')).json()).toEqual({ state: 'off', hires: [] });
    } finally {
      await hello.query(`select platform.set_link('core_app', array['hire_v1'], true, 'CC-CUT', 'test back on')`);
    }
    const gone = postgres({ database: 'no_such_db', username: 'core_app', password: 'test-only', onnotice: () => {}, connect_timeout: 3 });
    const down = buildApp({ ...t.deps, links: { recruitment: gone } });
    expect((await (await signIn(down, `cut${run}`)).call('GET', '/api/hires')).json()).toEqual({ state: 'down', hires: [] });
    await down.close(); await gone.end();
  });
});

describe('D-76 training beside the permissions', () => {
  it('PL-08 D-76 the person\'s training from Recruitment is shown read only, with valid-until and qualified', async () => {
    await makeEmployee(`tradm${run}`, ['core.people.manage']);
    const person = await makeEmployee(`trainee${run}`);
    await hello.query(`insert into training_probe values ($1, 'x', 'x', 'SOP-QA-001', 'Line clearance', '2026-01-10', '2027-01-09', true, now()),
      ($1, 'x', 'x', 'SOP-QA-002', 'Gowning', '2025-01-10', '2025-12-31', false, now())`, [person]);
    const a = await signIn(app, `tradm${run}`);
    expect((await a.call('GET', `/api/employees/${person}/training`)).json()).toEqual({ state: 'on', training: [
      { skillCode: 'SOP-QA-001', skillTitle: 'Line clearance', trainedOn: '2026-01-10', validUntil: '2027-01-09', qualified: true },
      { skillCode: 'SOP-QA-002', skillTitle: 'Gowning', trainedOn: '2025-01-10', validUntil: '2025-12-31', qualified: false },
    ] });
    // Nothing blocks: a grant works with or without training.
    expect((await a.call('PUT', `/api/employees/${person}/permissions`, { product: 'core', codes: ['core.masterdata.view'], reason: 'test' })).statusCode).toBe(200);
    expect((await (await signIn(t.app, `tradm${run}`)).call('GET', `/api/employees/${person}/training`)).json()).toEqual({ state: 'off', training: [] });
  });
});

describe('D-79 the Links screen', () => {
  it('PL-12 D-79 every known link with on / off / down: core\'s own read checked for real, a missing reader login is down', async () => {
    await makeEmployee(`lnk${run}`, ['core.people.manage']);
    const su = superuser();
    await su`delete from link_state where consumer in ('core_app', ${`ext_gone${run}`})`;
    await su`insert into link_state (provider, consumer, view_name, switched_on_at, change_ref) values
      ('hello', 'core_app', 'hire_v1', now(), 'CC-CORE'), ('master_data', ${`ext_gone${run}`}, 'equipment_v1', now(), 'CC-X')`;
    await su.end();
    const r = (await (await signIn(app, `lnk${run}`)).call('GET', '/api/links')).json();
    const find = (reader: string, provider: string, view: string) => r.links.find((l: { reader: string; provider: string; view: string }) =>
      l.reader === reader && l.provider === provider && l.view === view);
    expect(find('core_app', 'hello', 'hire_v1')).toMatchObject({ state: 'down', readerName: 'Core (People)' }); // no core setting for "hello"
    expect(find(`ext_gone${run}`, 'master_data', 'equipment_v1')).toMatchObject({ state: 'down', providerName: 'Master data' });
    expect(find('core_app', 'recruitment', 'training_v1')).toBeUndefined();   // Recruitment not licensed here
    expect(typeof r.checkedAt).toBe('string');
    const withHello = buildApp({ ...t.deps, links: { hello: rec } });
    expect((await (await signIn(withHello, `lnk${run}`)).call('GET', '/api/links')).json().links
      .find((l: { reader: string; view: string }) => l.reader === 'core_app' && l.view === 'hire_v1')).toMatchObject({ state: 'on' });
    await withHello.close();
    const su2 = superuser();
    await su2`delete from link_state where consumer in ('core_app', ${`ext_gone${run}`})`;
    await su2.end();
    await makeEmployee(`nolnk${run}`, ['core.masterdata.view']);
    expect((await (await signIn(app, `nolnk${run}`)).call('GET', '/api/links')).statusCode).toBe(403);
  });
});

describe('D-77 D-78 logos and plant time', () => {
  it('D-77 a product is marked logo exactly when its logo file exists, so no logo is requested in vain', () => {
    const files = readdirSync('apps/core/web/public/products').filter((f) => f.endsWith('.svg')).map((f) => f.slice(0, -4)).sort();
    expect(Object.entries(PRODUCTS).filter(([, p]) => p.logo).map(([k]) => k).sort()).toEqual(files);
  });

  it('D-78 / display round 1201: dates and times read in plant time, 24-hour, always with the year: "17 Nov 2026, 22:57 IST"', () => {
    const now = new Date('2026-11-20T12:00:00Z');
    expect(plantTime('2026-11-17T17:27:23Z', false, now)).toBe('17 Nov 2026, 22:57 IST');
    expect(plantTime('2026-11-17T17:27:23Z', true, now)).toBe('17 Nov 2026, 22:57 IST');
    expect(plantTime('2026-11-17T18:45:00Z')).toBe('18 Nov 2026, 00:15 IST');      // UTC 18:30+ rolls to the next IST day
    expect(plantTime('2026-11-29T19:09:00Z')).toBe('30 Nov 2026, 00:39 IST');      // midnight hour is 00, never 12 am
    expect(plantTime('2025-09-01T06:30:00Z')).toBe('1 Sep 2025, 12:00 IST');       // Sep, never Sept; day without a leading zero
    expect(plantTime('2026-12-31T19:00:00Z')).toBe('1 Jan 2027, 00:30 IST');
    expect(plantTime(new Date('2026-03-05T03:35:00Z'))).toBe('5 Mar 2026, 09:05 IST');
    expect(plantTime(null)).toBe('');
    expect(plantTime('')).toBe('');
    expect(plantDate('2026-12-01')).toBe('1 Dec 2026');                           // a calendar date: no zone shift
    expect(plantDate('2026-09-09')).toBe('9 Sep 2026');
    expect(plantDate('2026-11-30T19:00:00Z')).toBe('1 Dec 2026');                  // a moment: its IST day
    expect(plantDate(null)).toBe('');
  });
});

describe('D-231 Pick from the ERP on a master-data item', () => {
  it('PL-08 core lists the plant ERP\'s records of the item\'s kind through its link (not the SAP sandbox rows); with no link it says so', async () => {
    await hello.query(`
      set role hello_owner;
      create table if not exists erp_probe (system text, kind text, code text, name text, mtype text, unit text, blocked boolean, simulated boolean);
      delete from erp_probe;
      insert into erp_probe values ('erp', 'material', '11000001', 'Paracetamol', 'ROH', 'KG', false, true), ('erp', 'material', '31000001', 'Paracetamol 500 mg, blister', 'FERT', 'EA', false, true),
        ('sandbox', 'material', 'TG11', 'Trading good', 'HAWA', 'PC', false, false), ('erp', 'supplier', '100017', 'Old vendor', null, null, true, true), ('erp', 'equipment', '10000104', 'Fluid bed dryer', 'M', null, false, true);
      create or replace view report.erp_material_v1 with (security_barrier) as select system, simulated, code as material_code, name, unit as base_unit, mtype as material_type, false as deleted from erp_probe where kind = 'material';
      create or replace view report.erp_supplier_v1 with (security_barrier) as select system, simulated, code as supplier_code, name, false as posting_blocked, blocked as purchasing_blocked, false as deleted from erp_probe where kind = 'supplier';
      create or replace view report.erp_equipment_v1 with (security_barrier) as select system, simulated, code as equipment_number, name, mtype as equipment_type, null::text as functional_location from erp_probe where kind = 'equipment';
      reset role;
      select platform.set_link('core_app', array['erp_material_v1', 'erp_supplier_v1', 'erp_equipment_v1'], true, 'CC-CORE', 'core picks ERP codes (test)');`);
    const erp = postgres({ database: 'hello', username: 'core_app', password: 'test-only', onnotice: () => {} });
    const withErp = buildApp({ ...t.deps, links: { erp } });
    try {
      await makeEmployee(`mdview${run}`, ['core.masterdata.view']);
      const a = await signIn(withErp, `mdview${run}`);
      const m = (await a.call('GET', '/api/erp-pick?kind=material')).json();
      expect(m).toEqual({ state: 'on', simulated: true, rows: [{ code: '11000001', name: 'Paracetamol', note: 'ROH, KG' }, { code: '31000001', name: 'Paracetamol 500 mg, blister', note: 'FERT, EA' }] });
      expect((await a.call('GET', '/api/erp-pick?kind=product')).json().rows.map((r: { code: string }) => r.code)).toEqual(['31000001']);
      expect((await a.call('GET', '/api/erp-pick?kind=supplier')).json().rows).toEqual([{ code: '100017', name: 'Old vendor', note: 'purchasing blocked' }]);
      expect((await a.call('GET', '/api/erp-pick?kind=equipment')).json().rows).toEqual([{ code: '10000104', name: 'Fluid bed dryer', note: 'M' }]);
      expect((await a.call('GET', '/api/erp-pick?kind=room')).statusCode).toBe(400);
      const b = await signIn(app, `mdview${run}`);   // core without the erp link
      expect((await b.call('GET', '/api/erp-pick?kind=material')).json()).toEqual({ state: 'off', simulated: false, rows: [] });
    } finally {
      await hello.query(`select platform.set_link('core_app', array['erp_material_v1', 'erp_supplier_v1', 'erp_equipment_v1'], false, 'CC-CORE', 'test cleanup')`);
      await erp.end(); await withErp.close();
    }
  });
});
