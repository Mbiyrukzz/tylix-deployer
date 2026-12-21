/**
 * "A staging copy or preview changed" signal, for the live "sitecopies"
 * channel (SiteCopiesChannel) and the preview sweep (Previews.sync).
 *
 * notify(siteId, liveId) publishes on the app's store (database or Redis,
 * shared by every process): the copy job runs in the queue worker, the
 * webhook in the web process and the channel in the channel worker. The
 * message carries ids only, never data: listeners read what they need.
 *
 * A copy's log grows line by line, so notify() sends at most one message per
 * site every THROTTLE_MS, plus one at the end of a burst (nothing is lost:
 * listeners re-read the whole state).
 *
 * Must stay light: no models, so anything can import it.
 */

import { getStore } from "@tylix/core";

export const COPY_TOPIC = "flux.copies";
const THROTTLE_MS = 1_000;

interface Pending {
    last: number;
    timer: ReturnType<typeof setTimeout> | undefined;
    live: number;
}
const pending = new Map<number, Pending>();

async function publish(siteId: number, liveId: number): Promise<void> {
    try {
        await getStore().publish(COPY_TOPIC, { s: siteId, l: liveId });
    } catch (error) {
        console.error("[copy-events] notify failed:", error instanceof Error ? error.message : error);
    }
}

export const CopyEvents = {
    /** `siteId` changed (a copy, a preview, or a live site's list of them); `liveId` is the live site, if known. Never throws. */
    notify(siteId: number, liveId = 0): void {
        const id = Number(siteId);
        if (!(id > 0)) return;
        const p = pending.get(id) ?? { last: 0, timer: undefined, live: 0 };
        p.live = Number(liveId) || p.live;
        pending.set(id, p);
        const wait = p.last + THROTTLE_MS - Date.now();
        if (wait <= 0) {
            p.last = Date.now();
            void publish(id, p.live);
            return;
        }
        if (p.timer) return; // the trailing message is already planned
        p.timer = setTimeout(() => {
            p.timer = undefined;
            p.last = Date.now();
            pending.delete(id);
            void publish(id, p.live);
        }, wait);
        p.timer.unref?.();
    },

    /** Calls `listener(siteId, liveId)` for every notify in any process. Returns the store's unsubscribe, if any. */
    async onNotify(listener: (siteId: number, liveId: number) => void): Promise<unknown> {
        return getStore().subscribe(COPY_TOPIC, (message: unknown) => {
            const m = message as { s?: unknown; l?: unknown } | null;
            const siteId = Number(m?.s);
            if (siteId > 0) listener(siteId, Number(m?.l) || 0);
        });
    },
};
