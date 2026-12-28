# Android 1.9 and web parity

The feature branch starts from `18cc18afa56cfa2e27b5aba158579e234a7f61c2`. It includes PR #2 and both historical completion commits. Android 1.9 Smart Habits, version code 11, is the reference. See [Android development](../android/README.md), the [shared data model](../shared/documentation/data-model.md), and the [F3 synchronization report](../android/STAGE-F3-REPORT.md).

## Parity matrix

| Capability | Android implementation | Web result |
| --- | --- | --- |
| Daily and selected-weekday habits | Room schedule revisions, dated eligibility and streaks across consecutive scheduled occurrences | Existing habit editor retained. Eligibility uses dated revisions on both web and API. Calendar weeks start Monday. Current streaks use the archive state on the day being queried. |
| Weekly and monthly targets | `FrequencyProgress` counts one mark per local date beginning Monday or the first of the month | Both flexible frequencies use structured progress with the same date windows. Extra marks stay in their period. Flexible marks have no daily streak. Reports distinguish fixed obligations from recorded opportunities. |
| Dashboard and archive | Today's habits, quick marks, categories, archived habits, habit details and points | Existing cards and edit/archive flows retained. Added weekly/monthly fixed completion counts, XP and level, active goal progress and a calendar shortcut. Flexible cards retain their own period progress. |
| Evolution and completion history | Room target versions are referenced by completions. Earlier marks keep their original quantity and unit. | PR #2 create, append, rename and validation flows retained. Calendar detail shows the target and name attached to the completion. Individual history can be expanded. Unreferenced measured marks still show “Target unrecorded.” |
| Reminder settings | Device-local weekday mask, up to ten times, schedule and period eligibility | Web editor exposes local weekdays and multiple times. Existing portable fields are reused. Sync excludes reminders as before. |
| Reminder delivery | Native scheduling, wall-clock slots, missed-slot recovery and completion suppression | Secure-origin PWA reconciles while open. Uses local wall-clock time, the latest eligible slot today, a two-hour flexible catch-up window and suppression on mark or achieved target. Installed PWA uses the same scheduler. |
| Reminder text and actions | Context-aware prompts, open habit, mark complete | A local text engine recognizes title, description and category cues, including combined technical interview cues. Progress text uses actual counts. Notifications default to private text. Open navigates to habit analytics. Supported action buttons hand off a one-time token to the authenticated tracker, which uses the same completion queue as dashboard cards. |
| Sync identity and transport | Explicit pairing, initial Android approval, F3 journal, transaction and acknowledgments | Unchanged wire protocol, paired-device identity, credentials and initial review. Browser shows pending count and last successful sync, refreshes status, and can request or retry a sync. |
| Sync conflicts | Android shows retained versions and applies the laptop head locally before acknowledging it | Browser shows the conflict reason, candidate and retained laptop version, including measured target history. Android still performs apply-and-acknowledge. Conflicts outside F3 resolution rules remain visible for review. |
| Goals, challenges, XP and rewards | Room progress records and Android reward rules | Reuses established web goal, challenge and XP calculations. Preserves earned records, challenge windows and synchronized entities. Tracker snapshot includes personal goals, challenges, XP and achievements for offline reading. |
| Calendar and analytics | Calendar, activity history, date-window charts and per-habit reporting | Current-month completion calendar, individual monthly calendar, contribution views and historical labels. Weekly/monthly analytics count actual logged opportunities, including flexible sessions, without counting their unmarked days as missed. |
| Widgets | Launcher-level overview, per-habit summary, month view, and quick marks | Responsive dashboard summary, per-habit progress cards, monthly calendars and quick mark controls in the web app. Native launcher placement, resizing and operation outside the app require Android. |
| Offline and PWA | Room stores the tracker and local writes on the phone | Previously confirmed tracker data is readable offline after a successful load. Mark and undo are durably queued. Stale, pending and rejected states are surfaced. Habit/target edits, goal and challenge edits, account operations, backup and social actions require the API. |

## Browser and compatibility notes

- Delivery needs notification permission, a secure origin and an active service worker. The open page supplies wakeups and rechecks after focus, visibility changes and clock changes. Browser and OS suspension can delay notifications. Delivery with the browser closed is unavailable. Native OS scheduling, periodic wakeups and notification action buttons are browser-dependent. Browsers that omit action buttons still open the habit on a notification click.
- Edge on Windows is the browser regression target. The app detects notification, secure-context and service-worker capabilities at runtime. Other browser and OS combinations are unverified. No push provider or external notification service is used.
- Private text is the default. Users may opt into displaying habit names and contextual prompts on OS notification surfaces. An action URL contains a one-use browser-local token. A plain URL with a habit ID cannot mark a habit as complete.
- Workbox precaches the production shell and route chunks. Requests under `/api` stay network-only. IndexedDB stores account-scoped snapshots, the outbox, reminder claims and action tokens. Cached copies are identified as offline data. The offline account was previously authenticated in the same browser profile and can be reused for up to 30 days since local verification. Browser site-data clearing or storage eviction can remove unsent operations.
- SQLite gains only an additive completion receipt table and index. Old completion request bodies keep their today-only behavior. The optional operation envelope binds a queued change to its account and expected record, target and rewards. Retry may recover up to 30 days of changes. If an intervening edit makes the intended write ambiguous, the browser retains the rejected operation for review or explicit discard. The server assigns the dated target and calculates rewards in the existing completion transaction.
- The portable archive schema stays v1. Backup/restore retain historical versions, completion references and explicit local reminder settings. The F3 sync projection still strips reminder schedules and keeps target references. The conflict endpoint reads F3 state without acknowledging it or changing Android message formats. Android-side transport errors that never reach the laptop are visible on the phone.
- Existing social features remain online. Browser caching covers personal tracker data rather than other accounts’ social records. The web host remains the paired laptop and continues to enforce loopback access. Android launcher widgets and signed release jobs do not participate in the web workflow.

## Reproduce verification

Use Node.js 22 and the locked dependencies. On Windows, the same Edge/CDP harness runs against the production PWA. Set `EDGE_EXE` for a nonstandard Edge installation and `HABITLINE_SCREENSHOT_DIR` to record the two functional screenshots.

```powershell
npm ci
npm ci --prefix web
$fixtureDir = Join-Path $env:TEMP ('habitline-web-fixtures-' + [Guid]::NewGuid())
node tests/fixtures/seed-legacy-databases.cjs $fixtureDir
$env:HABITLINE_TEST_SOURCE = Join-Path $fixtureDir 'legacy.db'
$env:HABITLINE_PHASE4_TEST_SOURCE = Join-Path $fixtureDir 'before-phase4.db'
node --test tests/*.test.cjs
npm --prefix web run lint
npm --prefix web run build
node tests/stage2-browser.cjs --preview
```

The dedicated [web workflow](../.github/workflows/web-parity.yml) verifies the exact pull request head, builds the PWA, executes the Node and browser regressions, and saves screenshots with the run. It does not sign or publish Android assets.
