import type { RecordingId, Recording } from '../src/recording-model';
import type { ImportedIndex, ImportedRecord } from '../src/vault-index';
import { TEST_PROFILE } from './helpers/test-profile';
import {
	runAutoSyncTick,
	type AutoSyncTickDeps,
} from '../src/auto-sync-runner';
import { asyncResult } from './helpers/async-result';
import { at } from './helpers/checked';

function emptyIndex(): ImportedIndex {
	return {
		byId: new Map(),
		byInstant: new Map(),
		byDay: new Map(),
		canonicalId: TEST_PROFILE.canonicalId,
	};
}

function rec(id: string, versionMs: number): Recording {
	return {
		id: id as RecordingId,
		title: `t-${id}`,
		createdAt: new Date('2026-06-01T00:00:00Z'),
		endsAt: new Date('2026-06-01T00:01:00Z'),
		durationSeconds: 60,
		captureOffsetMinutes: null,
		transcriptAvailable: true,
		summaryAvailable: true,
		isTrashed: false,
		versionMs,
	};
}

function idx(
	entries: ReadonlyArray<readonly [string, number | undefined]>,
): ImportedIndex {
	const byId = new Map<RecordingId, ImportedRecord>(
		entries.map(([id, v]) => [
			id as RecordingId,
			{ path: `Plaud/${id}.md`, versionMs: v, recordingId: id },
		]),
	);
	return {
		byId,
		byInstant: new Map(),
		byDay: new Map(),
		canonicalId: TEST_PROFILE.canonicalId,
	};
}

function deps(
	over: Partial<AutoSyncTickDeps> & { pages: readonly Recording[][] } & {
		index?: ImportedIndex;
	},
): {
	deps: AutoSyncTickDeps;
	importCalls: Array<{ newIds: string[]; changedIds: string[] }>;
	listSkips: number[];
} {
	const importCalls: Array<{ newIds: string[]; changedIds: string[] }> = [];
	const listSkips: number[] = [];
	const pages = over.pages;
	const d: AutoSyncTickDeps = {
		pageSize: over.pageSize ?? 10,
		maxImportsPerTick: over.maxImportsPerTick ?? 100,
		maxPagesPerTick: over.maxPagesPerTick ?? 10,
		ignoredIds: over.ignoredIds,
		// Watermark tracking unless a test opts out with watermarkMs: undefined.
		watermarkMs: 'watermarkMs' in over ? over.watermarkMs : null,
		fullScan: over.fullScan,
		importOlder: over.importOlder,
		listPage: (skip) =>
			asyncResult(() => {
				listSkips.push(skip);
				const pageIndex = Math.floor(skip / (over.pageSize ?? 10));
				return pages[pageIndex] ?? [];
			}),
		buildIndex: () => over.index ?? emptyIndex(),
		importCandidates: (newRecs, changedRecs) =>
			asyncResult(() => {
				importCalls.push({
					newIds: newRecs.map((r) => r.id),
					changedIds: changedRecs.map((r) => r.id),
				});
				return {
					imported: newRecs.length,
					updated: changedRecs.length,
				};
			}),
	};
	return { deps: d, importCalls, listSkips };
}

describe('runAutoSyncTick', () => {
	it('imports new and changed recordings above the watermark and leaves older ones', async () => {
		const index = idx([
			['synced', 500],
			['changed', 100],
		]);
		const { deps: d, importCalls } = deps({
			index,
			watermarkMs: 500,
			pages: [
				[
					rec('new1', 900),
					rec('changed', 800), // listed 800 > stored 100
					rec('synced', 500),
					rec('old-missing', 300), // at or below the watermark
				],
			],
		});
		const result = await runAutoSyncTick(d);
		expect(importCalls).toEqual([
			{ newIds: ['new1'], changedIds: ['changed'] },
		]);
		expect(result.imported).toBe(1);
		expect(result.updated).toBe(1);
		expect(result.olderMissing).toBe(0); // only a full scan counts them
		// Both imports are still open, so the watermark stays below 800.
		expect(result.watermarkMs).toBe(799);
	});

	it('reads every page above the watermark and stops at the first page with none', async () => {
		const index = idx([
			['s2', 2],
			['s1', 1],
		]);
		const {
			deps: d,
			listSkips,
			importCalls,
		} = deps({
			index,
			pageSize: 2,
			watermarkMs: 2,
			pages: [
				[rec('n7', 7), rec('n6', 6)],
				[rec('n5', 5), rec('n4', 4)],
				[rec('n3', 3), rec('s2', 2)],
				[rec('s1', 1), rec('gone', 0)], // nothing above 2 -> stop here
				[rec('never-loaded', -1)],
			],
		});
		await runAutoSyncTick(d);
		expect(listSkips).toEqual([0, 2, 4, 6]);
		expect(at(importCalls, 0).newIds).toEqual([
			'n7',
			'n6',
			'n5',
			'n4',
			'n3',
		]);
	});

	it('fills a backlog larger than one run over several ticks (no stranded recordings)', async () => {
		// Regression: 60 new recordings above 20 already in the vault, with the
		// Plaud plugin's caps. The old frontier rule imported the newest 25, then
		// stopped for good at the first page of already-imported notes.
		const all = Array.from({ length: 80 }, (_, i) =>
			rec(`r${80 - i}`, 80 - i),
		);
		const byId = new Map<RecordingId, ImportedRecord>();
		for (let n = 1; n <= 20; n++) {
			byId.set(`r${n}` as RecordingId, {
				path: `P/r${n}.md`,
				versionMs: n,
				recordingId: `r${n}`,
			});
		}
		const index: ImportedIndex = {
			byId,
			byInstant: new Map(),
			byDay: new Map(),
			canonicalId: TEST_PROFILE.canonicalId,
		};
		let watermarkMs: number | null = null;
		const perTick: number[] = [];
		for (let tick = 0; tick < 5; tick++) {
			const result = await runAutoSyncTick({
				pageSize: 10,
				maxImportsPerTick: 25,
				maxPagesPerTick: 100,
				watermarkMs,
				listPage: (skip, limit) =>
					asyncResult(() => all.slice(skip, skip + limit)),
				buildIndex: () => index,
				importCandidates: (newRecs) =>
					asyncResult(() => {
						for (const r of newRecs) {
							byId.set(r.id, {
								path: `P/${r.id}.md`,
								versionMs: r.versionMs,
								recordingId: r.id,
							});
						}
						return { imported: newRecs.length, updated: 0 };
					}),
			});
			watermarkMs = result.watermarkMs ?? null;
			perTick.push(result.imported);
		}
		expect(perTick).toEqual([25, 25, 10, 0, 0]);
		expect(byId.size).toBe(80);
		// Caught up: the watermark reaches the newest recording.
		expect(watermarkMs).toBe(80);
	});

	it('caps by maxImportsPerTick, newest first, and keeps the watermark below the rest', async () => {
		const { deps: d, importCalls } = deps({
			index: idx([['old', 1]]),
			watermarkMs: 1,
			maxImportsPerTick: 3,
			pages: [
				[
					rec('a', 9),
					rec('b', 8),
					rec('c', 7),
					rec('d', 6),
					rec('e', 5),
					rec('old', 1),
				],
			],
		});
		const result = await runAutoSyncTick(d);
		expect(result.cappedByImports).toBe(true);
		expect(at(importCalls, 0).newIds).toEqual(['a', 'b', 'c']);
		expect(result.watermarkMs).toBe(4); // below e (5), the lowest still open
	});

	it('caps by maxPagesPerTick and then leaves the watermark where it was', async () => {
		const { deps: d } = deps({
			index: idx([['old', 1]]),
			watermarkMs: 1,
			pageSize: 2,
			maxPagesPerTick: 2,
			pages: [
				[rec('a', 9), rec('b', 8)],
				[rec('c', 7), rec('d', 6)],
				[rec('e', 5), rec('f', 4)],
			],
		});
		const result = await runAutoSyncTick(d);
		expect(result.cappedByPages).toBe(true);
		expect(result.pagesScanned).toBe(2);
		expect(result.watermarkMs).toBe(1);
	});

	it('does not call importCandidates when there is nothing to do, and moves the watermark up', async () => {
		const { deps: d, importCalls } = deps({
			index: idx([['a', 900]]),
			watermarkMs: 800,
			pages: [[rec('a', 900)]], // in the vault, up to date
		});
		const result = await runAutoSyncTick(d);
		expect(importCalls).toEqual([]);
		expect(result.imported).toBe(0);
		expect(result.updated).toBe(0);
		expect(result.watermarkMs).toBe(900);
	});

	it('starts from the newest stored marker when no watermark was saved', async () => {
		const { deps: d, importCalls } = deps({
			index: idx([['synced', 500]]),
			pages: [[rec('new', 600), rec('synced', 500), rec('older', 400)]],
		});
		const result = await runAutoSyncTick(d);
		expect(at(importCalls, 0).newIds).toEqual(['new']);
		expect(result.watermarkMs).toBe(599);
	});

	it('treats everything as older on a vault with no markers, then watches from the newest', async () => {
		const { deps: d, importCalls } = deps({
			index: emptyIndex(),
			pages: [[rec('a', 9), rec('b', 8)]],
		});
		const result = await runAutoSyncTick(d);
		expect(importCalls).toEqual([]);
		// Just above the newest: a and b stay older on the next tick.
		expect(result.watermarkMs).toBe(10);
	});

	it('imports a recording listed later with the same edit time as the watermark', async () => {
		const first = deps({
			index: idx([['a', 1000]]),
			watermarkMs: 999,
			pages: [[rec('a', 1000)]],
		});
		const tick1 = await runAutoSyncTick(first.deps);
		expect(tick1.watermarkMs).toBe(1000);
		const second = deps({
			index: idx([['a', 1000]]),
			watermarkMs: tick1.watermarkMs,
			pages: [[rec('b', 1000), rec('a', 1000)]],
		});
		await runAutoSyncTick(second.deps);
		expect(at(second.importCalls, 0).newIds).toEqual(['b']);
	});

	it('sets the first watermark even when the page cap ends the scan', async () => {
		const { deps: d, listSkips } = deps({
			index: emptyIndex(),
			fullScan: true,
			pageSize: 2,
			maxPagesPerTick: 1,
			pages: [
				[rec('a', 9), rec('b', 8)],
				[rec('c', 7), rec('d', 6)],
			],
		});
		const result = await runAutoSyncTick(d);
		expect(listSkips).toEqual([0]);
		expect(result.cappedByPages).toBe(true);
		expect(result.watermarkMs).toBe(10);
	});

	it('stops after the page that reaches below the watermark', async () => {
		const { deps: d, listSkips } = deps({
			index: idx([
				['a', 900],
				['b', 400],
			]),
			watermarkMs: 500,
			pageSize: 2,
			pages: [
				[rec('a', 900), rec('b', 400)],
				[rec('c', 300), rec('d', 200)],
			],
		});
		await runAutoSyncTick(d);
		expect(listSkips).toEqual([0]);
	});

	it('keeps the watermark below a recording that is still processing', async () => {
		const processing: Recording = {
			...rec('processing', 700),
			waitPull: true,
			transcriptAvailable: false,
			summaryAvailable: false,
		};
		const { deps: d } = deps({
			index: idx([['top', 900]]),
			watermarkMs: 500,
			pages: [[rec('top', 900), processing]],
		});
		const result = await runAutoSyncTick(d);
		expect(result.watermarkMs).toBe(699);
	});

	it('never moves the watermark down', async () => {
		const { deps: d } = deps({
			index: idx([['a', 100]]),
			watermarkMs: 1000,
			pages: [[rec('a', 100)]],
		});
		const result = await runAutoSyncTick(d);
		expect(result.watermarkMs).toBe(1000);
	});

	it('excludes ignored recordings from the tick candidates', async () => {
		const { deps: d, importCalls } = deps({
			index: idx([['old', 1]]),
			watermarkMs: 1,
			ignoredIds: new Set(['junk' as RecordingId]),
			pages: [[rec('junk', 900), rec('keep', 800)]],
		});
		const result = await runAutoSyncTick(d);
		expect(at(importCalls, 0).newIds).toEqual(['keep']);
		expect(result.imported).toBe(1);
	});

	it('stops on a short page (remote exhausted)', async () => {
		const { deps: d } = deps({
			index: idx([['old', 1]]),
			watermarkMs: 1,
			pageSize: 10,
			pages: [[rec('a', 9), rec('b', 8)]], // 2 < pageSize 10 -> exhausted
		});
		const result = await runAutoSyncTick(d);
		expect(result.pagesScanned).toBe(1);
		expect(result.watermarkMs).toBe(7); // a and b still open
	});

	it('imports a changed recording below the starting watermark that a scanned page holds', async () => {
		// No saved watermark: the newest stored marker (900) stands in. B was
		// edited in Plaud before A was imported, so its listed version is below.
		const { deps: d, importCalls } = deps({
			index: idx([
				['A', 900],
				['B', 100],
			]),
			pages: [[rec('A', 900), rec('B', 800)]],
		});
		await runAutoSyncTick(d);
		expect(importCalls).toEqual([{ newIds: [], changedIds: ['B'] }]);
	});

	it('imports a new recording with no listed version and keeps paging past it', async () => {
		const unversioned = (id: string): Recording => ({
			...rec(id, 0),
			versionMs: undefined,
		});
		const {
			deps: d,
			importCalls,
			listSkips,
		} = deps({
			index: idx([['old', 1]]),
			watermarkMs: 1,
			pageSize: 2,
			pages: [
				[unversioned('u1'), unversioned('u2')],
				[unversioned('u3'), rec('old', 1)],
			],
		});
		await runAutoSyncTick(d);
		// Page 2 still holds an unversioned new one, so page 3 (empty) is read too.
		expect(listSkips).toEqual([0, 2, 4]);
		expect(at(importCalls, 0).newIds).toEqual(['u1', 'u2', 'u3']);
	});

	it('keeps paging past imported rows with no listed version', async () => {
		const unversioned = (id: string): Recording => ({
			...rec(id, 0),
			versionMs: undefined,
		});
		// u1 and u2 were imported by an earlier capped tick; u3 and u4 wait.
		const { deps: d, importCalls } = deps({
			index: idx([
				['u1', undefined],
				['u2', undefined],
			]),
			watermarkMs: 1,
			pageSize: 2,
			pages: [
				[unversioned('u1'), unversioned('u2')],
				[unversioned('u3'), unversioned('u4')],
				[],
			],
		});
		await runAutoSyncTick(d);
		expect(at(importCalls, 0).newIds).toEqual(['u3', 'u4']);
	});

	it('sets a zero watermark on an empty account, so the first recording counts as new', async () => {
		const first = deps({ index: emptyIndex(), pages: [[]] });
		const empty = await runAutoSyncTick(first.deps);
		expect(empty.watermarkMs).toBe(0);
		const second = deps({
			index: emptyIndex(),
			watermarkMs: empty.watermarkMs,
			pages: [[rec('first', 500)]],
		});
		await runAutoSyncTick(second.deps);
		expect(at(second.importCalls, 0).newIds).toEqual(['first']);
	});

	it('holds the watermark while unversioned recordings still wait', async () => {
		const unversioned = (id: string): Recording => ({
			...rec(id, 0),
			versionMs: undefined,
		});
		const { deps: d, importCalls } = deps({
			index: idx([
				['legacy-a', undefined],
				['legacy-b', undefined],
			]),
			watermarkMs: 0,
			pageSize: 2,
			maxImportsPerTick: 2,
			pages: [
				[rec('legacy-a', 400), rec('legacy-b', 300)],
				[unversioned('u1'), unversioned('u2')],
				[unversioned('u3'), unversioned('u4')],
				[],
			],
		});
		const result = await runAutoSyncTick(d);
		expect(at(importCalls, 0).newIds).toEqual(['u1', 'u2']);
		expect(result.watermarkMs).toBe(0);
	});

	it('sets a zero watermark when nothing listed has a version', async () => {
		const { deps: d } = deps({
			index: idx([['u1', undefined]]),
			pages: [[{ ...rec('u1', 0), versionMs: undefined }]],
		});
		const result = await runAutoSyncTick(d);
		expect(result.watermarkMs).toBe(0);
	});

	it('sets the first watermark even while an unversioned import is open, so the next new one imports', async () => {
		const unversioned: Recording = {
			...rec('u1', 0),
			versionMs: undefined,
		};
		const first = deps({ index: emptyIndex(), pages: [[unversioned]] });
		const tick1 = await runAutoSyncTick(first.deps);
		expect(at(first.importCalls, 0).newIds).toEqual(['u1']);
		expect(tick1.watermarkMs).toBe(0);
		// u1's note carries no version marker, and a versioned recording arrives.
		const second = deps({
			index: idx([['u1', undefined]]),
			watermarkMs: tick1.watermarkMs,
			pages: [[rec('v1', 500), unversioned]],
		});
		await runAutoSyncTick(second.deps);
		expect(at(second.importCalls, 0).newIds).toEqual(['v1']);
	});

	it('without a watermark, imports every new recording it reads, up to the page cap', async () => {
		const {
			deps: d,
			importCalls,
			listSkips,
		} = deps({
			index: emptyIndex(),
			watermarkMs: undefined,
			pageSize: 2,
			maxPagesPerTick: 2,
			pages: [
				[rec('a', 400), rec('b', 300)],
				[rec('c', 200), rec('d', 100)],
				[rec('e', 50), rec('f', 40)],
			],
		});
		const result = await runAutoSyncTick(d);
		expect(at(importCalls, 0).newIds).toEqual(['a', 'b', 'c', 'd']);
		expect(listSkips).toEqual([0, 2]);
		expect(result.watermarkMs).toBeUndefined();
	});

	it('holds the watermark while a changed recording below it still waits', async () => {
		const pages = [
			[rec('a', 900), rec('b', 800)],
			[rec('c400', 400), rec('c300', 300)],
			[],
		];
		const first = deps({
			index: idx([
				['a', 900],
				['b', 800],
				['c400', 100],
				['c300', 100],
			]),
			watermarkMs: 500,
			pageSize: 2,
			maxImportsPerTick: 1,
			pages,
		});
		const tick1 = await runAutoSyncTick(first.deps);
		expect(at(first.importCalls, 0).changedIds).toEqual(['c400']);
		expect(tick1.watermarkMs).toBe(500);
		const second = deps({
			index: idx([
				['a', 900],
				['b', 800],
				['c400', 400],
				['c300', 100],
			]),
			watermarkMs: tick1.watermarkMs,
			pageSize: 2,
			maxImportsPerTick: 1,
			pages,
		});
		await runAutoSyncTick(second.deps);
		expect(at(second.importCalls, 0).changedIds).toEqual(['c300']);
	});

	it('asks for a full scan while unversioned work is open, and a full scan reaches it', async () => {
		const unversioned: Recording = { ...rec('u', 0), versionMs: undefined };
		// The import of u fails.
		const first = deps({
			index: idx([['old', 400]]),
			watermarkMs: 500,
			pageSize: 2,
			pages: [[rec('old', 400), unversioned]],
		});
		first.deps = {
			...first.deps,
			importCandidates: () =>
				asyncResult(() => ({ imported: 0, updated: 0 })),
		};
		const tick1 = await runAutoSyncTick(first.deps);
		expect(tick1.rescan).toBe(true);
		// A new recording pushes u to page two; the full scan still reaches it.
		const second = deps({
			index: idx([['old', 400]]),
			watermarkMs: tick1.watermarkMs,
			fullScan: true,
			pageSize: 2,
			pages: [[rec('new', 600), rec('old', 400)], [unversioned]],
		});
		const tick2 = await runAutoSyncTick(second.deps);
		expect(at(second.importCalls, 0).newIds).toEqual(['new', 'u']);
		expect(tick2.rescan).toBe(true);
		const third = deps({
			index: idx([
				['old', 400],
				['new', 600],
				['u', undefined],
			]),
			watermarkMs: tick2.watermarkMs,
			pageSize: 2,
			pages: [[rec('new', 600), rec('old', 400)], [unversioned]],
		});
		expect((await runAutoSyncTick(third.deps)).rescan).toBe(false);
	});

	it('asks for a full scan while a recording with a note is still processing below the watermark', async () => {
		const processing: Recording = {
			...rec('p', 400),
			waitPull: true,
			transcriptAvailable: false,
			summaryAvailable: false,
		};
		const { deps: d } = deps({
			index: idx([['p', 100]]),
			watermarkMs: 500,
			fullScan: true,
			pages: [[rec('top', 900), processing]],
		});
		expect((await runAutoSyncTick(d)).rescan).toBe(true);
	});

	it('moves the watermark after an empty page ends the list', async () => {
		const { deps: d } = deps({
			index: idx([
				['a', 9],
				['b', 8],
			]),
			watermarkMs: 1,
			pageSize: 2,
			pages: [[rec('a', 9), rec('b', 8)], []],
		});
		const result = await runAutoSyncTick(d);
		expect(result.pagesScanned).toBe(2);
		expect(result.watermarkMs).toBe(9);
	});

	describe('full scan', () => {
		const pages = (): Recording[][] => [
			[rec('new', 900), rec('synced', 500)],
			[rec('gap1', 400), rec('gap2', 300)],
			[rec('gap3', 200), rec('older-synced', 100)],
			[],
		];
		const index = (): ImportedIndex =>
			idx([
				['synced', 500],
				['older-synced', 100],
			]);

		it('counts older missing recordings without importing them', async () => {
			const {
				deps: d,
				importCalls,
				listSkips,
			} = deps({
				index: index(),
				pageSize: 2,
				watermarkMs: 500,
				fullScan: true,
				pages: pages(),
			});
			const result = await runAutoSyncTick(d);
			expect(listSkips).toEqual([0, 2, 4, 6]); // read past the watermark
			expect(importCalls).toEqual([{ newIds: ['new'], changedIds: [] }]);
			expect(result.olderMissing).toBe(3);
			expect(result.watermarkMs).toBe(899); // only `new` is open
		});

		it('imports older missing recordings after the newer ones when asked, within the cap', async () => {
			const { deps: d, importCalls } = deps({
				index: index(),
				pageSize: 2,
				watermarkMs: 500,
				fullScan: true,
				importOlder: true,
				maxImportsPerTick: 3,
				pages: pages(),
			});
			const result = await runAutoSyncTick(d);
			expect(at(importCalls, 0).newIds).toEqual(['new', 'gap1', 'gap2']);
			expect(result.olderMissing).toBe(1); // gap3 waits for the next tick
			expect(result.cappedByImports).toBe(true);
		});

		it('counts an older recording as missing until a note is actually written', async () => {
			const { deps: d } = deps({
				index: index(),
				pageSize: 2,
				watermarkMs: 500,
				fullScan: true,
				importOlder: true,
				pages: pages(),
			});
			const result = await runAutoSyncTick({
				...d,
				// Every import fails: nothing lands.
				importCandidates: () =>
					asyncResult(() => ({ imported: 0, updated: 0 })),
			});
			expect(result.olderMissing).toBe(3);
		});

		it('imports changed recordings anywhere in the list', async () => {
			const { deps: d, importCalls } = deps({
				index: idx([
					['top', 900],
					['deep', 100],
				]),
				pageSize: 1,
				watermarkMs: 900,
				fullScan: true,
				pages: [[rec('top', 900)], [rec('deep', 300)], []],
			});
			await runAutoSyncTick(d);
			expect(importCalls).toEqual([{ newIds: [], changedIds: ['deep'] }]);
		});

		it('reports no older missing recordings without a full scan', async () => {
			const { deps: d, listSkips } = deps({
				index: index(),
				pageSize: 2,
				watermarkMs: 500,
				importOlder: true,
				pages: pages(),
			});
			const result = await runAutoSyncTick(d);
			expect(listSkips).toEqual([0, 2]); // stopped at the watermark
			expect(result.olderMissing).toBe(0);
		});
	});
});
