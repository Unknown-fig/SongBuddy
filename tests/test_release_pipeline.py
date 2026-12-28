"""Unit tests for the SongBuddy mobile release pipeline (no JDK/network required)."""
from __future__ import annotations

import copy
import datetime as _dt
import subprocess
from pathlib import Path

import pytest

from release import common as K
from release import contracts as C
from release import release_pipeline as P

ROOT = Path(__file__).resolve().parent.parent
CONTRACTS = ROOT / "release" / "contracts"
CONTRACT_NAMES = ("android-play", "android-direct", "android-test", "ios-appstore")
VALID_CERT_A = "1" * 64
VALID_CERT_B = "2" * 64


@pytest.fixture(scope="module")
def contracts():
    return {name: K.read_json(CONTRACTS / f"{name}.json") for name in CONTRACT_NAMES}


def _clone(data):
    return copy.deepcopy(data)


def _good_android_metadata(contract):
    app = contract["application"]
    return {
        "packageId": app["packageId"],
        "versionName": app["versionName"],
        "versionCode": app["versionCode"],
        "minSdk": app["minSdk"],
        "targetSdk": app["targetSdk"],
        "compileSdk": app["compileSdk"],
        "permissions": sorted(contract["permissions"]["permitted"]),
        "source": "unit-test",
    }


def _receipt(contract, version_code, cert, *, package=None, debug=False):
    pkg = package or contract["application"]["packageId"]
    role = contract["signing"]["identity"]["role"] if "identity" in contract["signing"] else "uploadKey"
    return {
        "platform": "android",
        "contractId": contract["contractId"],
        "signing": {"certificateSha256": cert, "debugCertificate": debug, "role": role},
        "metadata": {
            "packageId": pkg,
            "versionCode": version_code,
            "versionName": contract["application"]["versionName"],
        },
    }


# ---------------------------------------------------------------------------
# Contracts + repository facts + toolchain pins
# ---------------------------------------------------------------------------

def test_repository_contracts_and_toolchain_pins_pass():
    report = P.evaluate_repo_contracts(ROOT, include_runtime=False)
    assert report["ok"] is True, report["contracts"] + [report["toolchain"], report["repoFacts"]["problems"]]
    assert {r["contractId"] for r in report["contracts"]} == set(CONTRACT_NAMES)
    by_id = {r["contractId"]: r for r in report["contracts"]}
    assert by_id["ios-appstore"]["details"]["status"] == "not-configured"
    for cid in ("android-play", "android-direct", "android-test"):
        assert by_id[cid]["details"]["status"] == "active"
        assert by_id[cid]["details"]["authorization"]["prepare"] is True


def test_each_contract_is_structurally_valid(contracts):
    for name, contract in contracts.items():
        assert C.validate_contract_data(contract, filename=f"{name}.json") == []


def test_unknown_contract_keys_are_rejected(contracts):
    bad = _clone(contracts["android-direct"])
    bad["signing"]["identity"]["fingerprint"] = VALID_CERT_A
    errors = C.validate_contract_data(bad, filename="android-direct.json")
    assert any("unknown keys" in e for e in errors)


def test_contract_filename_must_match_contract_id(contracts):
    errors = C.validate_contract_data(_clone(contracts["android-direct"]), filename="android-play.json")
    assert any("must match file name" in e for e in errors)


def test_play_upload_key_and_app_signing_key_are_recorded_separately(contracts):
    play = contracts["android-play"]
    assert play["signing"]["identity"]["role"] == "uploadKey"
    rel = play["signing"]["relatedIdentities"]["appSigningKey"]
    assert rel["role"] == "appSigningKey"
    assert "Google Play" in rel["owner"]
    assert play["appLinks"]["trustIdentity"] == "appSigningKey"

    bad = _clone(play)
    bad["signing"]["identity"]["sha256"] = VALID_CERT_A
    bad["signing"]["identity"]["provisioningStatus"] = "provisioned"
    bad["signing"]["relatedIdentities"]["appSigningKey"]["sha256"] = VALID_CERT_A
    bad["signing"]["relatedIdentities"]["appSigningKey"]["provisioningStatus"] = "provisioned"
    errors = C.validate_contract_data(bad, filename="android-play.json")
    assert any("distinct from the upload key" in e for e in errors)

    ok = _clone(bad)
    ok["signing"]["relatedIdentities"]["appSigningKey"]["sha256"] = VALID_CERT_B
    assert C.validate_contract_data(ok, filename="android-play.json") == []


def test_non_play_contracts_must_not_record_app_signing_key(contracts):
    bad = _clone(contracts["android-direct"])
    bad["signing"]["relatedIdentities"] = _clone(contracts["android-play"]["signing"]["relatedIdentities"])
    errors = C.validate_contract_data(bad, filename="android-direct.json")
    assert any("only the Play channel" in e for e in errors)


def test_debug_certificates_are_never_allowed(contracts):
    for name in ("android-play", "android-direct", "android-test"):
        bad = _clone(contracts[name])
        bad["signing"]["allowDebugCertificate"] = True
        errors = C.validate_contract_data(bad, filename=f"{name}.json")
        assert any("allowDebugCertificate" in e for e in errors)


def test_provisioning_status_and_fingerprint_must_agree(contracts):
    bad = _clone(contracts["android-direct"])
    bad["signing"]["identity"]["sha256"] = K.UNPROVISIONED
    bad["signing"]["identity"]["provisioningStatus"] = "provisioned"
    assert any("provisioned" in e for e in C.validate_contract_data(bad, filename="android-direct.json"))
    bad["signing"]["identity"]["sha256"] = VALID_CERT_A
    bad["signing"]["identity"]["provisioningStatus"] = "pending"
    assert any("pending" in e for e in C.validate_contract_data(bad, filename="android-direct.json"))


def test_authorization_booleans_and_public_release_dependency(contracts):
    bad = _clone(contracts["android-direct"])
    bad["authorization"]["publicRelease"] = True
    errors = C.validate_contract_data(bad, filename="android-direct.json")
    assert any("publicRelease cannot be true" in e for e in errors)
    bad2 = _clone(contracts["android-direct"])
    bad2["authorization"]["upload"] = "yes"
    assert any("must be a boolean" in e for e in C.validate_contract_data(bad2, filename="android-direct.json"))


def test_app_links_trust_identity_is_channel_specific(contracts):
    bad = _clone(contracts["android-play"])
    bad["appLinks"]["trustIdentity"] = "uploadKey"
    errors = C.validate_contract_data(bad, filename="android-play.json")
    assert any("assetlinks must trust 'appSigningKey'" in e for e in errors)
    bad_test = _clone(contracts["android-test"])
    bad_test["appLinks"]["configured"] = True
    bad_test["appLinks"]["hosts"] = ["songbuddy.example"]
    errors = C.validate_contract_data(bad_test, filename="android-test.json")
    assert any("never configure App Links" in e for e in errors)


def test_permission_lists_must_be_consistent(contracts):
    bad = _clone(contracts["android-direct"])
    bad["permissions"]["permitted"] = ["android.permission.INTERNET"]
    errors = C.validate_contract_data(bad, filename="android-direct.json")
    assert any("not in permitted list" in e for e in errors)


def test_expected_permissions_match_manifest_and_permitted_list(contracts):
    facts = C.repo_facts(ROOT)
    lock = K.read_json(ROOT / "release/toolchain.lock.json")
    assert facts["manifestPermissions"] == [
        "android.permission.ACCESS_FINE_LOCATION",
        "android.permission.ACCESS_LOCAL_NETWORK",
        "android.permission.BLUETOOTH",
        "android.permission.BLUETOOTH_ADMIN",
        "android.permission.BLUETOOTH_CONNECT",
        "android.permission.BLUETOOTH_SCAN",
        "android.permission.FOREGROUND_SERVICE",
        "android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK",
        "android.permission.INTERNET",
        "android.permission.POST_NOTIFICATIONS",
        "android.permission.REQUEST_INSTALL_PACKAGES",
        "android.permission.WAKE_LOCK",
    ]
    assert facts["manifestAutoVerifyAppLinks"] is False
    for name in ("android-play", "android-direct", "android-test"):
        errors, _ = C.validate_contract_against_facts(contracts[name], facts, lock)
        assert errors == []
        bad = _clone(contracts[name])
        bad["permissions"]["expectedDeclared"] = ["android.permission.INTERNET"]
        errors, _ = C.validate_contract_against_facts(bad, facts, lock)
        assert any("expectedDeclared" in e for e in errors)


def test_repo_facts_detect_version_and_release_signing_config_drift(contracts):
    facts = copy.deepcopy(C.repo_facts(ROOT))
    lock = K.read_json(ROOT / "release/toolchain.lock.json")
    bad = _clone(contracts["android-direct"])
    bad["application"]["versionCode"] += 1
    errors, _ = C.validate_contract_against_facts(bad, facts, lock)
    assert any("versionCode" in e for e in errors)

    drifted = copy.deepcopy(facts)
    drifted["buildGradle"]["releaseHasSigningConfig"] = True
    errors, _ = C.validate_contract_against_facts(contracts["android-direct"], drifted, lock)
    assert any("signingConfig" in e for e in errors)

    drifted2 = copy.deepcopy(facts)
    drifted2["manifestAutoVerifyAppLinks"] = True
    errors, _ = C.validate_contract_against_facts(contracts["android-direct"], drifted2, lock)
    assert any("appLinks.configured" in e for e in errors)


def test_toolchain_lock_pins_actual_files():
    lock = K.read_json(ROOT / "release/toolchain.lock.json")
    errors = C.validate_toolchain(ROOT)[1]
    assert errors == []
    assert lock["gradle"]["version"] == "9.8.2"
    assert lock["android"]["agpVersion"] == "9.4.1"
    assert lock["android"]["buildToolsVersion"] == "36.0.0"
    assert lock["android"]["compileSdkPlatform"] == "android-37.0"
    assert lock["capacitor"]["packages"]["@capacitor/android"] == "9.2.1"


# ---------------------------------------------------------------------------
# Metadata + entitlements
# ---------------------------------------------------------------------------

def test_metadata_evaluation_rejects_wrong_identity_version_and_permissions(contracts):
    direct = contracts["android-direct"]
    good = _good_android_metadata(direct)
    assert C.evaluate_metadata(good, direct) == []

    wrong_pkg = dict(good, packageId="com.songbuddy.wrong")
    assert any("packageId" in e for e in C.evaluate_metadata(wrong_pkg, direct))

    wrong_ver = dict(good, versionCode=good["versionCode"] + 1)
    assert any("versionCode" in e for e in C.evaluate_metadata(wrong_ver, direct))

    wrong_name = dict(good, versionName="9.9")
    assert any("versionName" in e for e in C.evaluate_metadata(wrong_name, direct))

    extra_perm = dict(good, permissions=sorted(good["permissions"] + ["android.permission.CAMERA"]))
    assert any("outside the contract permitted list" in e for e in C.evaluate_metadata(extra_perm, direct))

    missing_perm = dict(good, permissions=["android.permission.INTERNET"])
    assert any("missing expected declared permissions" in e for e in C.evaluate_metadata(missing_perm, direct))


def test_ios_entitlements_inspection():
    today = _dt.date(2026, 12, 27)
    profile = {
        "application-identifier": "ABCDE12345.com.songbuddy.app",
        "get-task-allow": False,
        "beta-reports-active": True,
        "com.apple.developer.associated-domains": ["applinks:songbuddy.example"],
    }
    app = {
        "application-identifier": "ABCDE12345.com.songbuddy.app",
        "get-task-allow": False,
        "beta-reports-active": True,
        "com.apple.developer.associated-domains": ["applinks:songbuddy.example"],
    }
    assert C.validate_ios_entitlements(profile, app, "app-store", "2099-01-01", today=today, bundle_id="com.songbuddy.app") == []

    dev = dict(app, **{"get-task-allow": True})
    errors = C.validate_ios_entitlements(profile, dev, "app-store", "2099-01-01", today=today)
    assert any("get-task-allow" in e for e in errors)

    errors = C.validate_ios_entitlements(profile, app, "app-store", "2020-01-01", today=today)
    assert any("expired" in e for e in errors)

    no_beta = dict(app, **{"beta-reports-active": False})
    errors = C.validate_ios_entitlements(profile, no_beta, "app-store", "2099-01-01", today=today)
    assert any("beta-reports-active" in e for e in errors)

    extra_ent = dict(app, **{"com.apple.developer.icloud-services": ["CloudKit"]})
    errors = C.validate_ios_entitlements(profile, extra_ent, "app-store", "2099-01-01", today=today)
    assert any("not permitted by the provisioning profile" in e for e in errors)

    mismatch = dict(app, **{"com.apple.developer.associated-domains": ["applinks:other.example"]})
    errors = C.validate_ios_entitlements(profile, mismatch, "app-store", "2099-01-01", today=today)
    assert any("does not match profile" in e for e in errors)

    errors = C.validate_ios_entitlements(profile, app, "development", "2099-01-01", today=today)
    assert any("distributionMethod" in e for e in errors)


def test_reserved_ios_contract_is_not_configured_but_active_one_checks_profile(contracts):
    ios = contracts["ios-appstore"]
    assert ios["status"] == "not-configured"
    assert ios["authorization"] == {"prepare": False, "testDistribution": False, "upload": False, "publicRelease": False}
    assert "simulator" in ios["notes"].lower()

    active = _clone(ios)
    active["status"] = "active"
    active["statusReason"] = "not used when active"
    active["signing"]["teamId"] = "ABCDE12345"
    active["signing"]["signingCertificate"].update({"sha256": VALID_CERT_A, "provisioningStatus": "provisioned"})
    active["signing"]["provisioningProfile"].update({
        "uuid": "11111111-2222-3333-4444-555555555555",
        "sha256": VALID_CERT_B,
        "expiresOn": "2099-01-01",
        "provisioningStatus": "provisioned",
        "expectedEntitlements": {
            "application-identifier": "ABCDE12345.com.songbuddy.app",
            "get-task-allow": False,
            "beta-reports-active": True,
        },
    })
    active["signing"]["appEntitlements"] = {
        "application-identifier": "ABCDE12345.com.songbuddy.app",
        "get-task-allow": False,
        "beta-reports-active": True,
    }
    active["authorization"]["prepare"] = True
    errors = C.validate_contract_data(active, filename="ios-appstore.json")
    assert not any("entitlement" in e.lower() or "application-identifier" in e for e in errors), errors

    # App Store entitlement mismatch against profile / team ID
    bad = _clone(active)
    bad["signing"]["appEntitlements"]["get-task-allow"] = True
    assert any("get-task-allow" in e for e in C.validate_contract_data(bad, filename="ios-appstore.json"))
    bad2 = _clone(active)
    bad2["signing"]["appEntitlements"]["application-identifier"] = "ZZZZZ99999.com.songbuddy.app"
    assert any("application-identifier" in e for e in C.validate_contract_data(bad2, filename="ios-appstore.json"))

    # An unconfigured contract cannot authorize actions.
    bad3 = _clone(ios)
    bad3["authorization"]["prepare"] = True
    assert any("not-configured contract cannot authorize" in e for e in C.validate_contract_data(bad3, filename="ios-appstore.json"))


# ---------------------------------------------------------------------------
# Upgrade compatibility
# ---------------------------------------------------------------------------

def test_upgrade_non_play_requires_same_application_and_certificate_with_higher_version_code(contracts):
    prev_contract = _clone(contracts["android-direct"])
    prev_contract["signing"]["identity"].update({"sha256": VALID_CERT_A, "provisioningStatus": "provisioned"})
    cand_contract = _clone(prev_contract)
    prev_code = prev_contract["application"]["versionCode"]
    cand_code = prev_code + 1
    cand_contract["application"]["versionCode"] = cand_code
    prev_rcpt = _receipt(prev_contract, prev_code, VALID_CERT_A)
    cand_rcpt = _receipt(cand_contract, cand_code, VALID_CERT_A)

    ok = C.evaluate_upgrade(prev_rcpt, cand_rcpt, prev_contract, cand_contract)
    assert ok["compatible"] is True and ok["errors"] == []
    assert ok["lineage"] == "releaseKey"

    bad_cert = C.evaluate_upgrade(prev_rcpt, _receipt(cand_contract, cand_code, VALID_CERT_B), prev_contract, cand_contract)
    assert bad_cert["compatible"] is False
    assert any("signing certificate changed" in e for e in bad_cert["errors"])

    bad_version = C.evaluate_upgrade(prev_rcpt, _receipt(cand_contract, prev_code, VALID_CERT_A), prev_contract, cand_contract)
    assert bad_version["compatible"] is False
    assert any("must be greater" in e for e in bad_version["errors"])

    bad_pkg = C.evaluate_upgrade(prev_rcpt, _receipt(cand_contract, cand_code, VALID_CERT_A, package="com.songbuddy.other"), prev_contract, cand_contract)
    assert bad_pkg["compatible"] is False
    assert any("applicationId changed" in e for e in bad_pkg["errors"])

    test_contract = _clone(cand_contract)
    test_contract["channel"] = "internal-test"
    test_contract["signing"]["identity"]["role"] = "testKey"
    mixed = C.evaluate_upgrade(prev_rcpt, _receipt(test_contract, cand_code, VALID_CERT_A), prev_contract, test_contract)
    assert mixed["compatible"] is False
    assert any("one channel/lineage" in e for e in mixed["errors"])

    debug = C.evaluate_upgrade(prev_rcpt, _receipt(cand_contract, cand_code, VALID_CERT_A, debug=True), prev_contract, cand_contract)
    assert debug["compatible"] is False
    assert any("not explicitly non-debug" in e for e in debug["errors"])


def test_upgrade_play_uses_app_signing_key_not_upload_key(contracts):
    prev_contract = _clone(contracts["android-play"])
    prev_contract["signing"]["identity"].update({"sha256": VALID_CERT_A, "provisioningStatus": "provisioned"})
    prev_contract["signing"]["relatedIdentities"]["appSigningKey"].update({"sha256": "a" * 64, "provisioningStatus": "provisioned"})
    cand_contract = _clone(prev_contract)
    prev_code = prev_contract["application"]["versionCode"]
    cand_code = prev_code + 1
    cand_contract["application"]["versionCode"] = cand_code
    cand_contract["signing"]["identity"]["sha256"] = VALID_CERT_B  # upload key reset in Play Console

    prev_rcpt = _receipt(prev_contract, prev_code, VALID_CERT_A)
    cand_rcpt = _receipt(cand_contract, cand_code, VALID_CERT_B)
    ok = C.evaluate_upgrade(prev_rcpt, cand_rcpt, prev_contract, cand_contract)
    assert ok["compatible"] is True, ok["errors"]
    assert any("upload-key signatures differ" in w for w in ok["warnings"])

    changed_app_key = _clone(cand_contract)
    changed_app_key["signing"]["relatedIdentities"]["appSigningKey"]["sha256"] = "b" * 64
    bad = C.evaluate_upgrade(prev_rcpt, cand_rcpt, prev_contract, changed_app_key)
    assert bad["compatible"] is False
    assert any("Play app signing key changed" in e for e in bad["errors"])

    pending_app_key = _clone(cand_contract)
    pending_app_key["signing"]["relatedIdentities"]["appSigningKey"].update({"sha256": K.UNPROVISIONED, "provisioningStatus": "pending"})
    unverified = C.evaluate_upgrade(prev_rcpt, cand_rcpt, prev_contract, pending_app_key)
    assert unverified["compatible"] is False
    assert any("cannot be verified" in e for e in unverified["errors"])


# ---------------------------------------------------------------------------
# Source policy + handoff payload
# ---------------------------------------------------------------------------

def _git(cwd, *args):
    proc = subprocess.run(["git", "-C", str(cwd), *args], capture_output=True, text=True)
    assert proc.returncode == 0, proc.stderr
    return proc.stdout.strip()


def _make_git_repo(tmp_path, contracts, monkeypatch):
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-b", "main")
    _git(repo, "config", "user.email", "test@songbuddy.invalid")
    _git(repo, "config", "user.name", "SongBuddy Test")
    (repo / "file.txt").write_text("trusted\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", "initial")
    _git(repo, "remote", "add", "origin", "https://github.com/Unknown-fig/SongBuddy.git")
    monkeypatch.delenv("GITHUB_REF", raising=False)
    monkeypatch.delenv("GITHUB_SHA", raising=False)
    contract = _clone(contracts["android-direct"])
    return repo, contract


def test_source_policy_requires_trusted_branch_and_clean_worktree(tmp_path, contracts, monkeypatch):
    repo, contract = _make_git_repo(tmp_path, contracts, monkeypatch)
    ok = C.check_source_policy(repo, contract)
    assert ok["ok"] is True and ok["matchedRef"] == "refs/heads/main"

    # A side branch pointing at the same commit as main must not be treated as trusted.
    _git(repo, "checkout", "-b", "feature/side")
    side = C.check_source_policy(repo, contract)
    assert side["ok"] is False
    assert any("not on an allowed trusted ref" in p for p in side["problems"])

    # Dirty worktree on main fails even if branch is trusted.
    _git(repo, "checkout", "main")
    (repo / "untracked.txt").write_text("dirty\n", encoding="utf-8")
    dirty = C.check_source_policy(repo, contract)
    assert dirty["ok"] is False
    assert any("not clean" in p for p in dirty["problems"])
    (repo / "untracked.txt").unlink()
    assert C.check_source_policy(repo, contract)["ok"] is True


def test_source_policy_detached_head_accepts_only_ancestor_of_origin_main_or_matching_github_ref(tmp_path, contracts, monkeypatch):
    repo, contract = _make_git_repo(tmp_path, contracts, monkeypatch)
    main_sha = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "--detach", main_sha)
    detached = C.check_source_policy(repo, contract)
    assert detached["ok"] is False, "detached commit without origin/main or matching GITHUB_REF must fail"

    _git(repo, "update-ref", "refs/remotes/origin/main", main_sha)
    by_remote = C.check_source_policy(repo, contract)
    assert by_remote["ok"] is True and by_remote["matchedRef"] == "refs/heads/main"

    # A detached commit not contained in origin/main is rejected.
    _git(repo, "checkout", "main")
    (repo / "file.txt").write_text("untrusted change\n", encoding="utf-8")
    _git(repo, "add", "-A")
    _git(repo, "commit", "-m", "untrusted side commit")
    untrusted_sha = _git(repo, "rev-parse", "HEAD")
    _git(repo, "checkout", "--detach", untrusted_sha)
    rejected = C.check_source_policy(repo, contract)
    assert rejected["ok"] is False

    # Explicit CI metadata only works when both ref and sha match.
    monkeypatch.setenv("GITHUB_REF", "refs/heads/main")
    monkeypatch.setenv("GITHUB_SHA", untrusted_sha)
    assert C.check_source_policy(repo, contract)["ok"] is True
    monkeypatch.setenv("GITHUB_SHA", "0" * 40)
    assert C.check_source_policy(repo, contract)["ok"] is False


def test_handoff_payload_keeps_submission_pending_even_if_upload_is_authorized(contracts, tmp_path):
    contract = _clone(contracts["android-test"])
    receipt = {
        "contract": {"path": "release/contracts/android-test.json", "sha256": "e" * 64},
        "source": {"commit": "a" * 40, "matchedRef": "refs/heads/main"},
        "toolchain": {"gradleVersion": "9.8.2"},
        "signing": {
            "role": "testKey", "kind": "test", "scheme": "apk", "verificationTool": "apksigner",
            "signerCount": 1, "certificateSha256": VALID_CERT_A, "certificateDn": "CN=Test",
            "jarVerified": False, "schemes": {"v2": True}, "zipalignVerified": True,
        },
        "relatedIdentities": {},
        "submission": {"status": "pending"},
    }
    summary = {
        "receipt": receipt,
        "receiptPath": tmp_path / "out" / "receipts" / "r.json",
        "artifactPath": tmp_path / "out" / "signed" / "a.apk",
        "artifactSha256": "c" * 64,
        "artifactSize": 1234,
        "receiptSha256": "d" * 64,
        "contractPath": str(CONTRACTS / "android-test.json"),
        "metadata": {"packageId": "com.songbuddy.app", "versionCode": 4},
    }
    gate_result = {
        "gatePath": tmp_path / "out" / "gates" / "g.json",
        "gateSha256": "f" * 64,
    }
    payload = P._handoff_payload(summary, gate_result, contract, "prepare")
    assert payload["status"] == "pending-submission"
    assert payload["artifact"]["sha256"] == "c" * 64
    assert payload["artifact"]["fileName"] == "../signed/a.apk"
    assert payload["receipt"]["fileName"] == "../receipts/r.json"
    assert payload["submission"]["status"] == "pending"
    assert payload["submission"]["performed"] == []
    assert payload["submission"]["publicReleaseAuthorized"] is False

    # Authorization flags may become true later, but this pipeline still performs no upload/publish.
    authorized = _clone(contract)
    authorized["authorization"].update({"upload": True, "testDistribution": True, "publicRelease": True})
    payload2 = P._handoff_payload(summary, gate_result, authorized, "prepare")
    assert payload2["submission"]["status"] == "pending"
    assert payload2["submission"]["performed"] == []
    assert payload2["submission"]["uploadAuthorized"] is True
    assert payload2["submission"]["publicReleaseAuthorized"] is True


def test_release_workflow_separates_build_sign_and_handoff():
    yaml = pytest.importorskip("yaml")
    wf_path = ROOT / ".github" / "workflows" / "android-release.yml"
    assert wf_path.is_file()
    text = wf_path.read_text(encoding="utf-8")
    data = yaml.safe_load(text)
    assert data.get("permissions") == {"contents": "read"}
    jobs = data["jobs"]
    assert {"unsigned-build", "sign", "handoff"} <= set(jobs)
    build_job, sign_job, handoff_job = jobs["unsigned-build"], jobs["sign"], jobs["handoff"]
    assert "secrets." not in yaml.safe_dump(build_job)
    assert "environment" not in build_job
    assert sign_job["environment"] == "android-release"
    assert "needs" in sign_job and "unsigned-build" in sign_job["needs"]
    assert "if" in sign_job and "refs/heads/main" in sign_job["if"]
    assert "if" in build_job and "refs/heads/main" in build_job["if"]
    assert "if" in handoff_job and "refs/heads/main" in handoff_job["if"]
    assert "secrets." in text
    # Credentials only appear in the sign job's sign step env, with an always() cleanup step.
    assert "ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64" in text
    assert "ANDROID_RELEASE_KEYSTORE_BASE64" in text
    assert "ANDROID_TEST_KEYSTORE_BASE64" in text
    assert "if: always()" in text
    assert "release_pipeline.py sign" in text
    assert "release_pipeline.py handoff" in text
    assert "release_pipeline.py gate" in text
    assert "upload-pages-artifact" not in text and "gh release" not in text and "play" not in text.lower().split("secrets")[0].replace("android-play", "")
    assert "workflow_dispatch" in text
    assert "pull_request" not in text
