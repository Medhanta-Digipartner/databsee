// D-268 Import from paper: the host's paper AI bridge reaches only the products a config lists in "paper_ai".
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { composeFileList, PAPER_AI, paperAiCompose, paperAiEnv, paperAiTokenDir, productEnv } from '../deploy/apply.js';
import { checkConfig, PAPER_AI_PRODUCTS, ROOT, type Secrets } from '../deploy/config.js';

const base = {
  customer: 'demo', version: '1.28.108', domain: 'demo.example', offline: true, security_contact: 'security@demo.example',
  backup: { path: 'medhanta-backups/demo' }, change_ref: 'CC-P1', reason: 'paper AI test', proxy: 'external', db_port: 5440,
  licences: ['logbook', 'truebatch', 'truebatch_packing', 'qms', 'deviations'],
};
const plantRaw = { ...base, customer: 'plant', instance: 'plant', domain: 'plant.1-2-3-4.sslip.io', db_port: 5441, simulation_clock: true,
  paper_ai: { products: ['logbook', 'truebatch', 'qms'], token: true } };
const plant = checkConfig(plantRaw).config;
const main = checkConfig({ ...base, paper_ai: { products: ['qms'] } }).config;
const off = checkConfig(base).config;
const secrets = { logins: {}, oidc: { jwks: { keys: [{}] }, cookie_keys: ['x'.repeat(16)], clients: {} }, env: {}, backup: { type: 'drive' } } as unknown as Secrets;
const rel = (files: string[]) => files.map((f) => path.relative(ROOT, f));

describe('D-268 the paper AI bridge (config "paper_ai")', () => {
  it('D-268 only products whose image has Import from paper, licensed, each once; off by default', () => {
    expect(PAPER_AI_PRODUCTS).toEqual(['logbook', 'truebatch', 'qms']);   // TrueBatch Tablets only so far
    expect(off.paper_ai).toBeUndefined();
    expect(main.paper_ai).toEqual({ products: ['qms'], token: false });
    expect(() => checkConfig({ ...base, paper_ai: { products: ['truebatch_packing'] } })).toThrow(/paper_ai: truebatch_packing has no Import from paper/);
    expect(() => checkConfig({ ...base, paper_ai: { products: ['deviations'] } })).toThrow(/has no Import from paper/);
    expect(() => checkConfig({ ...base, licences: ['logbook'], paper_ai: { products: ['qms'] } })).toThrow(/paper_ai: qms is not licensed/);
    expect(() => checkConfig({ ...base, paper_ai: { products: ['qms', 'qms'] } })).toThrow(/paper_ai: qms is listed twice/);
    expect(() => checkConfig({ ...base, paper_ai: { products: [] } })).toThrow();
    expect(() => checkConfig({ ...base, paper_ai: { products: ['qms'], token_file: '/x' } })).toThrow();   // strict: no other keys (no secrets)
  });

  it('D-268 PAPER_AI_URL (and with "token" PAPER_AI_TOKEN_FILE) only in the listed products\' settings; the config wins over the secrets', () => {
    expect(paperAiEnv(plant, 'logbook')).toEqual({ PAPER_AI_URL: 'unix:/run/paper-ai/ai.sock', PAPER_AI_TOKEN_FILE: '/run/paper-ai-token/token' });
    expect(paperAiEnv(main, 'qms')).toEqual({ PAPER_AI_URL: PAPER_AI.url });
    expect(paperAiEnv(main, 'logbook')).toEqual({});
    expect(paperAiEnv(off, 'qms')).toEqual({});
    expect(productEnv(plant, secrets, 'truebatch').PAPER_AI_URL).toBe('unix:/run/paper-ai/ai.sock');
    expect(productEnv(plant, secrets, 'truebatch_packing')).not.toHaveProperty('PAPER_AI_URL');
    expect(productEnv(plant, secrets, 'deviations')).not.toHaveProperty('PAPER_AI_URL');
    const withEnv = { ...secrets, env: { qms: { PAPER_AI_URL: 'unix:/elsewhere.sock' } } } as Secrets;
    expect(productEnv(main, withEnv, 'qms').PAPER_AI_URL).toBe(PAPER_AI.url);
  });

  it('D-268 the socket folder and this install\'s token folder (read-only) are mounted into the listed containers only, as CLEAR\'s (D-205, D-207)', () => {
    expect(rel(composeFileList(off))).not.toContain('deploy/compose.paper-ai.yml');
    expect(rel(composeFileList(main))).toEqual(['deploy/compose.yml', 'deploy/compose.external.yml', 'deploy/compose.paper-ai.yml']);
    expect(rel(composeFileList(plant)).at(-1)).toBe('deploy/compose.paper-ai.yml');
    expect(paperAiTokenDir(plant)).toBe('/etc/paper-ai/instances/medhanta-plant');
    expect(paperAiTokenDir(main)).toBe('/etc/paper-ai/instances/medhanta');
    const services = YAML.parse(paperAiCompose(plant)).services as Record<string, { volumes: string[] }>;
    expect(Object.keys(services)).toEqual(['logbook', 'truebatch', 'qms']);
    for (const s of Object.values(services))
      expect(s.volumes).toEqual(['/run/paper-ai:/run/paper-ai', '/etc/paper-ai/instances/medhanta-plant:/run/paper-ai-token:ro']);
    const mainServices = YAML.parse(paperAiCompose(main)).services as Record<string, { volumes: string[] }>;
    expect(mainServices).toEqual({ qms: { volumes: ['/run/paper-ai:/run/paper-ai'] } });   // no token: no token folder
    // Every listed product is a service of the base compose file; the file is written by apply, never committed.
    const composeServices = Object.keys(YAML.parse(readFileSync(path.join(ROOT, 'deploy/compose.yml'), 'utf8'), { merge: true }).services);
    for (const p of PAPER_AI_PRODUCTS) expect(composeServices).toContain(p);
    expect(readFileSync(path.join(ROOT, '.gitignore'), 'utf8')).toContain('deploy/compose.paper-ai.yml');
  });
});
