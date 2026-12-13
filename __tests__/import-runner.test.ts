import type { ServiceErrorPolicy } from '../src/import-core';
import { runImport, type ImportRunDeps } from '../src/import-runner';
import { NoteWriter } from '../src/note-writer';
import type { Recording, RecordingId } from '../src/recording-model';
import { asyncResult } from './helpers/async-result';
import { makeFakeVault } from './helpers/fake-vault';
import { TEST_PROFILE } from './helpers/test-profile';

class SessionExpired extends Error {}

const POLICY: ServiceErrorPolicy = {
	pluginName: 'Test Importer',
	classify: (err) =>
		err instanceof SessionExpired
			? {
					category: 'token-rejected',
					message: 'expired',
					canRetry: false,
				}
			: null,
	isUnprocessed: () => false,
};

const RECORDING: Recording = {
	id: 'rec1' as RecordingId,
	title: 'Standup',
	createdAt: new Date(2026, 3, 14, 9, 30),
	endsAt: new Date(2026, 3, 14, 9, 40),
	durationSeconds: 600,
	captureOffsetMinutes: null,
	transcriptAvailable: true,
	summaryAvailable: true,
	isTrashed: false,
	versionMs: 42,
};

const AUDIO_URL = 'https://s3.example/audio.ogg?X-Amz-Signature=abc';
const MARKER = /^plaud-version-ms: (\d+)$/m;

function makeDeps(
	vault: ReturnType<typeof makeFakeVault>,
	onDuplicate: 'skip' | 'overwrite',
	fetchAudioUrl: ImportRunDeps['fetchAudioUrl'],
	audio: string[],
): ImportRunDeps {
	const options = {
		profile: TEST_PROFILE,
		outputFolder: 'Notes',
		onDuplicate,
		errorPolicy: POLICY,
	};
	return {
		recordings: [RECORDING],
		selection: {
			includeSummary: true,
			includeTranscript: true,
			includeAttachments: false,
			includeMindmap: false,
			includeCard: false,
			includeScreenshots: false,
			includeAudio: true,
		},
		writer: new NoteWriter(vault, options),
		attachments: {
			extractAttachmentAssetsFromSummaryMarkdown: () => [],
			mergeAttachmentAssets: (base, extra) => [...base, ...extra],
			importAttachmentsForNote: () => asyncResult(() => undefined),
			importAudioForNote: (_path, url) =>
				asyncResult(() => {
					audio.push(url);
					return 1;
				}),
		},
		options,
		fetchArtifacts: () =>
			asyncResult(() => ({
				transcript: {
					id: RECORDING.id,
					segments: [
						{
							startSeconds: 0,
							endSeconds: 5,
							speaker: 'A',
							text: 'Hi.',
						},
					],
					rawText: 'Hi.',
				},
				summary: { id: RECORDING.id, text: 'Summary' },
			})),
		fetchAudioUrl,
	};
}

function onlyNote(vault: ReturnType<typeof makeFakeVault>): string {
	const notes = [...vault.files.values()];
	expect(notes).toHaveLength(1);
	return notes[0] ?? '';
}

describe('runImport audio after the note is written', () => {
	it('marks the note stale when the session expires on the audio link, so the update brings the audio', async () => {
		const vault = makeFakeVault();
		const audio: string[] = [];
		const expired = makeDeps(
			vault,
			'skip',
			() =>
				asyncResult(() => {
					throw new SessionExpired('401');
				}),
			audio,
		);

		const first = await runImport(expired);
		expect(first).toMatchObject({ stop: 'auth-failed', processed: 0 });
		// Version 0 is below any listed version, so sync classifies it as changed.
		expect(MARKER.exec(onlyNote(vault))?.[1]).toBe('0');

		// After sign-in, the changed recording is imported with overwrite.
		const update = await runImport(
			makeDeps(
				vault,
				'overwrite',
				() => asyncResult(() => AUDIO_URL),
				audio,
			),
		);
		expect(update.stop).toBe('completed');
		expect(audio).toEqual([AUDIO_URL]);
		expect(MARKER.exec(onlyNote(vault))?.[1]).toBe('42');
	});

	it('keeps the version marker when the audio link fails for another reason', async () => {
		const vault = makeFakeVault();
		const outcome = await runImport(
			makeDeps(
				vault,
				'skip',
				() =>
					asyncResult(() => {
						throw new Error('network down');
					}),
				[],
			),
		);
		expect(outcome.stop).toBe('completed');
		expect(MARKER.exec(onlyNote(vault))?.[1]).toBe('42');
	});
});

describe('NoteWriter.markVersionStale', () => {
	const options = {
		profile: TEST_PROFILE,
		outputFolder: 'Notes',
		onDuplicate: 'skip' as const,
	};

	it('changes only the frontmatter marker, not a quoted line in the body', async () => {
		const vault = makeFakeVault();
		const note =
			'---\nplaud-id: rec1\nplaud-version-ms: 42\n---\n\nplaud-version-ms: 7\n';
		vault.files.set('Notes/a.md', note);

		await new NoteWriter(vault, options).markVersionStale('Notes/a.md');

		expect(vault.files.get('Notes/a.md')).toBe(
			'---\nplaud-id: rec1\nplaud-version-ms: 0\n---\n\nplaud-version-ms: 7\n',
		);
	});

	it('leaves a note with no frontmatter marker alone', async () => {
		const vault = makeFakeVault();
		const note = '---\nplaud-id: rec1\n---\n\nplaud-version-ms: 7\n';
		vault.files.set('Notes/a.md', note);

		await new NoteWriter(vault, options).markVersionStale('Notes/a.md');

		expect(vault.files.get('Notes/a.md')).toBe(note);
	});
});
