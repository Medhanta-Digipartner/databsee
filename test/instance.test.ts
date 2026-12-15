// A second install on one server ("instance") and the moved clock of a demo plant ("simulation_clock").
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { caddyfile, composeDotEnv, composeFileList, dbPortEnv, externalPort, instanceCompose, prepareClock, SECURITY_HEADERS } from '../deploy/apply.js';
import { allProducts, checkConfig, instanceEnvProblems, instancePaths, ROOT } from '../deploy/config.js';

const base = {
  customer: 'demo', version: '1.28.33', domain: 'demo.example', offline: true, security_contact: 'security@demo.example',
  backup: { path: 'medhanta-backups/demo' }, change_ref: 'CC-I1', reason: 'instance test', proxy: 'external', db_port: 5440,
  licences: ['truebatch', 'truebatch_injectables', 'truebatch_injectables_packing'],
};
const plantRaw = { ...base, customer: 'plant', instance: 'plant', domain: 'plant.1-2-3-4.sslip.io', db_port: 5441, simulation_clock: true };
const main = checkConfig(base).config;
const plant = checkConfig(plantRaw).config;
const plantEnv = { COMPOSE_PROJECT_NAME: 'medhanta-plant', MEDHANTA_STATE: '/var/lib/medhanta-plant/state',
  MEDHANTA_ARCHIVE: '/var/lib/medhanta-plant/archive', MEDHANTA_HOME: '/opt/medhanta-plant' };
const composeServices = (file: string) =>
  YAML.parse(readFileSync(path.join(ROOT, 'deploy', file), 'utf8'), { merge: true }).services as Record<string, { environment?: Record<string, string>; volumes?: string[] }>;

describe('PL-10 a second install on the same server (config "instance")', () => {
  it('PL-10 without "instance" the install is the main one, exactly as before: project medhanta, /var/lib/medhanta, /opt/medhanta, its ports', () => {
    expect(main.instance).toBeUndefined();
    expect(main.simulation_clock).toBe(false);
    expect(instancePaths(main)).toEqual({ project: 'medhanta', state: '/var/lib/medhanta/state', archive: '/var/lib/medhanta/archive',
      clock: '/var/lib/medhanta/clock', home: '/opt/medhanta', portOffset: 0, snippet: 'security_headers' });
    expect(composeDotEnv(main)).toBe(dbPortEnv(main));
    expect(composeFileList(main).map((f) => path.relative(ROOT, f))).toEqual(['deploy/compose.yml', 'deploy/compose.external.yml']);
    const text = caddyfile(main);
    expect(text.startsWith(SECURITY_HEADERS.replaceAll('<domain>', main.domain))).toBe(true);
    expect(text).toContain('demo.example {\n  import security_headers\n  reverse_proxy 127.0.0.1:8100\n}');
    expect(text).toContain('truebatch-injectables.demo.example {\n  import security_headers\n  reverse_proxy 127.0.0.1:8113\n}');
    expect(text).not.toContain('Set-Cookie');
    // compose.yml: the archive folder is a setting whose default is the main install's.
    expect(readFileSync(path.join(ROOT, 'deploy/compose.yml'), 'utf8')).toContain('- ${MEDHANTA_ARCHIVE:-/var/lib/medhanta/archive}:/archive');
  });

  it('PL-10 an instance has its own project, folders, snippet and host ports (+100), the injectables products too; it needs the host proxy', () => {
    expect(instancePaths(plant)).toEqual({ project: 'medhanta-plant', state: '/var/lib/medhanta-plant/state', archive: '/var/lib/medhanta-plant/archive',
      clock: '/var/lib/medhanta-plant/clock', home: '/opt/medhanta-plant', portOffset: 100, snippet: 'security_headers_plant' });
    const text = caddyfile(plant);
    expect(text).toContain('(security_headers_plant) {');
    expect(text).not.toMatch(/import security_headers\n/);
    expect(text).toContain('plant.1-2-3-4.sslip.io {\n  import security_headers_plant\n  reverse_proxy 127.0.0.1:8200\n}');
    expect(text).toContain('truebatch-injectables.plant.1-2-3-4.sslip.io {\n  import security_headers_plant\n  reverse_proxy 127.0.0.1:8213\n}');
    expect(text).toContain('truebatch-injectables-packing.plant.1-2-3-4.sslip.io {\n  import security_headers_plant\n  reverse_proxy 127.0.0.1:8214\n}');
    // Every service of compose.external.yml gets its port + 100, replacing (not adding to) the main install's.
    const ports = [...instanceCompose(plant).matchAll(/^  ([a-z_]+): \{ ports: !override \[/gm)].map((m) => m[1]);
    const external = Object.keys(composeServices('compose.external.yml'));
    expect(ports).toEqual(external);
    for (const s of ['core', ...allProducts()]) expect(instanceCompose(plant)).toContain(`  ${s}: { ports: !override ["127.0.0.1:${externalPort(s) + 100}:3000"] }`);
    const mainPorts = new Set(['core', ...allProducts()].map(externalPort));
    for (const s of ['core', ...allProducts()]) expect(mainPorts.has(externalPort(s) + 100)).toBe(false);
    expect(() => checkConfig({ ...plantRaw, proxy: 'caddy' })).toThrow(/instance needs "proxy: external"/);
    expect(() => checkConfig({ ...plantRaw, instance: 'Plant-2' })).toThrow();
  });

  it('PL-10 an instance\'s deploy/.env names its project, folders and compose files, so manual compose commands reach the instance', () => {
    const env = composeDotEnv(plant);
    expect(env.startsWith('MEDHANTA_PG_PORT=5441\n')).toBe(true);
    for (const line of ['COMPOSE_PROJECT_NAME=medhanta-plant', 'MEDHANTA_STATE=/var/lib/medhanta-plant/state', 'MEDHANTA_ARCHIVE=/var/lib/medhanta-plant/archive',
      'MEDHANTA_CLOCK=/var/lib/medhanta-plant/clock', 'VERSION=1.28.33']) expect(env).toContain(`${line}\n`);
    expect(composeFileList(plant).map((f) => path.relative(ROOT, f)))
      .toEqual(['deploy/compose.yml', 'deploy/compose.external.yml', 'deploy/compose.instance.yml', 'deploy/compose.simulation.yml']);
    expect(env).toContain(`COMPOSE_FILE=${composeFileList(plant).join(':')}\n`);
    expect(readFileSync(path.join(ROOT, '.gitignore'), 'utf8')).toContain('deploy/compose.instance.yml');
  });

  it('PL-10 apply refuses a config whose install does not match the shell settings (an instance can never recreate the main install)', () => {
    // The main install: as today (apply.sh sets the state folder and home), or a development state folder.
    expect(instanceEnvProblems(main, {})).toEqual([]);
    expect(instanceEnvProblems(main, { MEDHANTA_STATE: '/var/lib/medhanta/state', MEDHANTA_HOME: '/opt/medhanta' })).toEqual([]);
    expect(instanceEnvProblems(main, { MEDHANTA_STATE: '/tmp/dev-state', COMPOSE_PROJECT_NAME: 'medhanta' })).toEqual([]);
    // ... never with an instance's settings.
    expect(instanceEnvProblems(main, plantEnv)).toHaveLength(4);
    expect(instanceEnvProblems(main, { MEDHANTA_STATE: '/var/lib/medhanta-plant/state' })).toHaveLength(1);
    expect(instanceEnvProblems(main, { COMPOSE_PROJECT_NAME: 'medhanta-plant' })).toHaveLength(1);
    // An instance: all four exactly its own (deploy/instance.sh).
    expect(instanceEnvProblems(plant, plantEnv)).toEqual([]);
    expect(instanceEnvProblems(plant, {})).toHaveLength(4);
    expect(instanceEnvProblems(plant, { ...plantEnv, COMPOSE_PROJECT_NAME: 'medhanta' })).toEqual(
      ['COMPOSE_PROJECT_NAME is "medhanta"; this config\'s install needs "medhanta-plant"']);
    expect(instanceEnvProblems(plant, { ...plantEnv, MEDHANTA_STATE: '/var/lib/medhanta/state' })).toHaveLength(1);
    const apply = readFileSync(path.join(ROOT, 'deploy/apply.ts'), 'utf8');
    expect(apply).toContain('const wrongInstall = instanceEnvProblems(config, process.env);');
    // deploy/instance.sh sets exactly what the guard wants.
    const sh = readFileSync(path.join(ROOT, 'deploy/instance.sh'), 'utf8');
    for (const [k, v] of Object.entries(plantEnv)) expect(sh).toContain(`${k}=${v.replace('plant', '$name')}`);
  });
});

describe('PL-10 the moved clock of a demo plant (config "simulation_clock")', () => {
  it('PL-10 simulation_clock is accepted only for a demo: customer demo* or plant* on a .sslip.io domain', () => {
    expect(plant.simulation_clock).toBe(true);
    expect(checkConfig({ ...base, simulation_clock: true, domain: 'demo.1-2-3-4.sslip.io' }).config.simulation_clock).toBe(true);
    expect(() => checkConfig({ ...plantRaw, customer: 'acme' })).toThrow(/simulation_clock is only for a demo/);
    expect(() => checkConfig({ ...plantRaw, domain: 'plant.acme.com' })).toThrow(/simulation_clock is only for a demo/);
    expect(() => checkConfig({ ...plantRaw, domain: 'sslip.io.acme.com' })).toThrow(/simulation_clock is only for a demo/);
    expect(() => checkConfig({ ...plantRaw, simulation_clock: 'yes' })).toThrow();
  });

  it('PL-10 compose.simulation.yml covers every service but caddy: libfaketime for the database and Debian workers, the Date shim for Node, MEDHANTA_SIMULATED=1 for all', () => {
    const all = Object.keys(composeServices('compose.yml')).filter((s) => s !== 'caddy');
    const sim = composeServices('compose.simulation.yml');
    expect(Object.keys(sim).sort()).toEqual(all.sort());
    const faked = ['db', 'ops-ml', 'historian-ml', 'historian-edge', 'logbook-ml', 'logbook-edge'];
    for (const [s, def] of Object.entries(sim)) {
      expect(def.environment?.MEDHANTA_SIMULATED, s).toBe('1');
      expect(def.volumes, s).toEqual(['${MEDHANTA_CLOCK:?MEDHANTA_CLOCK is not set}:/sim-clock:ro']);
      if (faked.includes(s)) expect(def.environment, s).toMatchObject({ LD_PRELOAD: '/sim-clock/libfaketime.so.1', FAKETIME_TIMESTAMP_FILE: '/sim-clock/offset',
        FAKETIME_NO_CACHE: '1', FAKETIME_DONT_FAKE_MONOTONIC: '1', FAKETIME_DISABLE_SHM: '1' });
      else expect(def.environment, s).toEqual({ MEDHANTA_SIMULATED: '1', NODE_OPTIONS: '--require=/sim-clock/sim-clock.cjs' });
    }
    // P-11: fail closed. The database checks the clock in its entrypoint (only with MEDHANTA_SIMULATED=1) and health check;
    // the workers start through the guard and use it as their health check.
    const full = YAML.parse(readFileSync(path.join(ROOT, 'deploy/compose.simulation.yml'), 'utf8'), { merge: true }).services;
    expect(full.db.healthcheck.test).toEqual(['CMD', 'sh', '/sim-clock/sim-clock-guard.sh', 'pg_isready', '-U', 'postgres']);
    expect(full.db.entrypoint).toBeUndefined();   // compose.yml's entrypoint stays
    expect(YAML.parse(readFileSync(path.join(ROOT, 'deploy/compose.yml'), 'utf8'), { merge: true }).services.db.entrypoint[2])
      .toMatch(/^\{ \[ "\$\$\{MEDHANTA_SIMULATED:-\}" != 1 \] \|\| sh \/sim-clock\/sim-clock-guard\.sh true; \} && /);
    for (const w of ['ops-ml', 'historian-ml', 'historian-edge', 'logbook-ml', 'logbook-edge']) {
      expect(full[w].entrypoint, w).toEqual(['sh', '/sim-clock/sim-clock-guard.sh']);
      expect(full[w].command?.length, w).toBeGreaterThan(0);
      expect(full[w].healthcheck.test, w).toEqual(['CMD', 'sh', '/sim-clock/sim-clock-guard.sh', 'true']);
    }
    expect(composeFileList({ ...main, simulation_clock: false })).not.toContain(path.join(ROOT, 'deploy/compose.simulation.yml'));
    // The proxy strips the absolute expires= of cookies (dated in the simulated past), on a simulated install only.
    expect(caddyfile(plant)).toContain('\theader >Set-Cookie "(?i);\\s*expires=[^;]*" ""\n}');
    expect(caddyfile({ ...plant, simulation_clock: false })).not.toContain('Set-Cookie');
  });

  it('PL-10 the Date shim moves only Date, follows the offset file at once and refuses to run outside a simulated install', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sim-clock-'));
    try {
      const file = path.join(dir, 'offset');
      const node = (code: string, env: Record<string, string> = { MEDHANTA_SIMULATED: '1' }) => spawnSync(process.execPath, ['-e', code], {
        encoding: 'utf8', env: { PATH: process.env.PATH ?? '', MEDHANTA_CLOCK_FILE: file, NODE_OPTIONS: `--require=${path.join(ROOT, 'deploy/sim-clock.cjs')}`, ...env } });
      writeFileSync(file, '-100000000\n');
      const r = node(`const t0 = Date.now(); const d = new Date();
        const out = { year: d.getFullYear(), now: Date.now(), str: typeof Date(), inst: d instanceof Date && structuredClone(d) instanceof Date,
          fixed: new Date(0).toISOString(), utc: Date.UTC(2020, 0, 1), name: Date.name, length: Date.length };
        require('fs').writeFileSync(process.env.MEDHANTA_CLOCK_FILE + '.new', '+0'); require('fs').renameSync(process.env.MEDHANTA_CLOCK_FILE + '.new', process.env.MEDHANTA_CLOCK_FILE);
        out.after = Date.now() - t0; console.log(JSON.stringify(out));`);
      expect(r.status, r.stderr).toBe(0);
      const out = JSON.parse(r.stdout);
      expect(Math.abs(out.now - (Date.now() - 100_000_000_000))).toBeLessThan(10_000);
      expect(out).toMatchObject({ str: 'string', inst: true, fixed: '1970-01-01T00:00:00.000Z', utc: 1577836800000, name: 'Date', length: 7 });
      expect(out.after).toBeGreaterThan(99_000_000_000);   // a jump applies at the next call
      // Refused: no MEDHANTA_SIMULATED, or no offset file / a wrong one (never quietly on the real clock).
      expect(node('console.log(1)', {}).status).toBe(78);
      writeFileSync(file, '2023-07-01');
      expect(node('console.log(1)').status).not.toBe(0);
      rmSync(file);
      const gone = node('console.log(1)');
      expect(gone.status).toBe(78);
      expect(gone.stderr).toMatch(/sim-clock: refused to start: cannot use .*must never fall back to the real time/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('P-11 the clock guard of the database and the workers fails closed: no readable, well-formed offset (or no clock library) -> refused with the reason', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sim-clock-'));
    try {
      const file = path.join(dir, 'offset'), lib = path.join(dir, 'libfaketime.so.1');
      const env = { PATH: process.env.PATH ?? '', SIM_CLOCK_DIR: dir, MEDHANTA_SIMULATED: '1' };
      const guard = (e: Record<string, string> = env, ...cmd: string[]) => spawnSync('sh', [path.join(ROOT, 'deploy/sim-clock-guard.sh'), ...cmd], { encoding: 'utf8', env: e });
      const refused = (r: ReturnType<typeof guard>, why: RegExp) => {
        expect(r.status, r.stderr).toBe(1);
        expect(r.stderr).toMatch(why);
        expect(r.stderr).toContain('must never fall back to the real time');
        expect(r.stdout).toBe('');   // the command never ran
      };
      refused(guard(env, 'echo', 'started'), /no offset file/);
      writeFileSync(file, '2023-07-01\n');
      refused(guard(env, 'echo', 'started'), /not <sign><seconds>/);
      writeFileSync(file, '');
      refused(guard(env, 'echo', 'started'), /is empty/);
      writeFileSync(file, '-108000000\n');
      refused(guard({ ...env, MEDHANTA_SIMULATED: '' }, 'echo', 'started'), /MEDHANTA_SIMULATED=1 is not set/);
      // libfaketime preloaded: the library must be readable and read this very offset file.
      const faked = { ...env, LD_PRELOAD: lib, FAKETIME_TIMESTAMP_FILE: file };
      refused(guard(faked, 'echo', 'started'), /cannot read .*libfaketime/);
      writeFileSync(lib, 'stand-in');
      refused(guard({ ...faked, LD_PRELOAD: lib, FAKETIME_TIMESTAMP_FILE: '/elsewhere' }, 'echo', 'started'), /FAKETIME_TIMESTAMP_FILE is not/);
      // A readable, well-formed offset: the command runs (entrypoint); "true" alone is the health check.
      expect(guard({ PATH: env.PATH, SIM_CLOCK_DIR: dir, MEDHANTA_SIMULATED: '1' }, 'echo', 'started').stdout).toBe('started\n');
      writeFileSync(file, '+0\r\n');
      expect(guard(env, 'true').status).toBe(0);
      expect(guard(env).status).toBe(0);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('PL-10 the clock tool sets and advances the offset with a rename, only forward; apply refuses a clock folder without offset or libfaketime', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sim-clock-'));
    try {
      const clock = (...args: string[]) => execFileSync(path.join(ROOT, 'deploy/sim-clock.sh'), args,
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MEDHANTA_CLOCK: dir } });
      const offset = () => Number(readFileSync(path.join(dir, 'offset'), 'utf8'));
      expect(clock('set', '2023-06-30 09:00 +05:30')).toContain('2023-06-30 09:00:0');
      expect(readFileSync(path.join(dir, 'offset'), 'utf8')).toMatch(/^-\d+\n$/);
      const sim = () => Math.round(Date.now() / 1000) + offset();
      expect(Math.abs(sim() - Date.parse('2023-06-30T03:30:00Z') / 1000)).toBeLessThan(5);
      const before = offset();
      clock('advance', '2d');
      expect(offset() - before).toBe(2 * 86400);
      expect(() => clock('set', '2023-06-01 09:00 +05:30')).toThrow(/only moves forward/);
      clock('set', '2023-06-01 09:00 +05:30', '--back');
      expect(Math.abs(sim() - Date.parse('2023-06-01T03:30:00Z') / 1000)).toBeLessThan(5);
      expect(() => clock('advance', '-5h')).toThrow();
      // P-11: the offset is 0644 whatever the caller's umask (a 0600 offset made libfaketime use the real clock).
      execFileSync('sh', ['-c', `umask 077 && exec "$0" advance 1s`, path.join(ROOT, 'deploy/sim-clock.sh')], { stdio: 'ignore', env: { ...process.env, MEDHANTA_CLOCK: dir } });
      expect(statSync(path.join(dir, 'offset')).mode & 0o777).toBe(0o644);
      // apply: no libfaketime yet -> refused; with it, the shim is copied in from the release.
      expect(() => prepareClock(dir)).toThrow(/libfaketime.so.1/);
      writeFileSync(path.join(dir, 'libfaketime.so.1'), 'stand-in');
      chmodSync(path.join(dir, 'libfaketime.so.1'), 0o644);
      // P-11: an offset or folder the services' users cannot read is refused (they would run on the real clock).
      chmodSync(dir, 0o755);
      chmodSync(path.join(dir, 'offset'), 0o600);
      expect(() => prepareClock(dir)).toThrow(/offset must be readable by all \(644\): the services would run on the real clock/);
      chmodSync(path.join(dir, 'offset'), 0o644);
      chmodSync(dir, 0o700);
      expect(() => prepareClock(dir)).toThrow(/must be readable and searchable by all/);
      chmodSync(dir, 0o755);
      prepareClock(dir);
      expect(readFileSync(path.join(dir, 'sim-clock.cjs'), 'utf8')).toBe(readFileSync(path.join(ROOT, 'deploy/sim-clock.cjs'), 'utf8'));
      expect(readFileSync(path.join(dir, 'sim-clock-guard.sh'), 'utf8')).toBe(readFileSync(path.join(ROOT, 'deploy/sim-clock-guard.sh'), 'utf8'));
      expect(statSync(path.join(dir, 'sim-clock-guard.sh')).mode & 0o777).toBe(0o755);
      expect(process.env.MEDHANTA_CLOCK).toBe(dir);
      writeFileSync(path.join(dir, 'offset'), 'soon');
      expect(() => prepareClock(dir)).toThrow(/missing or not/);
      rmSync(path.join(dir, 'offset'));
      expect(() => prepareClock(dir)).toThrow(/missing or not/);
      expect(existsSync(path.join(dir, 'offset'))).toBe(false);
    } finally { delete process.env.MEDHANTA_CLOCK; rmSync(dir, { recursive: true, force: true }); }
  });
});
