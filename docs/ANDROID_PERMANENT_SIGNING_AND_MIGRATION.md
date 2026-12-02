# Habitline Android release signing and migration

## Release identities

| | Installed APK | First permanent release |
|---|---|---|
| Package | `com.habitline` | `com.habitline` |
| Version | 7 / `1.6-pairing` | 8 / `1.6-pairing` |
| Signing certificate SHA-256 | `2dc06bbbf4bd11cf8980ec9f6974152bb9533bf045f84a6922877dc506fc8709` | `e671183a7d51bd5a7b28e3143d83342720381f4ee7bfd78aea07e471289c3676` |
| Key custody | Ephemeral Actions debug key, private half unrecovered | Owner-held PKCS12, alias `habitline-release`, RSA 4096, SHA256withRSA certificate, 36,500 days |

The downloaded run archive contains the installed line's public signing certificate. An APK cannot recover its private key. The local Android debug keystore has a different fingerprint. The project, its signing configuration and searchable Git history yielded no matching keystore. The public repository inventory on 2026-12-02 contained 41 artifacts, including 19 debug APK archives at source version codes 1–7, and zero GitHub Releases. Run 46657935100 was the latest Android run. [Baseline run](https://github.com/Aryankbd16/habitline/actions/runs/46657935100)

Android normally requires the same signing identity for an in-place update. The old-to-new transition requires a separately approved, one-time uninstall/reinstall unless the original private key is recovered or a supported migration becomes available. Code 8 alone cannot bridge the signatures. Subsequent permanent releases can update in place with the same key and a higher code. [Android signing documentation](https://developer.android.com/studio/publish/app-signing)

## Create and back up the key once

Use the private local PowerShell window if it is already prompting. Otherwise run the following in your own PowerShell. Enter a strong unique password at the hidden keytool prompts and save it in your password manager. PKCS12 uses the same password for this store and its private key.

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'HabitlineSigning'
$store = Join-Path $dir 'habitline-release.p12'
$cert = Join-Path $dir 'habitline-release.cer'
if (Test-Path -LiteralPath $store) { throw 'Keystore already exists. Continue with certificate export below.' }
[void][IO.Directory]::CreateDirectory($dir)
keytool -genkeypair -storetype PKCS12 -keystore $store -alias habitline-release -keyalg RSA -keysize 4096 -sigalg SHA256withRSA -validity 36500 -dname 'CN=Habitline Android Release'
```

If the public DER certificate already exists, hash it directly. Its fingerprint differs from the checksum of the APK or the keystore file.

```powershell
$dir = Join-Path $env:LOCALAPPDATA 'HabitlineSigning'
$store = Join-Path $dir 'habitline-release.p12'
$cert = Join-Path $dir 'habitline-release.cer'
if (!(Test-Path -LiteralPath $cert)) {
    keytool -exportcert -keystore $store -alias habitline-release -file $cert
    if ($LASTEXITCODE -ne 0) { throw 'Certificate export failed.' }
}
(Get-FileHash -Algorithm SHA256 -LiteralPath $cert).Hash.ToLowerInvariant()
keytool -list -v -storetype PKCS12 -keystore $store -alias habitline-release
```

At the local keytool prompt, unlock the store and confirm the entry is a `PrivateKeyEntry` with the same SHA-256 fingerprint after removing colons and ignoring case. The exported certificate is valid from 2 December 2026 through 8 November 2126.

Keep two encrypted backups in separately controlled locations, including an offline copy. Back up the **.p12**, the public certificate and alias. Keep password recovery separate. Restore one backup into a fresh private directory. Compare its file SHA-256 with the original, run `keytool -list -v -keystore <restored-file> -alias habitline-release` interactively, and confirm `PrivateKeyEntry`, fingerprint and validity. Recover CI by loading this same verified store and passwords. Losing the private key or access to it breaks the permanent update line. GitHub secrets are write-only and cannot serve as your recovery copy.

## Configure the GitHub environment

1. Open repository **Settings → Environments** as the repository owner. Choose **New environment**, enter `android-release`, and click **Configure environment**. If the environment is already listed, open it. The public API listed no environments and returned 404 for `android-release`. GitHub CLI was unavailable. [Repository environments](https://github.com/Aryankbd16/habitline/settings/environments)
2. Under **Deployment branches and tags**, choose **Selected branches and tags**. Click **Add deployment branch or tag rule**, choose **Branch**, and add `habitline_checkpointBranch`. If you release using tags, add a separate **Tag** rule for `android-v*`. Required reviewers are optional. [GitHub environment settings](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
3. Under **Environment secrets**, click **Add secret** once for each secret below, enter the name and value, and save. Under **Environment variables**, click **Add variable** for the fingerprint, enter the name and value, and save.

| Environment setting | Enter locally in GitHub |
|---|---|
| Secret `ANDROID_KEYSTORE_BASE64` | Base64 of the exact backed-up .p12 bytes |
| Secret `ANDROID_KEYSTORE_PASSWORD` | Password entered at key creation |
| Secret `ANDROID_KEY_ALIAS` | `habitline-release` |
| Secret `ANDROID_KEY_PASSWORD` | Same password for this PKCS12 key |
| Variable `ANDROID_SIGNING_CERT_SHA256` | `e671183a7d51bd5a7b28e3143d83342720381f4ee7bfd78aea07e471289c3676` |

For the browser form, use a private Windows session with clipboard history and clipboard sync off. This PowerShell command copies the encoded store directly to the clipboard without printing it. Paste into the environment secret field, save, then run `Set-Clipboard -Value ' '` immediately. Enter passwords directly from your password manager.

```powershell
$store = Join-Path $env:LOCALAPPDATA 'HabitlineSigning/habitline-release.p12'
Set-Clipboard -Value ([Convert]::ToBase64String([IO.File]::ReadAllBytes($store)))
```

## Build, test and distribute

1. For each release after code 8, set `PREVIOUS_RELEASE_SHA` in the workflow to the exact last distributed commit, and choose a version code greater than every distributed code. Keep a record of commit, code, public fingerprint and signed APK checksum for each distribution. Keep old artifacts intact.
2. After owner approval to commit and push, select **Actions → Android APK → Run workflow**, choose `habitline_checkpointBranch`, and enable **Build a signed release after verification**. The repository default is the checkpoint branch. A reviewed `android-v*` tag also triggers signing. [Android APK workflow](https://github.com/Aryankbd16/habitline/actions/workflows/android-apk.yml)
3. Gradle produces unsigned release candidates from the baseline and current source. Existing API 26/34 instrumentation, Room, pairing, sync, lint, unit, web and browser checks remain in CI. The protected job signs both release builds, requires one matching signer, verifies the package and increasing packaged codes, and rejects debuggable candidates. Only that step receives key material. It decodes to a mode-restricted temporary file with an exit cleanup trap on an ephemeral hosted runner.
4. On a fresh API 34 emulator the job installs the baseline, checks its installed code, runs `adb install -r` for the current build, and checks the new installed code. For the first cutover this baseline is **rebuilt code 7 signed with the new key**. This test exercises future same-key updates. Old-key phone migration and restoration need their own rehearsal.
5. Distribute only the APK in the successful `habitline-<version>-code<code>-permanent-release-<run>-<attempt>` artifact. The debug artifact is development-only. The one-day unsigned candidate is CI input. Retain the released APK, reported APK checksum and run URL. On a hosted runner with Android build-tools, independently run the following and compare the single signer digest against your offline public certificate.

```bash
sdk="$ANDROID_HOME/build-tools/34.0.0"
"$sdk/apksigner" verify --verbose --print-certs current.apk
"$sdk/aapt" dump badging current.apk
sha256sum current.apk
```

## What a .habitline restore carries

Android **Profile** exports a plaintext archive through the document picker and reads the saved bytes back for verification. Protect it as personal data. The import preview reports counts, conflicts and removals. A compatible merge adds records and skips exact matches. Replacement has a separate confirmation and stores a recovery preimage inside app-private storage. Export any needed recovery preimage separately before uninstalling. [Android backup implementation](../android/app/src/main/java/com/habitline/backup/BackupStore.kt) · [Archive and restore rules](../android/STAGE-F-BACKUP-REPORT.md)

| Area | Restore behavior |
|---|---|
| Tracker and history | Habits and their descriptive fields, dated schedule revisions and archive state, per-habit reminder time and weekday mask, completions with saved dates/times, points and XP, habit relationships, goals and challenges with membership, XP awards/reversals, earned milestone claims and recorded deletions. Original record IDs and portable provenance are retained. |
| Settings and device state | General profile/UI preferences, widget bindings, OS permissions, notification delivery state, scheduled work and local recovery files are outside the export. Check reminders, permissions and widgets separately. The destination has its own active profile. |
| Identity and sync | Android Keystore private pairing key, device certificates, laptop trust/pairing state, session credentials, journals, queued uploads/download progress, acknowledgements, cursors, held changes and conflict-resolution history are outside the archive. A portable tracker row may reflect a pending edit, but it cannot reconstruct the sync operation. The APK publisher key is a separate identity held by the publisher. |

## Primary-phone migration decision

**Keep the working installation in place.** Uninstalling removes its private Room database, app-private recovery files and Android Keystore pairing identity. OS backup is enabled in the manifest, but a successful cross-signer recovery has not been established.

1. Wait for the permanent release, independent certificate comparison, and successful hosted install/update. Keep a verified backup of the signing key.
2. Before a future migration, reconcile the old installation with its paired laptop. Use **Sync Now**, finish pending uploads/downloads and review held changes and conflicts on both sides. If either side reports unresolved state, stop. Export the current tracker and retain independent copies outside app-private storage. Compare their SHA-256 values. Preserve a separate laptop export where applicable.
3. Rehearse on an isolated emulator or spare device. Use a copy of the export, keep production pairing disconnected, open the permanent APK's import preview and compare counts. Restore on that disposable installation, re-export and compare record types, IDs, dates, reminders, completions, points, XP and earned claims. Check representative screens and history. Test fresh pairing against a disposable laptop profile. Resolve blocked imports, conflicts or missing records before proceeding.
4. **Explicit owner approval is required before any primary-phone change.** Only a later, separately approved migration may replace the old installation, restore the verified archive, re-establish permissions/widgets and pair the new device identity. Review initial sync previews for duplicates and deletions before accepting. Retire the old laptop pairing only after reconciliation and verification. Retain the original exports.

## Verification status at preparation

After the owner unlocked the PKCS12 store locally, keytool exported the public certificate for `habitline-release`. Windows certutil reported identical SHA-256 hashes for that export and `habitline-release.cer`. The existing local Node suite passed 61 of 61 with isolated legacy database fixtures. The baseline hosted Android job succeeded, the browser regression failed, and signing was skipped. The revised protected workflow requires a pushed revision, configured environment and a new successful hosted run. A successful signed APK build, same-key install/update, key backup recovery drill and spare-device tracker restore are pending.
