// Date shim for an install on a moved clock (customer config "simulation_clock: true", deploy/compose.simulation.yml).
// Loaded before the app with NODE_OPTIONS=--require=/sim-clock/sim-clock.cjs. new Date(), Date() and Date.now() give
// real time + the offset in /sim-clock/offset (one line: a sign and whole seconds, simulated minus real). The file is
// read again whenever it changes (deploy/sim-clock.sh replaces it with a rename), so a jump applies at the next call.
// Only Date moves: timers, performance.now(), TLS certificate checks and Intl's default "now" keep the real clock.
// Plain CommonJS with no dependencies: it runs in every product image (glibc or musl).
'use strict';
if (process.env.MEDHANTA_SIMULATED !== '1') {
  process.stderr.write('sim-clock: refused: MEDHANTA_SIMULATED=1 is not set (only an install on a simulated clock loads this)\n');
  process.exit(78);
}
const fs = require('node:fs');
const FILE = process.env.MEDHANTA_CLOCK_FILE || '/sim-clock/offset';
const Real = Date;

let off = 0, seen = '';
function read() {
  const t = fs.readFileSync(FILE, 'utf8').trim();
  if (!/^[+-]\d+$/.test(t)) throw new Error(`sim-clock: ${FILE} must hold a sign and whole seconds (e.g. -108000000), not "${t.slice(0, 40)}"`);
  return Number(t) * 1000;
}
// Fails at start when the file is missing, unreadable (P-11: e.g. mode 0600 for another user) or wrong: never run on the
// real clock by mistake. Once running, a file that cannot be read keeps the last simulated offset (offset() below).
try {
  off = read();
  seen = key(fs.statSync(FILE));
} catch (e) {
  process.stderr.write(`sim-clock: refused to start: cannot use ${FILE} (${e && e.message}). This install runs on a simulated clock ` +
    'and must never fall back to the real time: fix the clock folder (the offset must be readable, mode 0644).\n');
  process.exit(78);
}
function key(s) { return `${s.ino}:${s.mtimeMs}:${s.size}`; }
function offset() {
  try {
    const k = key(fs.statSync(FILE));
    if (k !== seen) { off = read(); seen = k; }
  } catch { /* the file is being replaced or briefly wrong: keep the last offset */ }
  return off;
}

// A function (not a subclass), so every Date, also those made by Node itself or another realm, is still instanceof Date.
function SimDate(...args) {
  if (!new.target) return new Real(Real.now() + offset()).toString();   // Date() called without new: a string
  return Reflect.construct(Real, args.length ? args : [Real.now() + offset()], new.target);
}
for (const k of Object.getOwnPropertyNames(Real)) {
  if (k !== 'prototype' && k !== 'now') Object.defineProperty(SimDate, k, Object.getOwnPropertyDescriptor(Real, k));
}
SimDate.prototype = Real.prototype;
SimDate.now = function now() { return Real.now() + offset(); };
Object.defineProperty(Real.prototype, 'constructor', { value: SimDate, writable: true, configurable: true });
globalThis.Date = SimDate;
