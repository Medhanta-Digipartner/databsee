import { useCallback, useState, type FormEvent, type ReactNode } from 'react';
import { plantTime } from '../time.js';

/** An in-app link (keyboard-usable, real link role). */
export function Link({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return <a href="#" onClick={(e) => { e.preventDefault(); onClick(); }}>{children}</a>;
}

/** Every date and time on the core screens, in plant time: "17 Nov 2026, 22:57 IST", always with the year. */
export const when = (t: string | null | undefined) => plantTime(t);
export const form = (e: FormEvent<HTMLFormElement>) => Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;

/** Runs an action and shows its error under the form. */
export function useAction() {
  const [error, setError] = useState('');
  const run = useCallback(async (f: () => Promise<void>) => {
    setError('');
    try { await f(); } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
  }, []);
  return { error, run, Error: () => (error ? <p className="error" role="alert">{error}</p> : null) };
}


/** D-178 (CO-5): long lists show 25 rows, then "Show more"; one search box filters them (all words, any column). */
export const PAGE = 25;
export function usePaged<T>(items: T[], text: (item: T) => string, label = 'Search') {
  const [q, setQ] = useState('');
  const [n, setN] = useState(PAGE);
  const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hits = words.length ? items.filter((i) => { const t = text(i).toLowerCase(); return words.every((w) => t.includes(w)); }) : items;
  const search = (
    <label className="search">{label}<input type="search" value={q} onChange={(e) => { setQ(e.target.value); setN(PAGE); }} /></label>
  );
  const more = (
    <p className="row muted">
      {hits.length === 0 ? (words.length ? 'Nothing matches the search.' : 'None yet.') : `Showing ${Math.min(n, hits.length)} of ${hits.length}`}
      {hits.length > n && <button type="button" className="plain" onClick={() => setN(n + PAGE)}>Show more</button>}
    </p>
  );
  /** Shows one thing found by its words (e.g. the item just added, which may be past the first rows). */
  const find = (text: string) => { setQ(text); setN(PAGE); };
  return { shown: hits.slice(0, n), search, more, find };
}
