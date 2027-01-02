# Android signing governance

The [public registry](android-signing-registry.json) is the release gate for every distributed Android package. Review registry, signer, workflow and Gradle changes together. Never commit signing material, passwords, encoded stores, secrets or personal backups. Treat any unknown identity or lost key as a recovery incident. Stop distribution and locate a verified copy. Never regenerate an existing identity.

A package's signing identity is immutable for ordinary updates. Require a matching signer, an increasing version code, a supported data upgrade and owner approval. A different identity requires an explicit migration plan. APK hashes can differ across builds signed by the same key. Record both hashes and check the package before distribution.

| Package | Distribution policy |
| --- | --- |
| `com.habitline` | Permanent production signer from code 8. Keep the separate historical debug cutover plan. |
| `com.habitline.preview` | Retired. Preserve installed data. No further builds. |
| `com.habitline.preview2` | Release-derived isolated app. Inherits secure networking and disables automatic backup. Keep the old app during migration. |

Local `assembleDebug` stays developer-only. The instrumentation package `com.habitline.test` is test-only. Gradle release outputs are unsigned intermediates. Only approved workflow APKs with matching evidence qualify for distribution.

## Owner procedure

Use a private Windows PowerShell window with JDK 17. Never send a password, key, or encoded keystore through chat. Keep unique passwords in a password manager separate from the backups. Use PKCS12 with the same password for that store and its key. Use the same shell for subsequent steps. Stop on any error.

### Verify production first

```powershell
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:LOCALAPPDATA 'HabitlineSigning'
$signingAlias = 'habitline-release'
$pin = 'e671183a7d51bd5a7b28e3143d83342720381f4ee7bfd78aea07e471289c3676'
function Confirm-HabitlineStore([string]$Path, [string]$KeyName, [string]$Expected) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'Missing store. Recover the original.' }
    keytool -list -v -storetype PKCS12 -keystore $Path -alias $KeyName
    if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect key' }
    if ((Read-Host 'After authenticated inspection, type YES only for PrivateKeyEntry') -cne 'YES') { throw 'Stop' }
    $publicFile = Join-Path $dir ([guid]::NewGuid().ToString() + '.cer')
    keytool -exportcert -storetype PKCS12 -keystore $Path -alias $KeyName -file $publicFile
    if ($LASTEXITCODE -ne 0) { throw 'Certificate export failed' }
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $publicFile).Hash.ToLowerInvariant()
    if ($Expected -and $digest -ne $Expected) { throw 'Signer mismatch. Stop and investigate.' }
    java android/ci/VerifySigningStore.java $Path $KeyName $digest
    if ($LASTEXITCODE -ne 0) { throw 'Private-key signing challenge failed' }
    Write-Host "Public certificate SHA-256 $digest"
    Remove-Item -LiteralPath $publicFile
}
$store = Join-Path $dir "$signingAlias.p12"
Confirm-HabitlineStore $store $signingAlias $pin
```

Enter the password at each hidden prompt. Reject an integrity warning or a different alias, fingerprint, entry type or validity period. Complete the backup drill below for production before switching identities.

### Create Preview 2 once

Proceed only after the production check and a review of all existing key custody locations. If any Preview 2 identity already exists, recover and verify it. Use this block exclusively for first issuance. A failed attempt requires investigation before proceeding.

```powershell
$signingAlias = 'habitline-preview2'
$store = Join-Path $dir "$signingAlias.p12"
if (Test-Path -LiteralPath $store) { throw 'Existing store. Stop.' }
$registry = Get-Content -Raw 'docs/android-signing-registry.json' | ConvertFrom-Json
if ($registry.preview2.status -ne 'pending-key' -or $registry.preview2.sha256) { throw 'Identity already registered' }
keytool -genkeypair -storetype PKCS12 -keystore $store -alias $signingAlias -keyalg RSA -keysize 4096 -sigalg SHA256withRSA -validity 36500 -dname 'CN=Habitline Preview 2'
if ($LASTEXITCODE -ne 0) { throw 'Generation failed' }
Confirm-HabitlineStore $store $signingAlias ''
$pin = (Read-Host 'Enter the verified public SHA-256 without colons').ToLowerInvariant()
if ($pin -notmatch '^[a-f0-9]{64}$') { throw 'Invalid pin' }
Confirm-HabitlineStore $store $signingAlias $pin
```

Check the keytool certificate against the independent DER digest. Record the creation date and pin immediately. Set `storeVerified` only after authenticated inspection. Verify that the Preview 2 fingerprint differs from every other identity.

### Restore two encrypted backups per key

Copy the original encrypted PKCS12 onto two separate encrypted storage devices with independent failure domains. Keep one offline. Use fresh directories. Run the following twice per identity, once for each device. Keep the original available for comparison. Enter the directory on the mounted encrypted volume when prompted.

```powershell
$destination = Read-Host 'Existing private directory on the selected encrypted device'
$copy = Join-Path $destination "$signingAlias.p12"
[IO.File]::Copy($store,$copy,$false)
$restored = Join-Path $dir ([guid]::NewGuid().ToString() + '.p12')
[IO.File]::Copy($copy,$restored,$false)
try {
    if ((Get-FileHash -LiteralPath $restored).Hash -ne (Get-FileHash -LiteralPath $store).Hash) { throw 'Backup bytes differ' }
    Confirm-HabitlineStore $restored $signingAlias $pin
} finally {
    Remove-Item -LiteralPath $restored
}
```

Only after each successful restore append a public entry to `restoredBackups` with `storage` equal to `primary` or `independent`, ISO `date`, and certificate `sha256`. Keep storage paths and recovery details private. Repeat after storage changes and before relying on recovered material.

## CI controls and approval

Restrict each environment to `habitline_checkpointBranch`. Production uses the sole maintainer's manual dispatch with the exact reviewed SHA and the branch-restricted GitHub Environment. Preview 2 distribution still requires independent environment review. Keep signing secrets exclusively in their designated environment. Configure the four environment secret names using the indicated prefix plus `_KEYSTORE_BASE64`, `_KEYSTORE_PASSWORD`, `_KEY_ALIAS`, `_KEY_PASSWORD`. Set the public environment variable to the registry digest.

| Environment | Prefix | Variable | Manual input |
| --- | --- | --- | --- |
| android-release | ANDROID | ANDROID_SIGNING_CERT_SHA256 | signed_release |
| android-preview2 | PREVIEW2 | PREVIEW2_SIGNING_CERT_SHA256 | signed_preview2 |

Use the secure environment form procedure in [the migration guide](ANDROID_PERMANENT_SIGNING_AND_MIGRATION.md). Disposable emulator builds use the standard development signer and compare its certificate with the actual test APK. No signing secrets are required for ordinary CI.

Enter the reviewed checkpoint SHA in `reviewed_sha` and choose exactly one signing input. The workflow requires both regression jobs, stages unsigned candidates for one day, and checks the signed result against the registry and environment. Production checks installation on API 34 and performs an in-place update when there is an established same-key baseline. Ordinary CI runs Preview 2 UI tests with the emulator-only signer. For separate Preview 2 distribution, record both backup restores, set the identity to `validation`, and verify two successful signing executions with different run IDs.

For Preview 2, record each verified run in `verifiedRuns` with string `run` and certificate `sha256` and retain its Actions evidence. Review the run commit, signature schemes, version, package and signer before approving the registry change to `approved`. Archive evidence alongside each distributed APK. For later releases increase the version code and review the previous distribution metadata for the same package.

For Preview 2 migration, export and verify a private portable archive from legacy Preview, rehearse merge and re-export on an isolated device, then compare history, ledger and milestones. Keep the old installation. Establish fresh pairing separately and review reconciliation before any sync. A tracker export excludes Keystore identities and sync cursors.


## Local builds and credential recovery

Use the private PowerShell procedures above from the repository root. Once the matching PKCS12 is authenticated and the backups are verified, run the following command for the desired identity. The setup script creates a new user-restricted plaintext dotenv file and prompts without echo. Keep it on encrypted storage. A pre-existing file causes the script to stop.

```powershell
.\android\ci\configure-local-signing.ps1 -Target production
# For the separate Preview 2 store:
.\android\ci\configure-local-signing.ps1 -Target preview2
```

Production uses the root .env and Preview 2 uses .env.preview2. Follow .env.example for literal, single-line values. Environment variables override individual fields. No shell expansion or interpolation occurs. Use JDK 17, Python 3, authenticated gh and Android Build Tools 34.0.0. Run android/gradlew.bat -p android :app:assembleRelease or :app:assemblePreview2. Use the -verified.apk output for local verification only. Distribute through the approved workflow. Gradle delegates credential handling to a separate signing process. Do not use environment-dumping diagnostics.

The production pin matches the known public certificates. The current Windows key can sign but reports no export permission. The original PKCS12 password, authenticated store access and restored backups are unverified. Keep the existing identity. The owner can later run the mutually exclusive verify_production_credentials input from the checkpoint branch with the reviewed SHA. It signs and verifies in a temporary directory and emits only the public result. A successful probe demonstrates hosted key access only.

Keep the environment branch allowlist restricted to `habitline_checkpointBranch`. For a tagged release, dispatch on that branch with `release_tag` set to an existing `android-v` tag pointing to the same reviewed commit. The gate needs read access to environment metadata and Actions evidence.

Record lastDistribution in the public registry only after reviewing actual distribution history. Require package, versionCode, versionName, signed APK SHA-256 (apkSHA256), run ID (run) and artifact name (artifact). Retain the original approved APK. For a verified first distribution record package, versionCode 0 and firstDistribution true. Absence of artifacts alone cannot establish first distribution. The signed prior APK must match the recorded digest and signer before a hosted update test. If a different historical signer was distributed, review the migration separately. Never fabricate a baseline. Revisit this record before every release.

For `2.0`, the last official Production distribution is `1.9-smart-habits` (code 11), recorded with its exact published artifact and signed APK SHA-256. The separate `signedUpgradeBaseline` remains the retained signed `1.8-evolution` (code 10) upgrade-validation candidate. Verify its exact checkpoint commit, run, attempt, artifact ID, checksum, signing evidence, and original successful upgrade and upload steps. If either retained artifact becomes unavailable, stop and review the baseline provenance before proceeding.

The **Android signed upgrade validation** workflow takes the reviewed checkpoint SHA and its Android APK push run ID. Its first job requires both exact-commit regression gates to pass before the signing job starts. The original code 11 validation used its exact signed candidate for code 9 and code 10 in-place upgrades on separate hosted API 34 emulators. For the code 12 Production publication, the release gate independently verifies the published code 11 APK and retained code 10 signed baseline, then tests both upgrades to the exact code 12 candidate on separate hosted API 34 emulators. Publication remains gated on successful Android and web regressions and an unchanged candidate checksum.

The maintainer identified Production code 7 as the last installed build and confirmed it was signed by the historical ephemeral debug key. The registry records its Actions artifact as version history. Code 8 uses the existing permanent certificate and requires a separately managed replacement installation for devices on code 7. After permanent code 8 is distributed, update the registry to its actual signed APK and drop the legacy signer transition field.
