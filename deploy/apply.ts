// Applies a customer config to its server: databases and migrations, product permissions, logins, links, containers,
// then a health check. If anything fails, the previous config is applied again (PL-10).
// Usage (from apply.sh): tsx deploy/apply.ts customers/<name>.yaml <decrypted secrets.yaml>
// Connection: PG* env as the server's superuser (the installer); PGPASSWORD defaults to secrets.logins.postgres.
//
// Rules: licence on = <p>_app LOGIN with its password + container started; licence off = NOLOGIN, its sessions
// ended, its links cut (a link needs a licensed reader), container removed; data and people's grants kept (R6, D-21). Links and outside logins
// are switched only where they differ from the server, each switch logged in platform.link_log with the config's
// change reference and reason (PL-02, PL-10). Migrations are additive, so a rollback leaves them in place.
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import postgres from 'postgres';
import YAML from 'yaml';
import { migrate } from '../db/migrate.js';
import { readLane, sameExceptRelease, type Lane } from './lane.js';
import { allProducts, checkConfig, instanceEnvProblems, instancePaths, manifest, outsideLogin, productLogin, readYaml, ROOT, STATE, type Config, type Manifest, type Secrets } from './config.js';

/** Starts the containers and fails unless they turn healthy. The Docker one is below; tests use a stand-in. */
export interface Runtime {
  start(config: Config, secrets: Secrets): Promise<void>;
  /** A product whose manifest has "migrate": its image's one-shot migrator (migrateRun, as <product>_owner). */
  migrateOwn(product: string, config: Config, secrets: Secrets): Promise<void>;
  /** D-223 fast lane: moves one product's services from its image at commit `from` to the one at `to` with no
   *  downtime; back to `from` (and throws) if the new one does not turn healthy. */
  swap?(config: Config, product: string, to: string, from: string): Promise<void>;
  /** D-223 smoke: services of the install that are not running and healthy. */
  health?(config: Config): Promise<string[]>;
  /** D-223: the settings files the install runs with now ({} when none), to check a lane changes nothing else. */
  stateFiles?(): Record<string, string>;
}

const admin = (database: string) => postgres({ database, max: 1, onnotice: () => {} });

export async function applyConfig(next: Config, secrets: Secrets, runtime: Runtime, previous?: Config): Promise<void> {
  try {
    const products = next.licences.map(manifest);
    execFileSync(path.join(ROOT, 'db/server/init.sh'), products.map((m) => m.database), { stdio: 'inherit' });
    for (const db of ['master_data', 'identity']) await migrate(db);
    for (const m of products) {
      if (m.migrate) await runtime.migrateOwn(m.product, next, secrets);
      else await migrate(m.database);
    }
    await switchAndStart(next, secrets, runtime, next.reason);
    const problems = await dbProblems(next, secrets);
    if (problems.length) throw new Error(`health check failed: ${problems.join('; ')}`);
  } catch (e) {
    if (!previous) throw e;
    // Migrations are additive and already ran for the previous config, so the rollback only switches back.
    try {
      await switchAndStart(previous, secrets, runtime, `rollback: ${next.change_ref} failed`);
    } catch (r) {
      throw new Error(`${(e as Error).message}. ROLLBACK ALSO FAILED: ${(r as Error).message}`);
    }
    throw new Error(`${(e as Error).message}. Rolled back to the previous config (${previous.change_ref}).`);
  }
}

/**
 * D-223 fast lane (docs/fast-lane.md): the release changes one product's pin and nothing else, so only that product is
 * migrated ("app"; a "static" release has no server change) and switched, the other services keep running. Then the
 * platform smoke: every service healthy, every login and link as the config says (dbProblems). A failed smoke switches
 * the product back.
 */
export async function applyLane(next: Config, secrets: Secrets, lane: Lane, runtime: Runtime, previous: Config | undefined): Promise<void> {
  const refused = laneProblems(next, secrets, lane, previous, runtime.stateFiles?.() ?? {});
  if (refused.length) throw new Error(`fast lane refused (apply the full bundle): ${refused.join('; ')}`);
  if (!runtime.swap || !runtime.health) throw new Error('fast lane: this runtime cannot switch one product');
  const m = manifest(lane.product);
  if (lane.kind === 'app') {
    if (m.migrate) await runtime.migrateOwn(m.product, next, secrets);
    else await migrate(m.database);
  }
  const before = new Set(await runtime.health(next));   // only new problems count
  await runtime.swap(next, lane.product, lane.commit, lane.base_commit);
  const problems = [...(await runtime.health(next)).filter((p) => !before.has(p)), ...await dbProblems(next, secrets)];
  if (problems.length) {
    try { await runtime.swap(next, lane.product, lane.base_commit, lane.commit); } catch (r) { problems.push(`SWITCH BACK ALSO FAILED: ${(r as Error).message}`); }
    throw new Error(`smoke failed after switching ${lane.product}, switched back to ${lane.base_commit.slice(0, 7)}: ${problems.join('; ')}`);
  }
}

/** Why a lane may not be applied here: the server must run its base version with the same config, settings and secrets
 *  (so nothing but the product's image changes), and the release's manifest must pin the lane's commit. */
export function laneProblems(next: Config, secrets: Secrets, lane: Lane, previous: Config | undefined, running: Record<string, string>): string[] {
  const out: string[] = [];
  if (!previous) return ['nothing applied on this server yet'];
  if (previous.version !== lane.base_version) out.push(`the server runs ${previous.version}, the lane starts from ${lane.base_version}`);
  if (!sameExceptRelease(previous, next)) out.push('the config changed beyond version, reason and change_ref');
  if (!next.licences.includes(lane.product)) out.push(`${lane.product} is not licensed`);
  if (manifest(lane.product).source?.commit !== lane.commit) out.push(`the release pins ${lane.product} at ${manifest(lane.product).source?.commit}, not ${lane.commit}`);
  for (const [file, text] of Object.entries(stateFiles(next, secrets)))
    if (file in running && running[file] !== text) out.push(`${file} would change (settings or secrets)`);
  return out;
}

async function switchAndStart(config: Config, secrets: Secrets, runtime: Runtime, reason: string) {
  const products = config.licences.map(manifest);

  const su = admin('postgres');
  const identity = admin('identity');
  try {
    await loadPermissions(identity, products, `${config.change_ref}: ${reason}`);

    // Logins: on with the password from the secrets, or off and disconnected. format() quotes names and passwords.
    const ddl = async (rows: Promise<{ ddl: string }[]>) => { for (const r of await rows) await su.unsafe(r.ddl); };
    const wanted = new Set(['core_app', ...config.licences.map(productLogin), ...Object.keys(config.outside_logins).map(outsideLogin)]);
    for (const l of wanted)
      await ddl(su`select format('create role %I nologin', ${l}::text) as ddl where not exists (select from pg_roles where rolname = ${l})`);
    // Managed: the product logins of every known product and all outside logins; other roles are left alone.
    const known = ['core_app', ...allProducts().map(productLogin)];
    const managed = await su<{ rolname: string }[]>`select rolname from pg_roles where rolname = any(${known}) or rolname ~ '^ext_[a-z0-9_]+$'`;
    for (const { rolname } of managed) {
      const pw = secrets.logins[rolname];
      if (!wanted.has(rolname)) {
        await ddl(su`select format('alter role %I nologin', ${rolname}::text) as ddl`);
        await su`select pg_terminate_backend(pid) from pg_stat_activity where usename = ${rolname}`;
      } else if (pw === undefined) await ddl(su`select format('alter role %I login', ${rolname}::text) as ddl`); // rollback: keep its password
      else await ddl(su`select format('alter role %I login password %L', ${rolname}::text, ${pw}::text) as ddl`);
    }

    // Links: wanted[db][login] = views; switch only the differences.
    const links = wantedLinks(config);
    const state: { provider: string; consumer: string; view_name: string; at: Date | null; change_ref: string | null }[] = [];
    const dbs = await su<{ datname: string }[]>`select datname from pg_database where datname not in ('postgres', 'template0', 'template1')`;
    for (const { datname } of dbs) {
      const db = admin(datname);
      try {
        if (!(await db`select from pg_class where oid = to_regclass('platform.current_link')`).length) continue;
        const current = new Map<string, Set<string>>();
        for (const r of await db<{ consumer: string; view_name: string }[]>`select consumer, view_name from platform.current_link`)
          current.set(r.consumer, (current.get(r.consumer) ?? new Set()).add(r.view_name));
        const want = links.get(datname) ?? new Map<string, Set<string>>();
        for (const login of new Set([...current.keys(), ...want.keys()])) {
          const have = current.get(login) ?? new Set<string>(), should = want.get(login) ?? new Set<string>();
          const cut = [...have].filter((v) => !should.has(v)), add = [...should].filter((v) => !have.has(v));
          if (cut.length) await db`select platform.set_link(${login}, ${cut}, false, ${config.change_ref}, ${reason})`;
          if (add.length) await db`select platform.set_link(${login}, ${add}, true, ${config.change_ref}, ${reason})`;
        }
        state.push(...await db<typeof state>`
          select ${datname}::text as provider, c.consumer, c.view_name, l.at, l.change_ref from platform.current_link c
          left join lateral (select at, change_ref from platform.link_log l where l.consumer = c.consumer and c.view_name = any(l.views)
                             and l.switched_on order by l.id desc limit 1) l on true`);
      } finally {
        await db.end();
      }
    }
    // PL-12: what is on now, for the access review report in core.
    await identity.begin(async (tx) => {
      await tx`delete from link_state`;
      for (const l of state) await tx`insert into link_state (provider, consumer, view_name, switched_on_at, change_ref)
                                      values (${l.provider}, ${l.consumer}, ${l.view_name}, ${l.at}, ${l.change_ref})`;
    });
  } finally {
    await su.end();
    await identity.end();
  }
  await runtime.start(config, secrets);
}

/**
 * PL-01/PL-02: loads the licensed products' permissions into the catalogue (identity.permission_event). Only
 * differences are written: a new code or a new label is an active event; a code gone from a licensed manifest is an
 * inactive event, and whoever holds it gets a revoke event, so a code that comes back later grants nothing by itself.
 * D-21: an unlicensed product's codes and grants are left as they are (dormant): its login is off and its container
 * stopped, so nobody can use them, and when the licence comes back everyone has their rights again. Only a code a
 * licensed product's manifest drops is withdrawn and revoked.
 */
export async function loadPermissions(identity: postgres.Sql, products: Manifest[], why: string) {
  await identity.begin(async (tx) => {
    for (const m of products) {
      const have = new Map((await tx<{ code: string; label: string }[]>`select code, label from current_permission where product = ${m.product}`)
        .map((r) => [r.code, r.label]));
      for (const p of m.permissions)
        if (have.get(p.code) !== p.label)
          await tx`insert into permission_event (product, code, label, active, by_name, reason) values (${m.product}, ${p.code}, ${p.label}, true, 'apply', ${why})`;
      for (const [code, label] of have) {
        if (m.permissions.some((p) => p.code === code)) continue;
        // Revoke first: once the code is inactive, current_permission_grant no longer shows who holds it.
        await tx`insert into permission_grant (employee_id, product, code, granted, by_name, reason)
          select employee_id, product, code, false, 'apply', ${`permission removed from ${m.product} (${why})`}
          from current_permission_grant where code = ${code}`;
        await tx`insert into permission_event (product, code, label, active, by_name, reason) values (${m.product}, ${code}, ${label}, false, 'apply', ${why})`;
      }
    }
  });
}

/** provider database -> login -> views, from the config's links and outside logins. */
function wantedLinks(config: Config) {
  const out = new Map<string, Map<string, Set<string>>>();
  const add = (login: string, map: Record<string, string[]>) => {
    for (const [db, views] of Object.entries(map)) {
      const m = out.get(db) ?? new Map<string, Set<string>>();
      m.set(login, new Set(views));
      out.set(db, m);
    }
  };
  for (const [p, map] of Object.entries(config.links)) add(productLogin(p), map);
  for (const [n, map] of Object.entries(config.outside_logins)) add(outsideLogin(n), map);
  return out;
}

/** Health, database part: every login on can sign in with its password and read each view of its links. */
async function dbProblems(config: Config, secrets: Secrets): Promise<string[]> {
  const problems: string[] = [];
  const tryAs = async (user: string, database: string, query: string) => {
    const c = postgres({ database, username: user, password: secrets.logins[user], max: 1, onnotice: () => {} });
    try { await c.unsafe(query); } catch (e) { problems.push(`${user} on ${database}: ${(e as Error).message}`); } finally { await c.end(); }
  };
  await tryAs('core_app', 'identity', 'select 1');
  await tryAs('core_app', 'master_data', 'select 1');
  for (const p of config.licences) await tryAs(productLogin(p), manifest(p).database, 'select 1');
  for (const [db, logins] of wantedLinks(config))
    for (const [login, views] of logins)
      for (const v of views) await tryAs(login, db, `select from report.${v} limit 0`);
  return problems;
}

/** A product's settings: its own database, each linked provider, sign-on, and its extra settings from the secrets. */
export function productEnv(config: Config, secrets: Secrets, p: string): Record<string, string> {
  const own = manifest(p).database;
  const url = (db: string) => `postgres://${productLogin(p)}:${encodeURIComponent(secrets.logins[productLogin(p)] ?? '')}@db:5432/${db}`;
  return {
    ...secrets.env[p],
    [`${own.toUpperCase()}_DATABASE_URL`]: url(own),
    ...Object.fromEntries(Object.keys(config.links[p] ?? {}).map((db) => [`${db.toUpperCase()}_DATABASE_URL`, url(db)])),
    OIDC_ISSUER: `https://${config.domain}/oidc`,
    OIDC_CLIENT_SECRET: secrets.oidc.clients[p] ?? '',
    OIDC_REDIRECT_URI: `https://${productHost(p, config.domain)}/cb`,
    ...paperAiEnv(config, p),
  };
}

/** D-268: where a product in config "paper_ai" finds the host's paper AI bridge (deploy/compose.paper-ai.yml mounts them). */
export const PAPER_AI = { url: 'unix:/run/paper-ai/ai.sock', tokenFile: '/run/paper-ai-token/token' };
export function paperAiEnv(config: Pick<Config, 'paper_ai'>, p: string): Record<string, string> {
  if (!config.paper_ai?.products.includes(p)) return {};
  return { PAPER_AI_URL: PAPER_AI.url, ...(config.paper_ai.token ? { PAPER_AI_TOKEN_FILE: PAPER_AI.tokenFile } : {}) };
}

/** D-268: the host folder of this install's paper AI token (one per Compose project, as CLEAR's D-207). */
export const paperAiTokenDir = (config: Pick<Config, 'instance'>) => `/etc/paper-ai/instances/${instancePaths(config).project}`;

/** deploy/compose.paper-ai.yml (written by apply, not committed; only with config "paper_ai"): the bridge's socket folder
 *  /run/paper-ai (unix socket, no port; 0660 group 1000 = the containers' node user) into the listed products' containers
 *  only, and with "token" this install's own token folder, read-only (as the CLEAR AI bridge, D-205/D-207). */
export function paperAiCompose(config: Pick<Config, 'paper_ai' | 'instance'>): string {
  const products = config.paper_ai?.products ?? [];
  const lines = products.flatMap((p) => [`  ${p}:`, '    volumes:', '      - "/run/paper-ai:/run/paper-ai"',
    ...(config.paper_ai?.token ? [`      - "${paperAiTokenDir(config)}:/run/paper-ai-token:ro"`] : [])]);
  return `# Written by deploy/apply.ts from config "paper_ai" (D-268): the paper AI bridge for ${products.join(', ')}.\nservices:\n${lines.join('\n')}\n`;
}

/** A product's host name: <product>.<domain>, with "_" written "-" (a host name allows no "_", and certificate
 *  authorities refuse one: truebatch_packing is served at truebatch-packing.<domain>). */
export const productHost = (p: string, domain: string) => `${p.replaceAll('_', '-')}.${domain}`;

/** How apply runs a self-migrating product's migrator (manifest "migrate": {command}), with `docker compose` and these
 *  settings: that command in its image as <database>_owner, the role every platform migration runs as: a superuser
 *  session that takes the owner role at its start (MIGRATION_DATABASE_URL, TrueBatch Tablets Packing). */
export function migrateRun(p: string, superuserPassword: string): { args: string[]; env: Record<string, string> } {
  const m = manifest(p), db = m.database, pw = encodeURIComponent(superuserPassword);
  if (!m.migrate) throw new Error(`${p} has no "migrate" in its manifest: apply runs its migrations with db/migrate.ts`);
  return { args: ['--profile', p, 'run', '--rm', '-e', 'MIGRATION_DATABASE_URL', p, ...m.migrate.command],
    env: { MIGRATION_DATABASE_URL: `postgres://postgres:${pw}@db:5432/${db}?options=${encodeURIComponent(`-c role=${db}_owner`)}` } };
}

/** <PRODUCT>_COMMIT for compose: the image tag of each product kept in its own repo (D-29). */
export const imageTags = () => Object.fromEntries(allProducts().flatMap((p) => {
  const s = manifest(p).source;
  return s ? [[`${p.toUpperCase()}_COMMIT`, s.commit]] : [];
}));

/** deploy/.env: compose reads it from the folder of its first file, so manual compose commands get the same db port (D-18). */
export const dbPortEnv = (config: Config) => `MEDHANTA_PG_PORT=${config.db_port}\n`;

/** The same file for an instance also names its project, folders and compose files, so any compose command run in that
 *  release ("cd deploy && docker compose ps", deploy/backup.sh) reaches the instance, never the main install. */
export function composeDotEnv(config: Config): string {
  if (!config.instance) return dbPortEnv(config);   // the main install: exactly as before
  const at = instancePaths(config);
  return dbPortEnv(config) + [
    `COMPOSE_PROJECT_NAME=${at.project}`, `MEDHANTA_STATE=${at.state}`, `MEDHANTA_ARCHIVE=${at.archive}`,
    ...(config.simulation_clock ? [`MEDHANTA_CLOCK=${at.clock}`] : []),
    `COMPOSE_FILE=${composeFileList(config).join(':')}`,
    `VERSION=${config.version}`, ...Object.entries(imageTags()).map(([k, v]) => `${k}=${v}`),
  ].join('\n') + '\n';
}

/** The compose files of an install, in order: the base, the host-proxy ports, an instance's own ports, the moved clock,
 *  the paper AI bridge's mounts (D-268). */
export const composeFileList = (config: Config) => [
  'deploy/compose.yml',
  ...(config.proxy === 'external' ? ['deploy/compose.external.yml'] : []),
  ...(config.instance ? ['deploy/compose.instance.yml'] : []),
  ...(config.simulation_clock ? ['deploy/compose.simulation.yml'] : []),
  ...(config.paper_ai ? ['deploy/compose.paper-ai.yml'] : []),
].map((f) => path.join(ROOT, f));

/** deploy/compose.instance.yml (written by apply, not committed): every host port of compose.external.yml + the
 *  instance's offset. "!override" replaces the list (a plain override would publish the main install's port too). */
export function instanceCompose(config: Config): string {
  const { services } = YAML.parse(readFileSync(path.join(ROOT, 'deploy/compose.external.yml'), 'utf8')) as { services: Record<string, unknown> };
  const lines = Object.keys(services).map((s) => `  ${s}: { ports: !override ["127.0.0.1:${externalPort(s) + instancePaths(config).portOffset}:3000"] }`);
  return `# Written by deploy/apply.ts for instance "${config.instance}": its host ports (compose.external.yml + ${instancePaths(config).portOffset}).\nservices:\n${lines.join('\n')}\n`;
}

/** Host port of core or a product with "proxy: external" (deploy/compose.external.yml, 127.0.0.1 only). */
export function externalPort(service: string): number {
  const file = YAML.parse(readFileSync(path.join(ROOT, 'deploy/compose.external.yml'), 'utf8')) as { services: Record<string, { ports: string[] }> };
  const port = file.services[service]?.ports[0]?.match(/^127\.0\.0\.1:(\d+):3000$/)?.[1];
  if (!port) throw new Error(`deploy/compose.external.yml has no 127.0.0.1 port for ${service}`);
  return Number(port);
}

/**
 * The security headers every site sends (snippet "security_headers", imported by each site block). Product pages
 * are single-page apps with one script file of their own and inline styles, so: default-src 'self'; styles may be
 * inline; images may be data: and blob:; nothing may frame the site. One page needs a small inline script: /cb in
 * a signature window hands the signing proof to the dialog that opened it, so /cb alone may run inline scripts.
 * R13-4: script-src is set explicitly to 'self' (no eval, no inline): with it left out, every refusal was reported as
 * "'script-src' was not explicitly set, so 'default-src' is used as a fallback".
 * The same text is in docs/security-headers.md for a host proxy that is kept by hand.
 */
const csp = (domain: string) => "default-src 'self'; script-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; connect-src 'self'; " +
  "frame-src 'self' blob:; media-src 'self' blob: data:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; " +
  // Forms post to the site itself, or to core and the products: core's sign-in answers with a redirect to the
  // product's /cb, and the browser checks form-action on every step of that redirect.
  `form-action 'self' https://${domain} https://*.${domain}; frame-ancestors 'none'`;
export function securityHeaders(domain: string, snippet = 'security_headers', simulated = false): string {
  const CSP = csp(domain);
  return `(${snippet}) {
\theader {
\t\tStrict-Transport-Security "max-age=31536000"
\t\tX-Content-Type-Options "nosniff"
\t\tX-Frame-Options "DENY"
\t\tReferrer-Policy "strict-origin-when-cross-origin"
\t\tPermissions-Policy "camera=(self), microphone=(self), geolocation=()"
\t}
\t@page_policy not path /cb
\theader @page_policy Content-Security-Policy "${CSP}"
\t@esign_window path /cb
\theader @esign_window Content-Security-Policy "${CSP.replace("script-src 'self';", "script-src 'self' 'unsafe-inline';")}"
${simulated ? SIMULATED_COOKIES : ''}}
`;
}
/** A moved clock (simulation_clock) dates core's sign-on cookies (absolute "expires=") in the past, so a browser drops
 *  them: on such a demo the proxy strips "expires=" and those cookies last until the browser closes. Max-Age stays. */
const SIMULATED_COOKIES = '\theader >Set-Cookie "(?i);\\s*expires=[^;]*" ""\n';
/** The snippet as docs/security-headers.md shows it, with <domain> for the customer's domain. */
export const SECURITY_HEADERS = securityHeaders('<domain>');

/** Site blocks for core and each licensed product: the platform's caddy (Caddyfile) or the host's proxy (Caddyfile.host). */
export function caddyfile(config: Config): string {
  // An instance's snippet has its own name: the host Caddyfile holds the main install's blocks too.
  const { portOffset, snippet } = instancePaths(config);
  const target = (service: string) => (config.proxy === 'external' ? `127.0.0.1:${externalPort(service) + portOffset}` : `${service}:3000`);
  const site = (host: string, service: string) => `${host} {\n  import ${snippet}\n  reverse_proxy ${target(service)}\n}`;
  return [securityHeaders(config.domain, snippet, config.simulation_clock), site(config.domain, 'core'), ...config.licences.map((p) => site(productHost(p, config.domain), p))].join('\n') + '\n';
}

/** Docker Compose runtime: writes each service's settings, starts core, Caddy and the licensed products, removes
 *  the unlicensed ones, and waits until the started services report healthy. */
const write = (file: string, text: string) => {
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(STATE, file), text, { mode: 0o600 });
};
// Single quotes: Compose takes the value literally (no $ substitution).
const env = (vars: Record<string, string>) => Object.entries(vars).map(([k, v]) => {
  if (v.includes("'") || v.includes('\n')) throw new Error(`setting ${k} must not contain a quote or a line break`);
  return `${k}='${v}'`;
}).join('\n') + '\n';
const composeFiles = (config: Config) => composeFileList(config).flatMap((f) => ['-f', f]);

/** D-223: the standby copy's host port (external proxy): one per install, never a product's (compose.external.yml). */
export const STANDBY_PORT = 8199;

/** The site block of <host> with its "reverse_proxy <from>" line pointing at <to>; undefined unless exactly one. */
export function switchUpstream(text: string, host: string, from: string, to: string): string | undefined {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `${host} {`);
  if (start < 0 || lines.filter((l) => l.trim() === `${host} {`).length !== 1) return undefined;
  let end = start + 1;
  while (end < lines.length && lines[end]!.trim() !== '}') end++;
  const hits = lines.slice(start + 1, end).map((l, i) => [l, i + start + 1] as const).filter(([l]) => l.trim() === `reverse_proxy ${from}`);
  if (hits.length !== 1) return undefined;
  const [line, at] = hits[0]!;
  lines[at] = line.replace(`reverse_proxy ${from}`, `reverse_proxy ${to}`);
  return lines.join('\n');
}

/** Points the product's site at its standby copy or back at the service: the proxy config is backed up once, changed,
 *  validated and reloaded (never restarted). External proxy: the host's Caddy (MEDHANTA_HOST_CADDYFILE, default
 *  /etc/caddy/Caddyfile); otherwise the install's own caddy container. undefined when the site's line is not found. */
function proxySwitch(config: Config, product: string) {
  const external = config.proxy === 'external', at = instancePaths(config), host = productHost(product, config.domain);
  const file = external ? process.env.MEDHANTA_HOST_CADDYFILE ?? '/etc/caddy/Caddyfile' : path.join(STATE, 'Caddyfile');
  const standby = `${at.project}-${product}-standby`;
  const addr = { main: external ? `127.0.0.1:${externalPort(product) + at.portOffset}` : `${product}:3000`,
                 standby: external ? `127.0.0.1:${STANDBY_PORT + at.portOffset}` : `${standby}:3000` };
  if (!existsSync(file) || !switchUpstream(readFileSync(file, 'utf8'), host, addr.main, addr.standby)) return undefined;
  const backup = path.join(STATE, 'proxy-backup', `${path.basename(file)}.${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`);
  mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
  copyFileSync(file, backup);
  let now: 'main' | 'standby' = 'main';
  return {
    publish: external ? ['-p', `${addr.standby}:3000`] : [],
    probe: external ? `http://${addr.standby}/` : undefined,
    to(side: 'main' | 'standby') {
      if (side === now) return;
      const before = readFileSync(file, 'utf8'), after = switchUpstream(before, host, addr[now], addr[side]);
      if (!after) throw new Error(`${file}: the line "reverse_proxy ${addr[now]}" of ${host} is gone`);
      const tmp = `${file}.swap-new`;
      writeFileSync(tmp, after, { mode: statSync(file).mode & 0o777 });
      renameSync(tmp, file);
      try {
        if (external) {
          execFileSync('caddy', ['validate', '--config', file, '--adapter', 'caddyfile'], { stdio: 'pipe' });
          execFileSync('caddy', ['reload', '--config', file, '--adapter', 'caddyfile'], { stdio: 'pipe' });
        } else {
          execFileSync('docker', ['compose', ...composeFiles(config), 'exec', '-T', 'caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile'], { stdio: 'pipe' });
        }
      } catch (e) {
        writeFileSync(file, before);   // back as it was; the old config is still loaded
        throw new Error(`${file} did not validate or reload: ${(e as { stderr?: Buffer }).stderr?.toString().trim() || (e as Error).message}`);
      }
      now = side;
      console.log(`proxy: ${host} -> ${addr[side]} (backup ${backup})`);
    },
  };
}

/** Waits up to 3 minutes for a container to turn healthy (its compose healthcheck; without one, the probe answers). */
function waitHealthy(container: string, probe?: string): boolean {
  for (let i = 0; i < 90; i++) {
    let state = '';
    try { state = execFileSync('docker', ['inspect', '-f', '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', container], { encoding: 'utf8' }).trim(); } catch { return false; }
    if (state === 'running healthy') return true;
    if (state.startsWith('exited') || state.startsWith('dead') || state.endsWith('unhealthy')) return false;
    if (state === 'running' && probe && i >= 5) {
      try { execFileSync('curl', ['-s', '-o', '/dev/null', '--max-time', '3', '-w', '%{http_code}', probe], { encoding: 'utf8' }).match(/^[1-4]/) && (state = 'ok'); } catch { /* not yet */ }
      if (state === 'ok') return true;
    }
    execFileSync('sleep', ['2']);
  }
  return false;
}

/** The settings files apply writes to $MEDHANTA_STATE: each service's env, backup.env and the proxy's site blocks. */
export function stateFiles(config: Config, secrets: Secrets): Record<string, string> {
  const files: Record<string, string> = {};
  const url = (login: string, db: string) => `postgres://${login}:${encodeURIComponent(secrets.logins[login] ?? '')}@db:5432/${db}`;
  files['core.env'] = env({
    IDENTITY_DATABASE_URL: url('core_app', 'identity'),
    MASTER_DATA_DATABASE_URL: url('core_app', 'master_data'),
    // Core's own links (D-75): e.g. RECRUITMENT_DATABASE_URL for "From Recruitment" and training beside permissions.
    ...Object.fromEntries(Object.keys(config.links.core ?? {}).map((db) => [`${db.toUpperCase()}_DATABASE_URL`, url('core_app', db)])),
    SECURITY_CONTACT_EMAIL: config.security_contact,
    MFA_REQUIRED: config.mfa_required.join(','),
    ...(secrets.smtp_url ? { SMTP_URL: secrets.smtp_url } : {}),
    OIDC_ISSUER: `https://${config.domain}/oidc`,
    OIDC_CLIENTS: JSON.stringify(config.licences.map((p) => {
      const backchannel = manifest(p).signon?.backchannel_logout;
      return { client_id: p, client_secret: secrets.oidc.clients[p], redirect_uris: [`https://${productHost(p, config.domain)}/cb`],
        ...(backchannel ? { backchannel_logout_uri: `https://${productHost(p, config.domain)}${backchannel}` } : {}) };
    })),
    OIDC_JWKS: JSON.stringify(secrets.oidc.jwks),
    OIDC_COOKIE_KEYS: secrets.oidc.cookie_keys.join(','),
  });
  for (const p of config.licences) files[`${p}.env`] = env(productEnv(config, secrets, p));
  files['backup.env'] = env({ // read by deploy/backup.sh: the rclone remote "offsite" from the secrets
    ...Object.fromEntries(Object.entries(secrets.backup).map(([k, v]) => [`RCLONE_CONFIG_OFFSITE_${k.toUpperCase()}`, v])),
    BACKUP_REMOTE: `offsite:${config.backup.path}`,
    ...(secrets.backup_crypt ? { BACKUP_CRYPT_PASSWORD: secrets.backup_crypt.password, ...(secrets.backup_crypt.salt ? { BACKUP_CRYPT_SALT: secrets.backup_crypt.salt } : {}) } : {}),
    ...(config.backup.allow_unencrypted ? { BACKUP_ALLOW_UNENCRYPTED: 'yes' } : {}),
    ...(config.instance ? { MEDHANTA_ARCHIVE: instancePaths(config).archive } : {}),   // the instance's own archive
  });
  files[config.proxy === 'external' ? 'Caddyfile.host' : 'Caddyfile'] = caddyfile(config);
  return files;
}

export const docker: Runtime = {
  async migrateOwn(p, config, secrets) {
    // The service's env file must exist for compose; the superuser URL is passed through the environment only.
    write(`${p}.env`, env(productEnv(config, secrets, p)));
    const run = migrateRun(p, secrets.logins.postgres ?? '');
    execFileSync('docker', ['compose', ...composeFiles(config), ...run.args], {
      stdio: 'inherit', env: { ...process.env, VERSION: config.version, ...imageTags(), ...run.env },
    });
  },
  stateFiles() {
    return Object.fromEntries(['core.env', 'backup.env', 'Caddyfile', 'Caddyfile.host', ...allProducts().map((p) => `${p}.env`)]
      .filter((f) => existsSync(path.join(STATE, f))).map((f) => [f, readFileSync(path.join(STATE, f), 'utf8')]));
  },
  async health(config) {
    const out = execFileSync('docker', ['compose', ...composeFiles(config), ...config.licences.flatMap((p) => ['--profile', p]), 'ps', '-a', '--format', 'json'],
      { encoding: 'utf8', env: { ...process.env, VERSION: config.version, ...imageTags() } });
    const rows = (out.trim().startsWith('[') ? JSON.parse(out) : out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))) as
      { Service: string; State: string; Health: string }[];
    const want = ['db', 'core', ...config.licences];
    return want.flatMap((svc) => {
      const r = rows.find((x) => x.Service === svc);
      return !r ? [`${svc}: no container`] : r.State !== 'running' || (r.Health && r.Health !== 'healthy') ? [`${svc}: ${r.State} ${r.Health}`.trim()] : [];
    });
  },
  async swap(config, product, to, from) {
    const tag = `${product.toUpperCase()}_COMMIT`;
    const compose = (args: string[], commit: string, capture = false) => execFileSync('docker',
      ['compose', ...composeFiles(config), ...config.licences.flatMap((p) => ['--profile', p]), ...args],
      { encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit', env: { ...process.env, VERSION: config.version, ...imageTags(), [tag]: commit } });
    // The product's services: those whose image follows its pin (its app, its workers, workers other products run).
    const images = (commit: string) => (JSON.parse(compose(['config', '--format', 'json'], commit, true)) as { services: Record<string, { image?: string }> }).services;
    const a = images(from), b = images(to);
    const services = Object.keys(b).filter((x) => a[x]?.image !== b[x]!.image);
    const workers = services.filter((x) => x !== product);
    console.log(`swap ${product} ${from.slice(0, 7)} -> ${to.slice(0, 7)}: ${services.join(', ')}`);
    const back = (why: string): never => {
      try {
        compose(['up', '-d', '--no-deps', '--wait', ...services], from);
      } catch (e) { throw new Error(`${why}. SWITCH BACK ALSO FAILED: ${(e as Error).message}`); }
      throw new Error(`${why}. ${product} is back on ${from.slice(0, 7)}`);
    };
    try { if (workers.length) compose(['up', '-d', '--no-deps', '--wait', ...workers], to); } catch (e) { back(`workers ${workers.join(', ')} did not start: ${(e as Error).message}`); }
    if (!services.includes(product)) return;
    const proxy = proxySwitch(config, product);
    if (!proxy) {   // no proxy line to switch: the product restarts in place (seconds)
      console.log(`swap: no "reverse_proxy" line for ${product} in the proxy config: it restarts in place`);
      try { compose(['up', '-d', '--no-deps', '--wait', product], to); } catch (e) { back(`${product} did not turn healthy: ${(e as Error).message}`); }
      return;
    }
    // Blue/green: a standby copy of the new version, traffic to it, the service recreated, traffic back, standby gone.
    const standby = `${instancePaths(config).project}-${product}-standby`;
    const rm = () => { try { execFileSync('docker', ['rm', '-f', standby], { stdio: 'ignore' }); } catch { /* not there */ } };
    rm();
    compose(['run', '-d', '--no-deps', '--use-aliases', '--name', standby, ...proxy.publish, product], to, true);
    if (!waitHealthy(standby, proxy.probe)) { rm(); throw new Error(`${product} at ${to.slice(0, 7)} did not turn healthy beside the old one; nothing switched`); }
    try { proxy.to('standby'); } catch (e) { rm(); throw new Error(`proxy switch refused, nothing switched: ${(e as Error).message}`); }
    try {
      compose(['up', '-d', '--no-deps', '--wait', product], to);
    } catch (e) {
      try { back(`${product} did not turn healthy: ${(e as Error).message}`); } finally { proxy.to('main'); rm(); }
    }
    proxy.to('main');
    execFileSync('sleep', ['2']);   // requests already on the standby finish
    rm();
  },
  async start(config, secrets) {
    for (const [file, text] of Object.entries(stateFiles(config, secrets))) write(file, text);
    const external = config.proxy === 'external';

    const compose = (...args: string[]) => execFileSync('docker', ['compose', ...composeFiles(config), ...args],
      { stdio: 'inherit', env: { ...process.env, VERSION: config.version, ...imageTags() } });
    for (const p of allProducts().filter((p) => !config.licences.includes(p))) compose('--profile', p, 'rm', '--stop', '--force', p);
    if (external) compose('rm', '--stop', '--force', 'caddy');   // the host's proxy owns 80/443
    compose(...config.licences.flatMap((p) => ['--profile', p]), 'up', '-d', '--wait', 'db', 'core', ...(external ? [] : ['caddy']), ...config.licences);
    // A running caddy keeps its old config when only the Caddyfile changed: reload it, so a new product's host is served.
    if (!external) compose('exec', 'caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile');
    execFileSync(path.join(ROOT, 'deploy/backup.sh'), ['check'], { stdio: 'inherit', env: { ...process.env, MEDHANTA_STATE: STATE } });
  },
};

/**
 * simulation_clock: the clock folder must hold the offset (deploy/sim-clock.sh set) and libfaketime (sim-clock.sh init)
 * before anything starts; without them PostgreSQL would quietly run on the real clock. The Date shim is copied from
 * this release each time.
 */
export function prepareClock(dir: string) {
  const offset = path.join(dir, 'offset');
  if (!existsSync(offset) || !/^[+-]\d+$/.test(readFileSync(offset, 'utf8').trim()))
    throw new Error(`simulation_clock: ${offset} is missing or not "<sign><seconds>": run deploy/sim-clock.sh set "<time>" first`);
  if (!existsSync(path.join(dir, 'libfaketime.so.1'))) throw new Error(`simulation_clock: no ${dir}/libfaketime.so.1: run deploy/sim-clock.sh init first`);
  // P-11: the services read the folder as their own users (postgres, nobody, node): an offset only root can read made
  // libfaketime fall back to the real clock. Refused here; the guard in each service refuses it too.
  for (const [p, bits, what] of [[dir, 0o005, 'readable and searchable by all (755)'], [offset, 0o004, 'readable by all (644)'],
    [path.join(dir, 'libfaketime.so.1'), 0o004, 'readable by all (644)']] as const)
    if ((statSync(p).mode & bits) !== bits) throw new Error(`simulation_clock: ${p} must be ${what}: the services would run on the real clock`);
  process.env.MEDHANTA_CLOCK = dir;
  for (const [from, to, mode] of [['deploy/sim-clock.cjs', 'sim-clock.cjs', 0o644], ['deploy/sim-clock-guard.sh', 'sim-clock-guard.sh', 0o755]] as const) {
    const tmp = path.join(dir, `.${to}.new`);
    copyFileSync(path.join(ROOT, from), tmp);
    chmodSync(tmp, mode);   // read by the services' own users
    renameSync(tmp, path.join(dir, to));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [configFile, secretsFile] = process.argv.slice(2);
  if (!configFile || !secretsFile) throw new Error('usage: tsx deploy/apply.ts customers/<name>.yaml <secrets.yaml>');
  const { config, secrets } = checkConfig(readYaml(configFile), readYaml(secretsFile));
  // Only with the shell settings of this config's own install (deploy/instance.sh sets an instance's).
  const wrongInstall = instanceEnvProblems(config, process.env);
  if (wrongInstall.length) throw new Error(`apply ${config.customer}: refused, the shell is set for another install: ${wrongInstall.join('; ')}`);
  const at = instancePaths(config);
  if (config.instance) Object.assign(process.env, { COMPOSE_PROJECT_NAME: at.project, MEDHANTA_ARCHIVE: at.archive });
  if (config.simulation_clock) prepareClock(at.clock);
  process.env.PGPASSWORD ??= secrets!.logins.postgres;
  // D-18: the database server's host port (another PostgreSQL on the host may own 5432). deploy/.env carries it to
  // every compose command run from this release, including the runbooks' manual ones.
  process.env.PGPORT ??= String(config.db_port);
  process.env.MEDHANTA_PG_PORT = String(config.db_port);
  if (config.instance) writeFileSync(path.join(ROOT, 'deploy/compose.instance.yml'), instanceCompose(config));
  // D-268: the paper AI bridge's mounts for the products in "paper_ai". With "token" the token must be on the host first:
  // a product reads PAPER_AI_TOKEN_FILE at its start (a missing file would stop it), so apply refuses before any change.
  if (config.paper_ai?.token && !existsSync(path.join(paperAiTokenDir(config), 'token')))
    throw new Error(`apply ${config.customer}: refused, paper_ai.token is on but ${paperAiTokenDir(config)}/token is missing (docs/decisions.md D-268)`);
  if (config.paper_ai) writeFileSync(path.join(ROOT, 'deploy/compose.paper-ai.yml'), paperAiCompose(config));
  else rmSync(path.join(ROOT, 'deploy/compose.paper-ai.yml'), { force: true });
  writeFileSync(path.join(ROOT, 'deploy/.env'), composeDotEnv(config));
  // The database runs first: everything else is applied through it.
  mkdirSync(STATE, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(STATE, 'pg_superuser'), secrets!.logins.postgres ?? '', { mode: 0o600 });
  // On a moved clock the database starts on it from the first start (its certificate, initdb and every row).
  const dbFiles = [path.join(ROOT, 'deploy/compose.yml'), ...(config.simulation_clock ? [path.join(ROOT, 'deploy/compose.simulation.yml')] : [])];
  execFileSync('docker', ['compose', ...dbFiles.flatMap((f) => ['-f', f]), 'up', '-d', '--wait', 'db'], { stdio: 'inherit' });
  const appliedFile = path.join(STATE, 'applied.yaml');
  // The rollback uses today's secrets, so they must still cover the previous config.
  const previous = existsSync(appliedFile) ? checkConfig(readYaml(appliedFile), secrets).config : undefined;
  const lane = process.env.MEDHANTA_LANE ? readLane(readFileSync(process.env.MEDHANTA_LANE, 'utf8')) : undefined;   // set by apply.sh from the signed bundle
  const started = Date.now();
  const record = (fields: Record<string, unknown>) => appendFileSync(path.join(STATE, 'releases.log'), JSON.stringify({
    at: new Date().toISOString(), customer: config.customer, version: config.version, from: previous?.version ?? null,
    change_ref: config.change_ref, reason: config.reason, lane: lane ? `${lane.kind} ${lane.product} ${lane.base_commit.slice(0, 7)}->${lane.commit.slice(0, 7)}` : 'full',
    ...fields, seconds: Math.round((Date.now() - started) / 1000) }) + '\n', { mode: 0o600 });
  // D-223: before anything changes, a base backup if the latest is over a day old, then a named restore point in the
  // archived WAL: deploy/restore.sh <base> name:<point> <folder> brings the whole server back to this moment.
  const backup = (...args: string[]) => execFileSync(path.join(ROOT, 'deploy/backup.sh'), args, { encoding: 'utf8', env: { ...process.env, MEDHANTA_STATE: STATE } }).trim();
  const point = `rel-${config.version}-${new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)}Z`;
  let safety: Record<string, unknown>;
  try {
    const base = backup('base-if-old', '24'), mark = backup('point', point);
    console.log(`${base}\n${mark}`);
    safety = { base: base.match(/base backup (\S+)/)?.[1] ?? null, restore_point: point, lsn: mark.match(/ at (\S+)/)?.[1] ?? null };
  } catch (e) {
    record({ result: `refused: no restore point (${(e as Error).message.split('\n')[0]})` });
    throw e;
  }
  try {
    if (lane) await applyLane(config, secrets!, lane, docker, previous);
    else await applyConfig(config, secrets!, docker, previous);
  } catch (e) {
    record({ ...safety, result: `failed: ${(e as Error).message}` });
    throw e;
  }
  copyFileSync(configFile, appliedFile);
  record({ ...safety, result: 'applied' });
  console.log(`applied ${config.customer} ${config.version} (${config.change_ref})${lane ? `, fast lane: ${lane.kind} ${lane.product}` : ''}; restore point ${point}`);
}
