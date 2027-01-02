# Habitline project master summary

This handover describes the repository as inspected on 2027-01-02. The local checkout was `feat/android-ui-redesign` at `a0c8fa7`. The fetched default branch was `habitline_checkpointBranch` at `a260393`, which includes a later Android 2.0 release configuration. The local redesign and remote main contain Android 1.9 configuration. Branches differ, so use the branch-specific notes below when building. Documentation publication may add commits after these source snapshots.

## 1. Project overview

Habitline is a personal habit tracker for people who want to plan routines, record activity and understand progress. It provides a laptop web application and a native Android application with launcher widgets. Its objectives include useful historical reporting, flexible schedules, local persistence and optional transfer or synchronization between devices. The project has substantial implemented functionality and automated regression infrastructure. Release readiness depends on the particular branch and on successful CI and device validation.

## 2. Features and workflows

- Create, edit, archive, restore and delete habits. Choose daily, selected-weekday, weekly-count or monthly-count schedules, categories, priorities and points. Record or undo today's completion.
- Review daily history in calendars and inspect individual habits. Analytics provides period comparisons, streaks, activity views and insights. Schedule revisions and target history preserve the context of earlier records where that information exists.
- Link habits to goals, track target progress and review milestones. The web application also exposes XP, challenges and opt-in local social features including contacts, groups and activity.
- Configure reminders. Android uses native background work and notifications. Browser reminders depend on notification support and an open, running app.
- Use Android home-screen widgets for summaries, individual habits and quick marks. Widget configuration chooses the associated habit or focus view.
- Export and preview portable backups, then apply a restore. Pair a laptop and Android over local Wi-Fi and request synchronization. The sync workflow retains journal state and surfaces conflicts for review.
- The production web PWA caches the shell and confirmed personal tracker data. Completion changes can queue offline. Most editing, backup and social operations still require the API. Clearing browser storage can remove pending changes.

These features are represented in source. The verification section identifies the limited subset executed during this handover. Browser launcher widgets and closed-browser reminder delivery are outside the web implementation.

## 3. Technology stack

| Area | Implementation |
| --- | --- |
| Web | React 19, React Router 7, Vite 8, Tailwind CSS 4, Recharts, date-fns, Dexie and Workbox PWA tooling |
| Local API | Node.js, Express 5, better-sqlite3 and SQLite |
| Android | Kotlin, Android Views and View Binding, AndroidX, Room 2.6.1, WorkManager, Gson and ZXing |
| Build | npm lockfiles at root and in web, Gradle 8.7, Android Gradle Plugin 8.5.2, Kotlin 1.9.24 |
| Automation | GitHub Actions web parity, Android APK and Android upgrade validation workflows |

## 4. System architecture

The web UI calls the local Express API through the Vite proxy during development. The API persists account and tracker records in SQLite. Android uses its own Room database and renders native screens and widgets. Portable archives and the local pairing/sync protocol move tracker data between installations.

```mermaid
flowchart LR
  W[React web / PWA] --> A[Express API]
  W <--> I[IndexedDB snapshot and outbox]
  A <--> S[(SQLite)]
  D[Android UI and widgets] <--> R[(Room)]
  R <--> Y[Android sync client]
  Y <--> P[Local pairing and sync]
  P <--> A
  A <--> B[Portable archive workflow]
  R <--> C[Android backup workflow]
```

The API owns server-side writes and completion rewards. Shared fixtures and calculation tests help keep platform rules aligned. Android remains independently usable without the laptop. Sync uses a journal and reconciliation rather than replacing an entire database.

## 5. Repository and code structure

| Path | Purpose |
| --- | --- |
| `web/src/main.jsx`, `web/src/App.jsx` | Web entry point and routes |
| `web/src/pages/`, `components/`, `context/` | Screens, reusable UI and shared state |
| `web/src/lib/`, `web/src/db/`, `web/src/sw.js` | Scheduling, calculations, API helpers, local storage and service worker |
| `server/index.cjs` | API startup, SQLite initialization and core tracker routes |
| `server/progress.cjs`, `game.cjs`, `challenges.cjs`, `social.cjs` | Goals, rewards, challenges and social routes |
| `server/portable-*.cjs`, `sync-*.cjs`, `pairing*.cjs` | Portable data, reconciliation and local device connection |
| `android/app/src/main/java/com/habitline/` | Native UI, data, widgets, backup, pairing and sync modules |
| `android/app/src/main/res/` | Layouts, themes, icons and widget definitions |
| `android/app/schemas/` | Exported Room schemas |
| `android/ci/`, `.github/workflows/` | Build, emulator and release automation |
| `tests/`, `shared/fixtures/` | Node regression suites and cross-platform fixtures |
| `baseline-checkpoint/` | Historical web snapshot, outside the active web entry point |
| `docs/`, phase and stage reports | Handover references and historical implementation records |

## 6. Database and data management

SQLite defaults to `data/habit_tracker.db`. The API creates and extends tables on startup. Core entities include users, habits, completions, relationships and settings. Goals link to habits through a join table. Milestones and XP events retain earned history. Additional tables support challenges, social activity, portable metadata and sync state. A completion is unique per habit and local date.

Room's `TrackerDatabase.kt` declares schema version 7 and automatic migrations from versions 1 through 7. Entities include habits, schedule revisions, completions, widget bindings, goals, milestones and sync records. The legacy migration retains prototype data for recovery.

Portable backup preview and apply support transfer and recovery. For a raw SQLite copy, stop the API first and account for SQLite WAL state. Historical schedules or targets absent from older records cannot be reconstructed reliably. See [shared data model](../shared/documentation/data-model.md) for historical context and the current source for newer fields.

## 7. APIs and integrations

Routes are defined in `server/index.cjs` and the installed modules. Common groups include:

| Routes | Purpose |
| --- | --- |
| `GET /api/health` | API health response |
| `POST /api/auth/signup`, `POST /api/auth/login`, `GET /api/auth/session`, `POST /api/auth/logout` | Account session lifecycle |
| `GET /api/tracker`, `GET /api/habits`, `GET /api/completions` | Tracker snapshots and records |
| `GET/POST /api/habits`, `PATCH/DELETE /api/habits/:habitId`, `POST /api/habits/:habitId/targets` | Habit and target operations |
| `GET/PUT /api/completions`, `GET/POST /api/habit-relationships`, `DELETE /api/habit-relationships/:relationshipId` | Completion and relationship operations |
| `GET/PATCH /api/users/:userId`, `GET/PUT /api/profile/personalization` | Profile and preferences |
| `POST /api/data/import`, `DELETE /api/data` | Legacy data import and account tracker deletion |
| `GET/POST /api/goals`, `PATCH/DELETE /api/goals/:goalId`, `GET /api/milestones` | Goal management and earned milestones |
| `/api/game` and routes in challenge/social modules | Rewards and optional community features |
| `GET /api/backup/export`, `GET /api/backup/recovery`, `POST /api/backup/preview`, `POST /api/backup/apply` | Portable archive workflow |
| `GET /api/sync`, `GET /api/sync/:device/conflicts`, `POST /api/sync/:device` | Device synchronization status and actions |
| `GET /api/pairing`, `POST/DELETE /api/pairing/interface`, `POST /api/pairing/offers`, `POST /api/pairing/offers/:id/display`, `POST /api/pairing/offers/:id/approve`, `DELETE /api/pairing/offers/:id`, `DELETE /api/pairing/devices/:id` | Local pairing management |

Account-scoped routes use the signed-in session. The tracker response includes habits, completions, relationships and progress summaries. See route handlers and `web/src/lib/` for exact request shapes. Device pairing has its own transport flow.

## 8. Security and privacy

The implementation includes account sessions, account-scoped records, device pairing and local data storage. Local signing configuration and private data must remain outside version control. The repository contains separate signing and migration documentation. A security assessment, encryption validation and privacy audit were outside this review, so no assurance about their effectiveness is claimed.

## 9. Installation and setup

Use Node.js 22 and install locked dependencies from the repository root.

```powershell
npm ci
npm ci --prefix web
npm run server
```

In a second terminal from the root run `npm --prefix web run dev` and open the HTTPS address Vite prints. The development certificate is self-signed. The API defaults to loopback port 3001 and the database path above. `DATABASE_PATH` overrides the file and `DATA_DIR` changes the data directory. `HABITLINE_API_TARGET` selects the local Vite proxy target.

Run `npm --prefix web run build` followed by `npm --prefix web run preview` for a local production preview while the API runs. For Android use JDK 17, Android SDK 34, Build Tools 34.0.0 and the included Gradle wrapper. From `android/` run `.\gradlew.bat testDebugUnitTest` on Windows or `./gradlew testDebugUnitTest` on Unix. Release builds require the documented local or hosted signing setup. See [Android guide](../android/README.md).

## 10. Testing and quality assurance

The Node suites cover scheduling, progress, backups, synchronization and web behavior. Some legacy database tests require seeded fixtures. The web workflow documents the full sequence in [WEB_PARITY.md](WEB_PARITY.md). Android has JVM tests under `src/test` and device tests under `src/androidTest`.

For the full Node suite, generate temporary fixtures with `node tests/fixtures/seed-legacy-databases.cjs <temporary-directory>` and set `HABITLINE_TEST_SOURCE` and `HABITLINE_PHASE4_TEST_SOURCE` to its `legacy.db` and `before-phase4.db` respectively. Then run `node --test tests/*.test.cjs`, `npm --prefix web run lint` and `npm --prefix web run build`. The browser harness is `node tests/stage2-browser.cjs --preview` after building, with Edge available.

On the local `a0c8fa7` checkout, four tests in `phase5-schedules.test.cjs` and `stage-d-parity.test.cjs` passed. Web lint completed with five warnings and the production PWA build succeeded using a temporary output directory. Sandbox child-process restrictions initially prevented tests and build; the successful rerun used approved execution outside the sandbox. The full suite, browser smoke and Android build were not run for this handover.

## 11. Deployment and release management

The API and web UI run locally as separate processes. A production web deployment needs static PWA assets, a matching API origin and persistent SQLite storage. The current server binds to loopback, so a public deployment would need an appropriate hosting design. No live deployment was verified.

Android workflows build and validate APK candidates using hosted runners and emulator checks. The default checkpoint configures version 2.0, code 12, with upgrade validation from codes 10 and 11. The local redesign branch still configures 1.9, code 11. Signed distribution requires the documented release process and matching application identity. See [signing and migration](ANDROID_PERMANENT_SIGNING_AND_MIGRATION.md) and [signing registry](ANDROID_SIGNING_REGISTRY.md). A configured release is not proof of a published APK.

## 12. Development history

The repository records a progression from the initial tracker through core storage, progress intelligence, local social features and Android parity. Stage F added portable transfer, pairing and journal-based synchronization. Smart Habits added flexible targets, target evolution and richer reminders and widgets. PR #2 preserved historical targets on web; PR #3 merged web functional parity. The Android UI redesign landed in main via `9c710ce`. The checkpoint subsequently set code 12 at `102e59f` and refined upgrade validation through `a260393`.

Historical reports are useful context, but some references describe earlier phases. Consult current source and the branch-specific workflows before relying on old commands or acceptance claims.

## 13. Known issues and technical debt

- Browser reminders cannot reliably fire when the browser is closed or suspended.
- Offline web support is limited primarily to reading confirmed tracker data and queueing completion changes.
- Old records may lack target or schedule detail. The UI can display an unrecorded target.
- Some historical README commands and milestone reports refer to earlier stages.
- Android and browser end-to-end behavior were not revalidated in this session. Release and device results require checking the corresponding CI run.
- The local checkout contains an untracked patch file. It was left untouched.

## 14. Current project status

The web production build and selected calculation tests passed locally. Lint reported warnings. Android functionality and synchronization are present in source and have historical test coverage, but their current runtime behavior was not independently verified here. The fetched default branch is ahead of the local redesign; use the intended branch for release work. The most recent stable distributed version cannot be established from source alone.

## 15. Future roadmap

Suggested priorities, without implying approved commitments

1. Run the full web regression workflow and Android upgrade validation on the intended release commit.
2. Verify offline recovery, sync conflicts and historical target rendering on real devices.
3. Keep setup instructions and branch-specific release notes aligned with current workflows.
4. Evaluate further offline editing and cross-platform parity based on user needs.

## 16. Developer handover

Start with this document, the root README, `docs/WEB_PARITY.md` and `android/README.md`. Trace a completion from `HabitsContext.jsx` through the API and SQLite, then compare the Android repository and Room entities. Run the selected tests before changing scheduling or historical target behavior. Use temporary databases for tests and preserve local data and existing work. Review the intended branch and release workflow before publishing. Decisions about broader deployment and additional offline operations remain open.

## 17. Git and repository information

Repository [Aryankbd16/habitline](https://github.com/Aryankbd16/habitline), remote `origin`. The fetched remote default is `habitline_checkpointBranch`. Before documentation changes, remote tips were

| Branch | Commit | Role |
| --- | --- | --- |
| `habitline_checkpointBranch` | `a260393` | Default, Android 2.0 checkpoint |
| `main` | `9c710ce` | Merged Android redesign |
| `feat/android-ui-redesign` | `a0c8fa7` | Android redesign feature |
| `feat/web-functional-parity` | `617bfd5` | Web parity feature |
| `fix/web-historical-completions` | `6344370` | Historical completion fixes |
| `habitline_checkpoint` | `50d64fc` | Earlier checkpoint |

Local branches also include `main` at `b0cba97`, `min` at `8dc549d`, and matching local feature and checkpoint branches. Local main and checkpoint were behind their remotes. The checkout had no staged or tracked unstaged changes and one untracked `habitline-release-gates-updated.patch`. Ignored files include dependency trees, build outputs and local databases. Do not commit those files. Consult `git status` and `git branch -avv` for the current state.
