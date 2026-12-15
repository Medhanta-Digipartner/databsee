// D-223 fast lane: which bundle a config change needs. Run by deploy/bundle.sh on GitHub Actions; the result goes into
// the signed bundle as lane.json, and apply.ts on the server checks it again against what the server runs.
//   full    the whole release (every image, every app restarted): the default whenever anything else changed
//   app     one product's pin changed and nothing else: only its image ships, only it migrates and is switched
//   static  the same, and its new image differs from the old one only in its web files (deploy/image-diff.py):
//           only those files ship; the server lays them on the old image (seconds)
// Usage: tsx deploy/lane.ts <previous config file or -> <config file>      prints the lane as JSON
//        tsx deploy/lane.ts --shell <lane.json>       (deploy/apply.sh) checks a bundle's lane.json, prints shell settings
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import YAML from 'yaml';

export interface Lane {
  kind: 'app' | 'static';
  product: string;
  base_version: string;   // the platform version the server must run now
  base_commit: string;    // the product's pin in that version (its image is on the server)
  commit: string;         // the new pin
  webroot?: string;       // static: the web folder in the image the files go to
  removed?: string[];     // static: files of that folder the new image no longer has (relative to webroot)
}
export type Plan = Lane | { kind: 'full'; why: string };

/** Fields of a customer config a release may change without changing what runs. */
const RELEASE_FIELDS = ['version', 'reason', 'change_ref'];
const without = (o: Record<string, unknown>, keys: string[]) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));
const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
  : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;
const same = (a: unknown, b: unknown) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
/** Two configs that differ at most in version, reason and change_ref. */
export const sameExceptRelease = (a: object, b: object) =>
  same(without(a as Record<string, unknown>, RELEASE_FIELDS), without(b as Record<string, unknown>, RELEASE_FIELDS));

/** git(args) runs git in the repo (tags v<version> must be there). */
export function planLane(previous: string | undefined, next: string, git: (args: string[]) => string): Plan {
  if (!previous) return { kind: 'full', why: 'no previous config (first apply or a manual run)' };
  const prev = YAML.parse(previous) as Record<string, unknown>, now = YAML.parse(next) as Record<string, unknown>;
  const from = String(prev.version), to = String(now.version);
  if (from === to) return { kind: 'full', why: 'the platform version did not change' };
  if (!sameExceptRelease(prev, now)) return { kind: 'full', why: 'the config changed beyond version, reason and change_ref' };
  // docs/ (decision rows) and customers/ never reach a running service.
  const files = git(['diff', '--name-only', `v${from}`, `v${to}`]).split('\n').filter((f) => f && !/^(docs|customers)\//.test(f));
  const pin = files.length === 1 ? files[0]!.match(/^apps\/([a-z0-9_]+)\/manifest\.json$/) : null;
  if (!pin) return { kind: 'full', why: `v${from}..v${to} changes ${files.length ? files.join(', ') : 'nothing'}, not one product's pin` };
  const product = pin[1]!;
  if (!(now.licences as string[]).includes(product)) return { kind: 'full', why: `${product} is not licensed here` };
  const read = (v: string) => JSON.parse(git(['show', `v${v}:apps/${product}/manifest.json`])) as { source?: { commit?: string } };
  const a = read(from), b = read(to);
  const strip = (m: { source?: { commit?: string } }) => ({ ...m, source: { ...m.source, commit: undefined } });
  if (!a.source?.commit || !b.source?.commit || !same(strip(a), strip(b)))
    return { kind: 'full', why: `${product}'s manifest changed beyond its pin` };
  return { kind: 'app', product, base_version: from, base_commit: a.source.commit, commit: b.source.commit };
}

/** A bundle's lane.json, checked: names and commits plain, no ".." in the web folder or a removed file. */
export function readLane(text: string): Lane {
  const l = JSON.parse(text) as Lane, plain = /^[a-z0-9][a-z0-9_.]*$/;
  if (l.kind !== 'app' && l.kind !== 'static') throw new Error(`lane.json: unknown kind ${l.kind}`);
  for (const k of ['product', 'base_version', 'base_commit', 'commit'] as const)
    if (typeof l[k] !== 'string' || !plain.test(l[k])) throw new Error(`lane.json: bad ${k}`);
  if (l.kind === 'static') {
    const safe = (p: unknown) => typeof p === 'string' && /^[A-Za-z0-9_./@+-]+$/.test(p) && !p.split('/').includes('..');
    if (!safe(l.webroot) || !l.webroot!.startsWith('/') || l.webroot === '/') throw new Error('lane.json: bad webroot');
    if (!Array.isArray(l.removed) || !l.removed.every((r) => safe(r) && !r.startsWith('/'))) throw new Error('lane.json: bad removed list');
  }
  return l;
}

/** Shell settings for deploy/apply.sh (values checked by readLane; quoted anyway). */
export function laneShell(l: Lane): string {
  const q = (v: string) => `'${v.replaceAll("'", `'\\''`)}'`;
  const rm = JSON.stringify(['rm', '-f', '--', ...(l.removed ?? []).map((r) => `${l.webroot}/${r}`)]);
  return [`lane_kind=${q(l.kind)}`, `lane_product=${q(l.product)}`, `lane_base=${q(l.base_version)}`, `lane_from=${q(l.base_commit)}`,
    `lane_to=${q(l.commit)}`, `lane_webroot=${q(l.webroot ?? '')}`, `lane_rm=${q(rm)}`, `lane_nrm=${(l.removed ?? []).length}`].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href && process.argv[2] === '--shell') {
  console.log(laneShell(readLane(readFileSync(process.argv[3] ?? '', 'utf8'))));
} else if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [prevFile, file] = process.argv.slice(2);
  if (!prevFile || !file) throw new Error('usage: tsx deploy/lane.ts <previous config or -> <config>');
  const previous = prevFile === '-' ? undefined : readFileSync(prevFile, 'utf8');
  const plan = planLane(previous || undefined, readFileSync(file, 'utf8'), (args) => execFileSync('git', args, { encoding: 'utf8' }));
  console.log(JSON.stringify(plan));
}
