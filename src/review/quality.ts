/**
 * Quality trend from the orchestrator's review samples (Davide, 25 Nov 2026): per week and per bot, how many sampled
 * items were correct, minor issues or wrong, and which error categories recur. Shows whether corrections and Traps
 * actually reduce the same mistakes over time.
 */
import type { Hub } from "../core/hub.js";

export interface QualityRow {
  week: string; agent: string; samples: number; correct: number; minor: number; wrong: number; fixed: number;
  error_rate: number; categories: Record<string, number>;
}

/** Weeks start on Monday (date of that Monday). Samples without an agent are grouped under "(unknown)". */
export async function qualityByWeek(hub: Hub, weeks = 8): Promise<QualityRow[]> {
  const rows = await hub.db.query<any>(
    `SELECT to_char(date_trunc('week', r.run_at), 'YYYY-MM-DD') AS week,
            coalesce(nullif(s->>'agent', ''), '(unknown)') AS agent,
            count(*)::int AS samples,
            count(*) FILTER (WHERE s->>'verdict' = 'correct')::int AS correct,
            count(*) FILTER (WHERE s->>'verdict' = 'minor_issue')::int AS minor,
            count(*) FILTER (WHERE s->>'verdict' = 'wrong')::int AS wrong,
            count(*) FILTER (WHERE s->>'fixed' = 'true')::int AS fixed
     FROM reviews r, jsonb_array_elements(r.samples) s
     WHERE r.run_at > now() - make_interval(weeks => $1::int)
     GROUP BY 1, 2 ORDER BY 1 DESC, 2`, [weeks]);
  // Error categories per week and bot.
  const cats = await hub.db.query<any>(
    `SELECT to_char(date_trunc('week', r.run_at), 'YYYY-MM-DD') AS week, coalesce(nullif(s->>'agent', ''), '(unknown)') AS agent,
            s->>'category' AS category, count(*)::int AS n
     FROM reviews r, jsonb_array_elements(r.samples) s
     WHERE r.run_at > now() - make_interval(weeks => $1::int) AND coalesce(s->>'category', '') <> '' AND s->>'verdict' <> 'correct'
     GROUP BY 1, 2, 3`, [weeks]);
  return rows.map((r) => {
    const categories: Record<string, number> = {};
    for (const c of cats) if (c.week === r.week && c.agent === r.agent) categories[c.category] = c.n;
    return { week: r.week, agent: r.agent, samples: r.samples, correct: r.correct, minor: r.minor, wrong: r.wrong, fixed: r.fixed,
      error_rate: r.samples ? Math.round(((r.minor + r.wrong) / r.samples) * 1000) / 10 : 0, categories };
  });
}

/** One line per week for the whole fleet. */
export function weeklyTotals(rows: QualityRow[]) {
  const by = new Map<string, QualityRow>();
  for (const r of rows) {
    const t = by.get(r.week) ?? { week: r.week, agent: "all", samples: 0, correct: 0, minor: 0, wrong: 0, fixed: 0, error_rate: 0, categories: {} };
    t.samples += r.samples; t.correct += r.correct; t.minor += r.minor; t.wrong += r.wrong; t.fixed += r.fixed;
    for (const [k, v] of Object.entries(r.categories)) t.categories[k] = (t.categories[k] ?? 0) + v;
    by.set(r.week, t);
  }
  return [...by.values()].map((t) => ({ ...t, error_rate: t.samples ? Math.round(((t.minor + t.wrong) / t.samples) * 1000) / 10 : 0 }))
    .sort((a, b) => b.week.localeCompare(a.week));
}
