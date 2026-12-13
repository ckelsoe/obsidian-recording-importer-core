# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.3] - 2026-12-13

### Fixed

- Audio was never imported for a recording when the session expired while
  `runImport` fetched its audio link. The note was already written with a
  current version marker, so no later sync saw the recording as changed. The
  runner now sets the marker to 0 before it stops the batch, so the next sync
  updates the note and imports the audio. The new `NoteWriter.markVersionStale`
  does this.

## [0.3.2] - 2026-12-12

### Added

- `classifyRecording` and its `AutoSyncClassification` type are exported, so a
  plugin can show each recording's state with the same rules auto-sync uses:
  the ignore list, the readiness check and the id-match guard for updates.

## [0.3.1] - 2026-12-12

### Added

- `isRecordingSourceAllowed` is exported, so a plugin can show which recordings
  the source filter blocks.

## [0.3.0] - 2026-12-12

### Changed

- Auto-sync keeps a watermark instead of stopping at the first page of
  already-imported recordings. `runAutoSyncTick` takes the previous tick's
  `watermarkMs` and returns the next one; the caller saves it between ticks.
  A tick reads every recording edited at or after the watermark and imports
  every new one there, over as many ticks as the import cap needs. The old rule
  stopped for good once the newest imports filled a page, so a backlog larger
  than one run (time away, a long auth pause) left the rest behind.
- `runAutoSyncTick` result: `reachedUpToDate` is gone; `olderMissing`,
  `watermarkMs` and `rescan` are new. `rescan` asks the caller to make its next
  tick a full scan, to reach a recording the watermark cannot place. `selectAutoSyncCandidates` returns `pending`
  (recordings still processing) instead of `reachedUpToDate`.
- A tick imports every changed recording it reads, even below the watermark,
  and a new recording the list gives no version for.
- A caller that passes no `watermarkMs` keeps no watermark: each tick imports
  every new or changed recording on the pages it reads, up to
  `maxPagesPerTick`. Pass `null` before the first watermark to opt in.

### Added

- `fullScan` and `importOlder` tick options. A full scan reads the whole list
  and counts recordings at or below the watermark that are missing from the
  vault (`olderMissing`). It imports them only with `importOlder`, so the
  plugin can ask the user first.

### Security

- Dev dependency `minimatch` raised to 11.0.10 or later (GHSA-3924-r96c-gp9w,
  low). It ships in no plugin bundle.

## [0.2.1] - 2026-11-12

### Fixed

- The moment cast in `note-writer.ts` now goes through `unknown`, so plugins
  that bundle this source compile with TypeScript 6. No runtime change.

## [0.2.0] - 2026-11-05

### Added

- `ServiceProfile.protectUnownedNotes`: when set, an import never overwrites a
  note at its target path that has no recording id; it writes beside it with a
  " 2" suffix. Off by default, so Plaud's handling of its older notes is
  unchanged.
- `ServiceProfile.keepLeadingSummaryHeading`: when set, summary bodies keep
  their first heading instead of dropping it. Off by default.

## [0.1.0] - 2026-11-04

### Added

- Initial extraction of the service-neutral modules from the Plaud Importer
  plugin: the recording model, `ServiceProfile`, import core and runner, note
  writer, managed blocks and their editor view, vault index, stable keys, debug
  logger, auto-sync and its runner, session-expiry decisions, list paging and
  migration planning.
- `src/index.ts`, the public entry point, exporting the names the plugins use.
- `folderToken(profile)`: the folder template token, `{{<keyPrefix>-folder}}`,
  so each service fills its own token in subfolder and frontmatter templates.
- The modules' tests, run against a test copy of the Plaud profile, and a
  contract test that drives a second, non-Plaud service end to end.
