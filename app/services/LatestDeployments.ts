/**
 * The latest deployment of many sites in one query, for lists (the sites
 * overview, the Previews page) that used to ask once per site.
 *
 *   SELECT ... FROM deployments d
 *   JOIN (SELECT site_id, MAX(id) AS id FROM deployments
 *         WHERE site_id IN (...) GROUP BY site_id) m ON m.id = d.id
 *
 * Plain SQL that MySQL, MariaDB, PostgreSQL and SQLite all run, and that the
 * (site_id) index answers. On an adapter without SQL (or if it fails) it
 * falls back to one query per site, so a list never breaks over it.
 */

import { Deployment } from "../models/Deployment.js";

const COLUMN = /^[a-z_]+$/;
const CHUNK = 500;

type Row = Record<string, unknown> & { id: number; site_id: number };

async function onePerSite(siteIds: number[], columns: string[]): Promise<Map<number, Row>> {
    const out = new Map<number, Row>();
    const rows = await Promise.all(
        siteIds.map((id) =>
            (Deployment.query().select(...columns, "site_id").where("site_id", id).orderBy("id", "DESC").first() as Promise<Row | null>).catch(() => null),
        ),
    );
    rows.forEach((r) => r && out.set(Number(r.site_id), r));
    return out;
}

/** site id -> its newest deployment (only the columns asked for, plus id and site_id). */
export async function latestDeployments(siteIds: number[], columns: string[]): Promise<Map<number, Row>> {
    const ids = [...new Set(siteIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
    const cols = [...new Set(["id", "site_id", ...columns])];
    if (ids.length === 0) return new Map();
    if (cols.some((c) => !COLUMN.test(c))) throw new Error("Bad column name.");

    const db = Deployment.getAdapter() as { all?: (sql: string, params: unknown[]) => Promise<Row[]> };
    if (typeof db.all !== "function") return onePerSite(ids, cols);

    try {
        const out = new Map<number, Row>();
        for (let i = 0; i < ids.length; i += CHUNK) {
            const part = ids.slice(i, i + CHUNK);
            const marks = part.map(() => "?").join(", ");
            const sql =
                `SELECT ${cols.map((c) => `d.${c}`).join(", ")} FROM deployments d ` +
                `JOIN (SELECT site_id, MAX(id) AS id FROM deployments WHERE site_id IN (${marks}) GROUP BY site_id) m ON m.id = d.id`;
            for (const row of await db.all(sql, part)) out.set(Number(row.site_id), row);
        }
        return out;
    } catch (err) {
        console.warn("[deployments] grouped read failed, reading one site at a time:", err instanceof Error ? err.message : err);
        return onePerSite(ids, cols);
    }
}
