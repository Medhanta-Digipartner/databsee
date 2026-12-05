// A simulated demo plant (plant step 2): the platform sets MEDHANTA_SIMULATED=1 only together with the simulation clock,
// which it allows only for a demo or plant test install. Every screen then says the data is simulated, the sign-in
// pages too; nothing else changes.
export const SIM_TEXT = 'Simulated demo data · fictional plant';
export const isSimulated = (env: NodeJS.ProcessEnv = process.env) => env.MEDHANTA_SIMULATED === '1';
/** The bar on core's server-rendered pages (sign-in, sign-out); '' when not simulated. */
export const simBarHtml = (on: boolean) => on
  ? `<div class="sim-banner" role="note" style="background:#7a4a0c;color:#fff;text-align:center;font-weight:700;letter-spacing:.04em;padding:4px 16px;font-size:.9rem">${SIM_TEXT}</div>`
  : '';
