# SongBuddy Mobile Release Signing Pipeline

This directory is the release contract, signing, verification, and handoff system for the
SongBuddy Android app (`com.songbuddy.app`, currently `1.4.1` / `versionCode 6`). It is
stdlib-only Python plus shell calls to the JDK and Android build-tools. It never uploads,
distributes, publishes, generates keys, or rotates keys.

**Current state: preparation only.**

- The three Android contracts are valid and `prepare` is authorized.
- Every real signing identity (`releaseKey`, `testKey`, Play `uploadKey`, and Play
  `appSigningKey`) is recorded as `UNPROVISIONED` / `pending`. Real signing and gated
  handoff stay blocked with a clear error until fingerprints and credentials are
  provisioned in the protected `android-release` environment.
- Upload, testing-channel distribution, and public release are all unauthorized
  (`false`) in every contract.
- iOS is reserved as `not-configured` (`ios-appstore.json`); there is no `mobile/ios`
  project, Apple Distribution certificate, or App Store provisioning profile.

## Stages

| Stage | Command | What it does |
|---|---|---|
| Contract preflight | `check-contracts` | Validates every contract against repository facts, the pinned toolchain, and runtime versions. Rejects unknown keys, typos, mismatched version/package/permissions/App Links, tracked key files, and any `signingConfig` on the release build type. |
| Unsigned build | `build-unsigned` | Runs `npx cap sync android` and `gradlew :app:assembleRelease :app:bundleRelease --no-daemon` after stripping all signing credential variables from the environment. Writes unsigned APK, AAB, and `build-provenance.json`. |
| Release signing | `sign` | Signs one contract-selected artifact in an ephemeral workspace outside the repository, verifies it with the channel's tool, and writes a receipt. Never falls back to a debug key. |
| Re-verification | `verify` | Re-checks the exact artifact bytes against the receipt, contract snapshot, signature, metadata, build provenance, and unsigned artifact chain. |
| Gate | `gate` | Defaults to `--action prepare`. Denies unauthorized actions before verification output is produced; on `prepare`, re-verifies the artifact and source policy and writes an idempotent gate decision. |
| Handoff | `handoff` | Only supports `--action prepare`. Reuses the exact gated artifact/receipt and writes a `pending-submission` manifest. Performs no rebuild, upload, distribution, or publication. |
| Upgrade check | `check-upgrade` | Compares two verified receipts in the same test-channel lineage: application ID, strictly higher `versionCode`, channel, `testChannel`, and signing lineage. |

Outputs under `release/out/` (gitignored):

```
release/out/
  unsigned/app-release-unsigned.apk
  unsigned/app-release.aab
  build-provenance.json
  signed/<contractId>-<versionName>-<versionCode>.<apk|aab>
  receipts/<contractId>-<versionName>-<versionCode>.receipt.json
  gates/<contractId>-<versionName>-<versionCode>.gate.json
  handoff/<contractId>-<versionName>-<versionCode>.handoff.json
```

`release/out/` is ignored by Git and must never be committed. Signed artifacts, receipts,
gate records, and handoff manifests are CI artifacts for review and handoff.

## Release contracts

Each contract is a JSON file in `release/contracts/` whose file name must match its
`contractId`. Contracts pin the application ID, version name/code, SDK levels, source
policy (repository `Unknown-fig/SongBuddy`, allowed ref `refs/heads/main`, clean worktree
required), expected signer identity and fingerprint, permissions, App Links trust
identity, upgrade lineage, authorization booleans, and notes.

| Contract | Platform / channel | Artifact | Signer role (alias) | Upgrade lineage | App Links trust | Status |
|---|---|---|---|---|---|---|
| `android-play.json` | Android `play` (`google-play`) | AAB | `uploadKey` (`songbuddy-upload`) | `appSigningKey` (Google-held) | `appSigningKey` | active, `UNPROVISIONED` |
| `android-direct.json` | Android `direct` (`direct-apk`) | APK | `releaseKey` (`songbuddy-release`) | `releaseKey` | `releaseKey` | active, `UNPROVISIONED` |
| `android-test.json` | Android `internal-test` (`internal-test-apk`) | APK | `testKey` (`songbuddy-test`) | `testKey` | `testKey` (never used for production App Links) | active, `UNPROVISIONED` |
| `ios-appstore.json` | iOS `app-store` (`app-store`) | IPA | Apple Distribution + App Store profile | n/a | n/a | `not-configured` |

### Android Play App Signing: two different keys

`android-play.json` distinguishes:

- **Upload key** (`signing.identity`, role `uploadKey`): signs the AAB in this pipeline.
  It is verified with `jarsigner -verify` and `keytool -printcert -jarfile`.
- **App signing key** (`signing.relatedIdentities.appSigningKey`): held by Google Play
  App Signing. Google re-signs APKs delivered by Play with this key. It is never placed
  in CI. Record its SHA-256 from Play Console > Test and release > Setup > App signing >
  App signing key certificate. The upload key fingerprint must be different from the app
  signing key fingerprint once both are provisioned.

The contract requires the Play App Links/`assetlinks.json` trust identity to be the
**app signing key** (`trustIdentity: "appSigningKey"`), never the upload key. The manifest
currently declares no `autoVerify` App Link intent filters, so `appLinks.configured` is
`false` and `hosts` is empty. If App Links are added later, update the manifest, contract
hosts, and hosted `assetlinks.json` together with the Play-console app signing certificate
SHA-256.

Play upgrades are governed by the Google-held app signing key (plus stable application ID
and increasing `versionCode`). Resetting the upload key through Play Console does not break
installed upgrades; record the new upload key fingerprint in the contract, never rotate a
key silently. The delivered, Play-signed APK cannot be verified from this repository; only
the upload-key-signed AAB is verified locally.

### Non-Play channels

- **Direct APK** (`android-direct`): signed with `zipalign -P 16 4` + `apksigner sign`
  (Signature Scheme v2 required) and re-verified with `apksigner verify --verbose --print-certs`
  plus `zipalign -c -P 16 4`. Upgrades require the same `releaseKey` certificate, same
  application ID, and a higher `versionCode`. Losing the release key means existing
  installs cannot be updated in place; a new application ID or explicit uninstall (data
  loss) is required. The pipeline never auto-rotates.
- **Internal-test APK** (`android-test`): signed with the separate `testKey` (never the
  Android debug certificate, never `releaseKey`/`uploadKey`). This is the compatible
  test-channel lineage used for upgrade testing and data preservation checks. Test keys
  must never be trusted by production `assetlinks.json`.

### iOS contract

`ios-appstore.json` records the expected Team ID, bundle ID `com.songbuddy.app`, Apple
Distribution certificate, App Store provisioning profile (UUID, SHA-256, expiry), and
expected App Store entitlements (`get-task-allow: false`, `beta-reports-active: true`,
`application-identifier`, associated domains). Entitlement validation
(`validate_ios_entitlements`) checks app entitlements against profile entitlements,
expiry, distribution method, and bundle/team identifier.

That contract is currently `not-configured` because no iOS project, certificate, profile,
or macOS codesign environment exists. A local development or simulator install is **not**
App Store distribution and does not validate App Store signing or entitlements. Before
activating it: add the Capacitor iOS project, provision the certificate/profile, record
Team ID and fingerprints/UUID/expiry, pin the iOS toolchain in `release/toolchain.lock.json`,
run entitlement inspection, and update the contract to `active`.

## Pinned toolchain and dependencies

`release/toolchain.lock.json` pins and `check-contracts` verifies:

- Python `3.14.10` (pipeline modules stay compatible with Python 3.10 grammar for CI)
- Node.js `26.14.0`, npm `11.21.3`
- JDK `21` (Temurin in CI; major checked locally)
- Gradle `9.8.2` and `gradle-wrapper.jar` SHA-256
- Android Gradle Plugin `9.4.1`, Google Services plugin `4.5.0`
- compileSdk/targetSdk `37` (`android-37.0`), minSdk `26`, build-tools `36.0.0`
- AndroidX library versions in `mobile/android/variables.gradle`
- Capacitor packages and `mobile/package-lock.json` SHA-256
- GitHub Actions versions used by the release workflow

`app/build.gradle` uses `buildToolsVersion = rootProject.ext.buildToolsVersion`, keeps
`minifyEnabled true`, and must not configure `signingConfig` on the release build type.
The release build is intentionally unsigned. If dependencies change, update the lockfile
pins and `mobile/package-lock.json` hash in `toolchain.lock.json` in the same change.

## Credentials, secrets, and workspace hygiene

Credentials are injected only into the protected `sign` job from the GitHub environment
`android-release` (restrict deployment branches to `main` and add required reviewers).
The repository contains no keystores or passwords and `.gitignore` excludes `*.jks`,
`*.keystore`, `*.p12`, `*.pfx`, `*.mobileprovision`, `*.p8`, and `release/out/`.

| Contract | Secret names (environment `android-release`) | Required key |
|---|---|---|
| `android-test` | `ANDROID_TEST_KEYSTORE_BASE64`, `ANDROID_TEST_STORE_PASSWORD`, `ANDROID_TEST_KEY_PASSWORD` | alias `songbuddy-test`, RSA >= 2048, PKCS12 or JKS, DN must not be `CN=Android Debug` |
| `android-direct` | `ANDROID_RELEASE_KEYSTORE_BASE64`, `ANDROID_RELEASE_STORE_PASSWORD`, `ANDROID_RELEASE_KEY_PASSWORD` | alias `songbuddy-release`, RSA >= 2048 |
| `android-play` | `ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64`, `ANDROID_PLAY_UPLOAD_STORE_PASSWORD`, `ANDROID_PLAY_UPLOAD_KEY_PASSWORD` | alias `songbuddy-upload`, RSA >= 2048 |

Each channel uses a distinct key and distinct secrets. The keystore base64 is the raw
keystore file encoded as base64. Encode it only into the secret store; never print or
commit it. For example (do not run in a logged shell):

```powershell
# Write directly to clipboard or secret store; never echo the result to logs.
[Convert]::ToBase64String([IO.File]::ReadAllBytes("C:\secure\songbuddy-test.p12"))
```

```bash
base64 -w0 /secure/songbuddy-test.p12
```

Local runs map the same variables in the shell's environment, with
`SONGBUDDY_EPHEMERAL_DIR` pointing outside the repository.

During signing the pipeline:

1. Decodes the keystore only into an ephemeral directory outside the repository
   (`SONGBUDDY_EPHEMERAL_DIR` or the system temp directory; a path inside the repo is
   rejected) with owner-only permissions.
2. Runs `keytool` to verify alias, private-key entry, key algorithm/size, non-debug DN,
   and exact expected certificate SHA-256 before signing.
3. Signs private copies inside that workspace (`zipalign` + `apksigner` for APK;
   `jarsigner -sigalg SHA256withRSA -digestalg SHA-256` for AAB).
4. Wipes the workspace in `finally` and on handled termination signals
   (`SIGTERM`, `SIGINT`, `SIGHUP`, `SIGBREAK`), including failure paths and the CI
   `if: always()` cleanup step. `SIGKILL` cannot be caught; CI uses a single-use runner,
   and a leftover local workspace is outside the repo and should be deleted manually.
5. Never writes keystore bytes, passwords, or decoded secrets into receipts, logs, or
   output artifacts. Missing credential variables fail clearly with no fallback.

### Provisioning an identity (one-time, outside CI)

1. Generate each keystore offline on a trusted machine (or import the existing production
   keystore where one already exists). Never generate production keys in CI or this repo.
2. Read the certificate SHA-256 (public fingerprint only) with `keytool -list -v
   -keystore <file> -alias <alias>`. Normalize to 64 lowercase hex characters (no colons).
3. Update the contract's `signing.identity.sha256` and set
   `provisioningStatus: "provisioned"`. For `android-play`, also record the Google Play
   App Signing certificate SHA-256 and `provisioned` status in
   `signing.relatedIdentities.appSigningKey`.
4. Commit the contract on `main` before building; build provenance pins the contract file
   SHA-256, so changing a contract requires a fresh `build-unsigned`.
5. Add the matching base64 keystore and passwords as `android-release` environment secrets.
6. Run the manual workflow (or local pipeline) from a clean `main` commit.

Key rotation and key loss are never automatic: rotating the direct release key or test key
breaks in-place upgrades; a lost direct release key requires a new application ID or an
explicit uninstall (data loss); a Play upload-key reset is done deliberately through Play
Console and then recorded; the Google-held Play app signing key is managed by Google Play,
not this repository.

## Running locally

Requirements: Node 26.14.0 + npm 11.21.3, Python 3.14.10 for the pinned preflight, JDK 21
with `JAVA_HOME` set, and Android SDK with `platforms;android-37.0` and
`build-tools;36.0.0` with `ANDROID_HOME`/`ANDROID_SDK_ROOT` set. `mobile/node_modules`
must come from `npm ci` using the pinned lockfile.

```powershell
cd mobile
npm ci --no-audit --no-fund
cd ..

$env:JAVA_HOME = "C:\path\to\jdk-21"
$env:ANDROID_HOME = "$env:LOCALAPPDATA\Android\Sdk"
$env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
$env:SONGBUDDY_EPHEMERAL_DIR = "$env:TEMP\songbuddy-ephemeral"

python release\release_pipeline.py check-contracts
python release\release_pipeline.py build-unsigned --out release\out
```

`build-unsigned` records source commit/branch/clean state, input tree SHA-256, toolchain
and contract hashes, artifact metadata, and unsigned artifact SHA-256/size. `sign` refuses
dirty provenance, a changed contract, a changed source tree, or an untrusted source ref.

Signing and handoff for one contract (once provisioned and after exporting that channel's
credential variables):

```powershell
python release\release_pipeline.py sign --contract release\contracts\android-test.json --out release\out
python release\release_pipeline.py verify --receipt release\out\receipts\android-test-1.3-4.receipt.json --contract release\contracts\android-test.json
python release\release_pipeline.py gate --contract release\contracts\android-test.json --receipt release\out\receipts\android-test-1.3-4.receipt.json --action prepare --out release\out
python release\release_pipeline.py handoff --contract release\contracts\android-test.json --receipt release\out\receipts\android-test-1.3-4.receipt.json --action prepare --out release\out
```

Re-running `sign`, `gate`, or `handoff` on unchanged valid inputs is an idempotent no-op.
A mismatched existing output is never overwritten.

## End-to-end self-test

`release/selftest.py` creates throwaway RSA keys and throwaway clean Git repositories under
the system temp directory, signs copies of the unsigned artifacts built by
`build-unsigned`, and runs positive and negative checks. It never touches production keys,
the network, or `release/out` receipts.

```powershell
python release\selftest.py --artifacts release\out
```

The 37 checks cover: test APK sign/verify (v2, zipalign), Play AAB sign/verify with a
separate upload key and distinct Google app signing key record, ephemeral workspace
removal, no keystore in the repo, pending submission, idempotent sign/verify/gate/handoff,
handoff without rebuild, denial of unauthorized upload/test distribution/public release,
rejection of same-version upgrade, APK/AAB tamper rejection (including a forged receipt
hash), wrong package ID, debug certificate even when its fingerprint matches the contract,
wrong certificate, `UNPROVISIONED` identity, missing credentials without fallback, dirty
worktree, and untrusted branch.

Unit tests live in `tests/test_release_pipeline.py`:

```powershell
python -m pytest tests\test_release_pipeline.py -q
python -m pytest tests -q
```

## GitHub Actions workflow

`.github/workflows/android-release.yml` is manual `workflow_dispatch` only, runs only from
`refs/heads/main`, and has top-level `permissions: contents: read`:

1. `unsigned-build`: checkout, pinned Python/Node/JDK/Android SDK setup, `npm ci`,
   `check-contracts`, `build-unsigned`; uploads `unsigned-release` artifact. It has no
   `environment`, no secrets, and no signing credentials.
2. `sign`: `needs: unsigned-build`, `environment: android-release`. One step runs for the
   selected contract, with only that contract's three secrets mapped into the step
   environment. It signs in the ephemeral runner-temp workspace; an `if: always()` step
   wipes and verifies removal of that workspace; it uploads `signed-release`.
3. `handoff`: `needs: sign`, no secrets. It downloads the same `signed-release` artifact,
   locates the single receipt for the selected contract, runs `verify`, `gate --action
   prepare`, and `handoff --action prepare` without rebuilding, then uploads
   `release-prepared-<contract>`.

The workflow performs no upload, testing-channel distribution, or public release action.
Because `workflow_dispatch` workflows must exist on the default branch, merge the workflow
to `main` before running it from the Actions tab. Until identities are provisioned, the
`sign` job stops with an `UNPROVISIONED` error.

## Upgrade and negative testing

Upgrade check (receipts must come from the same test-channel lineage; use `--verify` to
re-verify both artifacts/receipts first):

```powershell
python release\release_pipeline.py check-upgrade --verify `
  --previous-receipt <prev.receipt.json> --candidate-receipt <next.receipt.json> `
  --previous-contract <contract-used-for-prev.json> --candidate-contract <contract-used-for-next.json>
```

Each receipt pins the SHA-256 of the contract file used at signing time. Once the repository
contract is bumped for a newer version, recover the earlier contract from Git history with
`git show <prev-receipt.source.commit>:release/contracts/android-test.json > prev-contract.json`
and pass it via `--previous-contract` (use `--candidate-contract` when the candidate contract
is not the file at `--root`). Without an override, `check-upgrade` uses the contract path
recorded in the receipt relative to `--root`; with `--verify`, those same overridden contract
files are passed into `verify_receipt`.

`check-upgrade` requires:

- same `platform: android` and same `applicationId`;
- candidate `versionCode` strictly greater than previous;
- same `upgradeContract.testChannel` and `signingLineage`;
- for `releaseKey`/`testKey`: identical signing certificate and match to each contract's
  expected fingerprint, same channel;
- for Play: both contracts' Google `appSigningKey` provisioned and identical (upload-key
  differences are allowed with a warning because Play re-signs delivered APKs);
- both receipts explicitly non-debug.

The automated selftest checks the negative signing cases and the unit tests cover upgrade
acceptance/rejection for both Play and non-Play lineages. Device/emulator upgrade evidence
recorded for v1.3:

- **Debug-signed data preservation**: a debug-signed v1.3 APK installed over debug-signed
  v1.2 on `emulator-5554` (`adb install -r`), preserving `firstInstallTime` and Local
  Storage `leveldb` files. This proves the app/data upgrade path only; debug identities are
  rejected by the release pipeline.
- **Test-key lineage upgrade (throwaway key, not production)**: two clean temporary Git
  repositories built from v1.2 (`33509c9`) and the v1.3 source tree with matching
  provisioned `android-test` contracts (`1.2`/3 and `1.3`/4) and the same throwaway PKCS12
  test certificate (`SHA-256 b3c0d5447a449ad17a4142fb0f956ef468d24025433b513741565d984d3ec16e`,
  alias `songbuddy-test`) produced signed APKs `ea4f7173f3046daf636e4de0d1515ba7c1618398a717edea850e36a49f92607c`
  (v1.2, `2,993,647` bytes) and
  `274d67332ee28bafb285a28151c01526035155710d5127e4a3c9eef49d3d17f9` (v1.3, `2,997,743`
  bytes). `check-upgrade --verify` with the archived fixture contracts returned
  `COMPATIBLE lineage=testKey versionCode 3 -> 4`. On `emulator-5554` (after uninstalling
  the earlier debug test build, since a different signature cannot update in place), v1.2
  installed and launched with `firstInstallTime=2026-12-27 15:37:21`; `adb install -r` of
  the test-signed v1.3 succeeded with the same `firstInstallTime`, updated
  `lastUpdateTime=2026-12-27 15:38:16`, `versionCode=4`, `versionName=1.3`, and the v1.3
  activity started. The signed release APK is not debuggable and the emulator image blocks
  `adb root`/`run-as`, so release-APK LevelDB files could not be inspected directly;
  package-manager lineage/update preservation is evidenced by the unchanged
  `firstInstallTime` and matching signature, while file-level Local Storage preservation is
  evidenced by the debug-signed upgrade above. Cold WebView rendering of the test-signed
  v1.3 build hit an emulator graphics-pipe stall (`RenderThread` in
  `glCreateProgram_enc`, causing an input-dispatch ANR); v1.3 UI behavior was verified
  separately with the debug-signed build and Playwright. The throwaway key and fixture
  repositories were deleted after capturing this evidence, and the production
  `android-test` contract remains `UNPROVISIONED` / `pending`.

For a real test-channel upgrade once the test identity is provisioned: build/sign the
earlier and candidate releases in the `internal-test` channel with `testKey`, run
`check-upgrade --verify` with the matching contract files, install the previous signed APK
on a disposable emulator/test device, create data, record `firstInstallTime`, install the
candidate with `adb install -r`, and confirm the same `firstInstallTime`, updated
`versionCode`, and preserved app data. Wrong-identifier and debug-certificate artifacts are
separate deliberate negative test artifacts only and must stop before submission; never
distribute or publish them. Never uninstall or rotate a key silently to force an upgrade.

## Evidence and remaining work

Verified locally with the pinned toolchain (JDK 21.0.13.1+2, Android SDK build-tools
36.0.0, platform android-37.0, Node 26.14.0, npm 11.21.3, Python 3.14.10):

- `check-contracts`: PASS for all four contracts and toolchain lock.
- `build-unsigned`: run from clean committed `main` (`dff7ed2`) with provenance
  `dirty=false`, `cleanBeforeBuild=true`, `cleanAfterBuild=true`, `changedDuringBuild=false`,
  and input tree SHA-256 `08e7dcccac9fbe3f19535afc6e33e62b4e6310b5c09a57c778cad8c65113cfbf`.
  It produced unsigned APK (`2,950,848` bytes, SHA-256
  `e98d5202347828f6edd81fef832ea6b76cba75631f62124501a444ad0b343d68`) and AAB
  (`3,389,231` bytes, SHA-256
  `18de4d5a3c45b38fa861701e4268c730f74717288de269819ecb6d3a103ed465`) for `1.3 (4)`
  without changing the Git worktree; the same unsigned hashes were reproduced from the
  clean v1.3 fixture build.
- `release/selftest.py`: 37/37 checks passed with throwaway keys.
- `pytest tests/test_release_pipeline.py`: 23 passed (unit + workflow static checks).
- Full pytest suite: `python -m pytest tests -q` -> 161 passed, 1 warning. Tests do not
  require JDK/Node/Android SDK.
- Test-channel lineage upgrade: `check-upgrade --verify` on the two fixture receipts
  returned `COMPATIBLE lineage=testKey versionCode 3 -> 4`; emulator-5554 test-key-signed
  v1.2 (`3`) -> v1.3 (`4`) `adb install -r` kept `firstInstallTime=2026-12-27 15:37:21`
  and updated `versionCode=4`, `versionName=1.3` (details above).
- `.github/workflows/android-release.yml`: parsed and statically checked locally with
  PyYAML; it has not been executed on GitHub Actions because the workflow is not yet on
  the default branch and real signing identities are not provisioned.

Remaining before a real release preparation run:

1. Provision real signing identities and the `android-release` GitHub environment; record
   fingerprints in contracts and commit.
2. Record the Google Play app signing key fingerprint (Play console) and decide App Links
   hosts if App Links are enabled.
3. Run the workflow from clean `main`; review the signed artifact, receipt, gate, and
   `pending-submission` handoff. Upload/testing distribution/public release remain
   separate, explicitly authorized actions not performed by this pipeline.
4. iOS needs a Capacitor iOS project, Apple certificates/profiles, a macOS signing runner,
   and an active contract before any App Store preparation.
