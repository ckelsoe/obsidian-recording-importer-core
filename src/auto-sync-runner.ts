// -----------------------------------------------------------------------------
// auto-sync-runner.ts
//
// The auto-sync TICK: page the edit-time-descending list, collect the new and
// changed candidates, then hand them to the caller's importer. Orchestration
// only, with every I/O concern injected, so the paging / watermark / cap logic
// is unit-testable with fake deps and no Obsidian or network. The pure
// per-recording classification lives in auto-sync.ts; the writer/attachment/
// network plumbing lives in each plugin's main.ts.
//
// The watermark. A tick returns `watermarkMs`, the caller saves it and passes it
// back next time. Every recording edited before it has been seen by an earlier
// tick, so a normal tick reads only the recordings at or above it (a recording
// listed later with the same edit time is not missed) and imports
// every new one there, however many pages that takes. The watermark moves up
// only past recordings that are in the vault (or ignored, blocked or trashed),
// never past one still waiting to import, so a capped or failed import is picked
// up again by the next tick instead of being stranded.
//
// A caller that keeps no watermark omits `watermarkMs`: every tick then imports
// each new or changed recording on the pages it reads, up to maxPagesPerTick.
//
// Older missing recordings. A recording at or below the watermark that is not in
// the vault (time away while auto-sync was paused, a deleted note, an older
// plugin version that stopped too early) is only found by a full scan. A full
// scan counts them in `olderMissing`; it imports them only when the caller says
// so (`importOlder`), because a user may have left them out on purpose.
// -----------------------------------------------------------------------------

import type { RecordingId, Recording } from './recording-model';
import type { ImportedIndex } from './vault-index';
import { selectAutoSyncCandidates } from './auto-sync';
import type { SourceFilter } from './import-core';

export interface AutoSyncTickDeps {
	/** One page of the list, edit-time descending (sort_by=edit_time). */
	listPage(skip: number, limit: number): Promise<readonly Recording[]>;
	/** Fresh vault index (id + stable-key fallback) for this tick. */
	buildIndex(): ImportedIndex;
	/**
	 * Import the selected recordings. `newRecs` are created (skip-for-new),
	 * `changedRecs` overwrite the matched note. Returns how many of each landed.
	 */
	importCandidates(
		newRecs: readonly Recording[],
		changedRecs: readonly Recording[],
	): Promise<{ imported: number; updated: number }>;
	readonly pageSize: number;
	/** Max candidates to import in one tick (bounds a large backlog). */
	readonly maxImportsPerTick: number;
	/** Max pages to scan in one tick (bounds a full scan of a huge account). */
	readonly maxPagesPerTick: number;
	/**
	 * Recording ids the user permanently ignored. Excluded from candidate
	 * selection so auto-sync never pulls them. Omitted -> nothing ignored.
	 */
	readonly ignoredIds?: ReadonlySet<RecordingId>;
	/**
	 * Recording-source filter (issue #110). A recording from a blocked source is
	 * skipped exactly like an ignored one. Rebuilt from settings each tick so a
	 * change takes effect on the next run. Omitted -> nothing filtered.
	 */
	readonly sourceFilter?: SourceFilter;
	/**
	 * The previous tick's `watermarkMs`, or null before the first one: the
	 * newest version marker in the vault then stands in, and a vault with none
	 * treats every listed recording as older. Omitted: the caller keeps no
	 * watermark (see the header). The watermark needs `versionMs` on listed
	 * recordings; one without it is imported whenever a scan reads it.
	 */
	readonly watermarkMs?: number | null;
	/** Read the whole list, not just above the watermark, to count older missing recordings. */
	readonly fullScan?: boolean;
	/** Import the older missing recordings a full scan finds, after the newer ones. */
	readonly importOlder?: boolean;
	log?(message: string, payload?: unknown): void;
}

export interface AutoSyncTickResult {
	readonly imported: number;
	readonly updated: number;
	readonly pagesScanned: number;
	/** More candidates than `maxImportsPerTick`; the rest wait for a later tick. */
	readonly cappedByImports: boolean;
	readonly cappedByPages: boolean;
	/**
	 * Older recordings missing from the vault that this tick found and did not
	 * import. Always 0 without `fullScan`.
	 */
	readonly olderMissing: number;
	/** Save this and pass it back as `watermarkMs` on the next tick. */
	readonly watermarkMs: number | undefined;
	/**
	 * Open work the watermark cannot place (a recording with no listed version,
	 * or a changed one at or below the watermark) may sit past where a normal
	 * tick reads: run the next tick as a full scan.
	 */
	readonly rescan: boolean;
}

interface Candidate {
	readonly recording: Recording;
	readonly kind: 'new' | 'changed';
}

/** The highest version marker stored on any note: the first watermark. */
function newestStoredVersion(index: ImportedIndex): number | undefined {
	let newest: number | undefined;
	for (const record of index.byId.values()) {
		const v = record.versionMs;
		if (v !== undefined && (newest === undefined || v > newest)) {
			newest = v;
		}
	}
	return newest;
}

/**
 * Run one tick. Never throws for a benign empty result; propagates a thrown
 * listPage/importCandidates error to the caller so the scheduler's state
 * machine can classify it (auth pause vs transient).
 */
export async function runAutoSyncTick(
	deps: AutoSyncTickDeps,
): Promise<AutoSyncTickResult> {
	const index = deps.buildIndex();
	const tracked = deps.watermarkMs !== undefined;
	const start = tracked
		? (deps.watermarkMs ?? newestStoredVersion(index))
		: undefined;
	// "Above" includes equal: one listed later with the same edit time is unseen.
	const isAbove = (r: Recording): boolean =>
		start !== undefined &&
		r.versionMs !== undefined &&
		r.versionMs >= start;
	const unversioned = (c: Candidate): boolean =>
		c.recording.versionMs === undefined;
	const fullScan = deps.fullScan === true;
	// Imported now, whatever the setting, newest first: new or changed
	// recordings above the watermark; any with no listed version, which cannot be
	// placed against it; and every changed one a scan meets, since an update to a
	// note the user already has is never a choice to ask about.
	const fresh: Candidate[] = [];
	// New recordings at or below the watermark (full scan only).
	const older: Recording[] = [];
	// Lowest version above the watermark that is not settled yet (a candidate or
	// a recording still processing). The watermark must stay below it.
	let lowestOpen: number | undefined;
	let newest: number | undefined;
	let skip = 0;
	let pagesScanned = 0;
	let cappedByPages = false;
	let passedWatermark = false;
	// While a tick sees work the watermark cannot sit below (a candidate or
	// processing recording with no listed version, a changed one below the
	// watermark, or one below it still processing that has a note to update),
	// the watermark holds, so the next tick reads as far again.
	// shortcut: a note whose recording stays processing for good keeps every
	// tick a full scan; add a retry limit if a service leaves recordings stuck.
	let unplacedOpen = false;

	while (true) {
		if (pagesScanned >= deps.maxPagesPerTick) {
			cappedByPages = true;
			break;
		}
		const page = await deps.listPage(skip, deps.pageSize);
		pagesScanned += 1;
		if (page.length === 0) {
			// The end of the list: everything was read.
			passedWatermark = true;
			break;
		}
		for (const r of page) {
			if (
				r.versionMs !== undefined &&
				(newest === undefined || r.versionMs > newest)
			) {
				newest = r.versionMs;
			}
		}
		const { candidates, pending } = selectAutoSyncCandidates(
			page,
			index,
			deps.ignoredIds,
			deps.sourceFilter,
		);
		for (const c of candidates) {
			if (
				!tracked ||
				isAbove(c.recording) ||
				unversioned(c) ||
				c.kind === 'changed'
			) {
				fresh.push(c);
			} else if (fullScan) {
				older.push(c.recording);
			}
		}
		unplacedOpen ||=
			candidates.some(
				(c) =>
					unversioned(c) ||
					(c.kind === 'changed' && !isAbove(c.recording)),
			) ||
			pending.some(
				(r) =>
					r.versionMs === undefined ||
					(!isAbove(r) && index.byId.has(r.id)),
			);
		for (const r of [...candidates.map((c) => c.recording), ...pending]) {
			const v = r.versionMs;
			if (
				isAbove(r) &&
				v !== undefined &&
				(lowestOpen === undefined || v < lowestOpen)
			) {
				lowestOpen = v;
			}
		}
		// shortcut: assumes version_ms follows the edit-time sort; a page that
		// reaches below the watermark ends the fresh region. A row with no listed
		// version cannot be placed, so a page holding one never ends the scan.
		if (
			tracked &&
			page.some((r) => r.versionMs !== undefined && !isAbove(r)) &&
			!page.some((r) => r.versionMs === undefined)
		) {
			passedWatermark = true;
			if (!fullScan) break;
		}
		// A short page means the remote has no more rows to offer.
		if (page.length < deps.pageSize) {
			passedWatermark = true;
			break;
		}
		skip += page.length;
	}

	const queue: Candidate[] = deps.importOlder
		? [
				...fresh,
				...older.map((recording) => ({
					recording,
					kind: 'new' as const,
				})),
			]
		: fresh;
	const take = queue.slice(0, Math.max(0, deps.maxImportsPerTick));
	const cappedByImports = queue.length > take.length;
	const freshTaken = take.slice(0, fresh.length);
	const olderTaken = take.length - freshTaken.length;
	// Count an older recording as landed only from the notes actually written,
	// assuming the newer ones (imported first) landed before it: a failure then
	// overstates what is missing, and the next full scan recounts.
	const olderMissingAfter = (imported: number): number =>
		older.length -
		Math.min(
			olderTaken,
			Math.max(
				0,
				imported - freshTaken.filter((c) => c.kind === 'new').length,
			),
		);

	// Move the watermark only once everything above the old one was read: to the
	// newest listed version when nothing is open, else to just below the lowest
	// open one. Never down.
	// The first watermark is set on the first tick whatever else is open: just
	// above the newest recording listed now (page 1 holds it), so everything
	// listed now counts as older and anything newer is new. With no version
	// listed at all, every versioned recording that appears later is new.
	// Work it cannot place is reported as `rescan`, so the caller's next tick is
	// a full scan that reaches it wherever it sits.
	let watermarkMs = start;
	if (tracked) {
		if (start === undefined) {
			watermarkMs = newest === undefined ? 0 : newest + 1;
		} else if (passedWatermark && !unplacedOpen && newest !== undefined) {
			const target = lowestOpen === undefined ? newest : lowestOpen - 1;
			watermarkMs = Math.max(start, target);
		}
	}

	const rescan = tracked && unplacedOpen;

	deps.log?.('auto-sync candidates selected', {
		freshCount: fresh.length,
		olderCount: older.length,
		taking: take.length,
		pagesScanned,
		fullScan,
		cappedByImports,
		cappedByPages,
		watermarkMs,
		rescan,
	});

	if (take.length === 0) {
		return {
			imported: 0,
			updated: 0,
			pagesScanned,
			cappedByImports,
			cappedByPages,
			olderMissing: older.length,
			watermarkMs,
			rescan,
		};
	}

	const { imported, updated } = await deps.importCandidates(
		take.filter((c) => c.kind === 'new').map((c) => c.recording),
		take.filter((c) => c.kind === 'changed').map((c) => c.recording),
	);
	return {
		imported,
		updated,
		pagesScanned,
		cappedByImports,
		cappedByPages,
		olderMissing: olderMissingAfter(imported),
		watermarkMs,
		rescan,
	};
}
