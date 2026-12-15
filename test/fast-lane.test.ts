// D-223 fast lane: one product's release ships and switches only that product (PL-10), with a restore point (PL-11).
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { applyLane, externalPort, laneProblems, STANDBY_PORT, stateFiles, switchUpstream, type Runtime } from '../deploy/apply.js';
import { allProducts, checkConfig, manifest } from '../deploy/config.js';
import { laneShell, planLane, readLane, type Lane } from '../deploy/lane.js';

const PW = 'test-only-lane-password';
const secretsRaw = {
  logins: { postgres: PW, core_app: PW, hello_app: PW, logbook_app: PW },
  oidc: { jwks: { keys: [{ kty: 'test' }] }, cookie_keys: ['test-only-cookie-key-1'], clients: { hello: 'test-only-client-secret-1', logbook: 'test-only-client-secret-2' } },
  backup: { type: 'drive', scope: 'drive.file', token: '{"access_token":"test-only"}' },
};
const raw = {
  customer: 'ci', version: '1.0.0', domain: 'ci.example', offline: true, security_contact: 'security@ci.example',
  backup: { path: 'medhanta-backups/ci' }, change_ref: 'CC-1', reason: 'r1', proxy: 'external', licences: ['hello', 'logbook'], links: {},
};
const LB = manifest('logbook').source!.commit;
const OLD = 'a'.repeat(40);

/** A stand-in for git: versions 1.0.0 and 1.0.1 of the repo, as files and manifests. */
const git = (diff: string[], manifests: Record<string, object>) => (args: string[]) => {
  if (args[0] === 'diff') return diff.join('\n') + '\n';
  const m = manifests[args[1]!];
  if (!m) throw new Error(`no ${args[1]}`);
  return JSON.stringify(m);
};
const lbManifest = (commit: string, extra: object = {}) => ({ product: 'logbook', source: { repo: 'https://example/logbook', commit }, ...extra });
const y = (o: object) => YAML.stringify(o);
const next = { ...raw, version: '1.0.1', reason: 'r2', change_ref: 'CC-2' };

describe('PL-10 D-223 the fast lane is taken only when one product pin changed', () => {
  const manifests = { 'v1.0.0:apps/logbook/manifest.json': lbManifest(OLD), 'v1.0.1:apps/logbook/manifest.json': lbManifest(LB) };

  it('PL-10 one product pin (and decision rows) changed: lane "app" for that product only', () => {
    const plan = planLane(y(raw), y(next), git(['apps/logbook/manifest.json', 'docs/decisions.md', 'customers/demo.yaml'], manifests));
    expect(plan).toEqual({ kind: 'app', product: 'logbook', base_version: '1.0.0', base_commit: OLD, commit: LB });
  });

  it('PL-10 anything more is a full release', () => {
    const full = (prev: string | undefined, now: string, diff: string[], m: Record<string, object> = manifests) => planLane(prev, now, git(diff, m)).kind;
    expect(full(undefined, y(next), ['apps/logbook/manifest.json'])).toBe('full');                                     // manual run
    expect(full(y(raw), y({ ...next, version: '1.0.0' }), [])).toBe('full');                                          // config only
    expect(full(y(raw), y({ ...next, links: { logbook: { hello: ['note_v1'] } } }), ['apps/logbook/manifest.json'])).toBe('full');
    expect(full(y(raw), y(next), ['apps/logbook/manifest.json', 'apps/hello/manifest.json'])).toBe('full');           // two pins
    expect(full(y(raw), y(next), ['apps/logbook/manifest.json', 'deploy/apply.ts'])).toBe('full');                    // platform code
    expect(full(y(raw), y(next), ['apps/mms/manifest.json'])).toBe('full');                                           // not licensed
    expect(full(y(raw), y(next), ['apps/logbook/manifest.json'],
      { ...manifests, 'v1.0.1:apps/logbook/manifest.json': lbManifest(LB, { reads: { qms: ['document_v1'] } }) })).toBe('full');
  });

  it('PL-10 a bundle\'s lane.json is checked before the server acts on it', () => {
    const ok: Lane = { kind: 'static', product: 'logbook', base_version: '1.0.0', base_commit: OLD, commit: LB, webroot: '/app/dist/web', removed: ['assets/old.js'] };
    expect(readLane(JSON.stringify(ok))).toEqual(ok);
    for (const bad of [{ kind: 'full' }, { product: 'x; rm -rf /' }, { webroot: '/' }, { webroot: '/app/../etc' }, { removed: ['../../etc/passwd'] }, { commit: "a'b" }])
      expect(() => readLane(JSON.stringify({ ...ok, ...bad })), JSON.stringify(bad)).toThrow(/lane.json/);
    const sh = execFileSync('bash', ['-c', `eval "$1"; printf '%s|%s|%s' "$lane_product" "$lane_rm" "$lane_nrm"`, 'x', laneShell(ok)], { encoding: 'utf8' });
    expect(sh).toBe(`logbook|["rm","-f","--","/app/dist/web/assets/old.js"]|1`);
  });
});

describe('PL-10 D-223 a lane changes nothing but the product image', () => {
  const { config: A, secrets } = checkConfig(raw, secretsRaw);
  const B = checkConfig(next, secretsRaw).config;
  const lane: Lane = { kind: 'static', product: 'logbook', base_version: '1.0.0', base_commit: OLD, commit: LB, webroot: '/app/web', removed: [] };
  const running = stateFiles(A, secrets!);

  it('PL-10 the server must run the base version with the same config, settings and secrets', () => {
    expect(laneProblems(B, secrets!, lane, A, running)).toEqual([]);
    expect(laneProblems(B, secrets!, lane, undefined, running)).toEqual(['nothing applied on this server yet']);
    expect(laneProblems(B, secrets!, { ...lane, base_version: '0.9.0' }, A, running)[0]).toMatch(/runs 1.0.0, the lane starts from 0.9.0/);
    expect(laneProblems(B, secrets!, { ...lane, commit: OLD }, A, running)[0]).toMatch(/pins logbook at/);
    expect(laneProblems(checkConfig({ ...next, security_contact: 'other@ci.example' }, secretsRaw).config, secrets!, lane, A, running).join()).toMatch(/config changed/);
    const changedSecrets = checkConfig(next, { ...secretsRaw, logins: { ...secretsRaw.logins, logbook_app: 'test-only-new-password' } }).secrets!;
    expect(laneProblems(B, changedSecrets, lane, A, running)).toEqual(['logbook.env would change (settings or secrets)']);
  });

  it('PL-10 a refused lane switches nothing; a failed smoke switches the product back', async () => {
    const calls: string[] = [];
    let after = false;
    const rt: Runtime = {
      start: async () => { calls.push('start'); }, migrateOwn: async () => { calls.push('migrate'); },
      stateFiles: () => running,
      swap: async (_c, p, to, from) => { calls.push(`swap ${p} ${from.slice(0, 1)}->${to.slice(0, 1)}`); after = true; },
      health: async () => (after ? ['logbook: running unhealthy'] : []),
    };
    await expect(applyLane(B, secrets!, { ...lane, base_version: '0.9.0' }, rt, A)).rejects.toThrow(/fast lane refused/);
    expect(calls).toEqual([]);
    await expect(applyLane(B, secrets!, lane, rt, A)).rejects.toThrow(/smoke failed after switching logbook, switched back.*logbook: running unhealthy/);
    expect(calls).toEqual([`swap logbook a->${LB[0]}`, `swap logbook ${LB[0]}->a`]);
  });

  it('PL-10 the proxy switch changes only the product site\'s upstream line, and only when it is there once', () => {
    const file = 'a.example {\n  reverse_proxy 127.0.0.1:8202\n}\nb.example {\n  reverse_proxy 127.0.0.1:8202\n}\n';
    expect(switchUpstream(file, 'b.example', '127.0.0.1:8202', '127.0.0.1:8299'))
      .toBe('a.example {\n  reverse_proxy 127.0.0.1:8202\n}\nb.example {\n  reverse_proxy 127.0.0.1:8299\n}\n');
    expect(switchUpstream(file, 'c.example', '127.0.0.1:8202', '127.0.0.1:8299')).toBeUndefined();
    expect(switchUpstream(file, 'a.example', '127.0.0.1:9999', '127.0.0.1:8299')).toBeUndefined();
    expect(switchUpstream(file + file, 'a.example', '127.0.0.1:8202', '127.0.0.1:8299')).toBeUndefined();
    // The standby port is never a product's (an instance adds the same offset to both).
    expect(['core', ...allProducts()].map(externalPort)).not.toContain(STANDBY_PORT);
  });
});

describe('PL-10 D-223 display-only check', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'image-diff-'));
  /** An exported container as a tar: { path: content }. */
  const image = (name: string, files: Record<string, string>) => {
    const root = path.join(dir, name);
    for (const [f, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(root, f)), { recursive: true }); writeFileSync(path.join(root, f), text); }
    execFileSync('tar', ['-cf', `${root}.tar`, '-C', root, '.']);
    return `${root}.tar`;
  };
  const diff = (a: string, b: string, out: string) => {
    try { return { code: 0, text: execFileSync('python3', ['deploy/image-diff.py', a, b, out], { encoding: 'utf8' }) }; }
    catch (e) { return { code: (e as { status: number }).status, text: String((e as { stdout: string }).stdout) }; }
  };
  const base = { 'app/dist/server/index.js': 'server 1', 'app/dist/web/index.html': '<html>1', 'app/dist/web/assets/a1.js': 'a1', 'etc/hostname': 'x' };

  it('PL-10 only web files changed: they ship, with the removed ones listed', () => {
    const old = image('old', base);
    const { 'app/dist/web/assets/a1.js': _gone, ...kept } = base;
    const now = image('new', { ...kept, 'app/dist/web/assets/a2.js': 'a2', 'app/dist/web/index.html': '<html>2', 'etc/hostname': 'y' });
    const r = diff(old, now, path.join(dir, 'out1'));
    expect(r.code, r.text).toBe(0);
    expect(JSON.parse(readFileSync(path.join(dir, 'out1/static.json'), 'utf8'))).toEqual({ webroot: '/app/dist/web', files: ['assets/a2.js', 'index.html'], removed: ['assets/a1.js'] });
    expect(readFileSync(path.join(dir, 'out1/static/index.html'), 'utf8')).toBe('<html>2');
  });

  it('PL-10 a server file changed too: not display-only', () => {
    const r = diff(image('old2', base), image('new2', { ...base, 'app/dist/server/index.js': 'server 2', 'app/dist/web/index.html': '<html>2' }), path.join(dir, 'out2'));
    expect(r.code).toBe(3);
    expect(r.text).toMatch(/not static/);
  });
});
