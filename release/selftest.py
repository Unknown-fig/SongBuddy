#!/usr/bin/env python3
"""End-to-end self-test for the SongBuddy release pipeline (negative tests included).

Uses throwaway signing keys generated in a temporary directory and throwaway git repositories.
No real signing credentials, no network, no uploads. Requires:
  - Java 21 + Android SDK env (JAVA_HOME, ANDROID_HOME) for keytool/jarsigner/apksigner/aapt2
  - unsigned artifacts + build-provenance.json from `release_pipeline.py build-unsigned`
"""
from __future__ import annotations

import argparse
import base64
import copy
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
_REPO = _HERE.parent
if str(_REPO) not in sys.path:
    sys.path.insert(0, str(_REPO))

from release import common as K
from release import contracts as C

PIPELINE = _HERE / "release_pipeline.py"
STORE_PASS = "Selftest-Store-Pass-123!"
# PKCS12 keystores protect the private key with the store password; keep them equal in the selftest.
KEY_PASS = STORE_PASS
EPHEMERAL_ENV = "SONGBUDDY_EPHEMERAL_DIR"


class SelftestFailure(RuntimeError):
    pass


def run(args, cwd=None, env=None, timeout=600, check=True):
    proc = subprocess.run(
        [str(a) for a in args], cwd=str(cwd) if cwd else None, env=env,
        capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout,
    )
    if check and proc.returncode != 0:
        raise SelftestFailure(
            f"command failed ({proc.returncode}): {' '.join(str(a) for a in args[:4])}\n"
            f"stdout: {proc.stdout[-1500:]}\nstderr: {proc.stderr[-1500:]}"
        )
    return proc


def git(work: Path, *args: str) -> str:
    return run(["git", "-C", work, *args]).stdout.strip()


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def gen_keystore(tools_dir: Path, name: str, alias: str, dname: str, env: dict) -> tuple[Path, str]:
    ks = tools_dir / f"{name}.p12"
    kt_env = dict(env)
    kt_env["SB_KS_PASS"] = STORE_PASS
    kt_env["SB_KEY_PASS"] = KEY_PASS
    run([
        K.jdk_tool("keytool"), "-J-Duser.language=en", "-J-Duser.country=US",
        "-genkeypair", "-keystore", ks, "-storetype", "PKCS12", "-alias", alias,
        "-keyalg", "RSA", "-keysize", "2048", "-validity", "10000", "-dname", dname,
        "-storepass:env", "SB_KS_PASS", "-keypass:env", "SB_KEY_PASS", "-noprompt",
    ], env=kt_env)
    proc = run([
        K.jdk_tool("keytool"), "-J-Duser.language=en", "-J-Duser.country=US", "-list", "-v",
        "-keystore", ks, "-storetype", "PKCS12", "-storepass:env", "SB_KS_PASS", "-alias", alias,
    ], env=kt_env)
    m = re.search(r"SHA256:\s*([0-9A-Fa-f:]+)", proc.stdout)
    if not m:
        raise SelftestFailure("could not read generated certificate SHA-256")
    return ks, m.group(1).replace(":", "").lower()


def b64(path: Path) -> str:
    return base64.b64encode(path.read_bytes()).decode("ascii")


def make_workspace(
    base: Path,
    name: str,
    contract_templates: dict,
    cert_shas: dict,
    unsigned_sources: dict,
    template_provenance: dict,
) -> tuple[Path, dict, dict]:
    """Create a clean throwaway git repo with provisioned contracts + provenance matching unsigned files."""
    work = base / "workspaces" / name
    work.mkdir(parents=True)
    git(work, "init", "-b", "main")
    git(work, "config", "user.email", "selftest@songbuddy.invalid")
    git(work, "config", "user.name", "SongBuddy Selftest")
    contracts = {}
    for cid, template in contract_templates.items():
        contract = copy.deepcopy(template)
        if cid == "android-play":
            contract["signing"]["identity"]["sha256"] = cert_shas["upload"]
            contract["signing"]["identity"]["provisioningStatus"] = "provisioned"
            contract["signing"]["relatedIdentities"]["appSigningKey"]["sha256"] = "a" * 64
            contract["signing"]["relatedIdentities"]["appSigningKey"]["provisioningStatus"] = "provisioned"
        else:
            contract["signing"]["identity"]["sha256"] = cert_shas.get(cid, cert_shas["test"])
            contract["signing"]["identity"]["provisioningStatus"] = "provisioned"
        contract["signing"]["identity"]["secretStore"] = "selftest throwaway environment variables"
        contracts[cid] = contract
        write_json(work / "release" / "contracts" / f"{cid}.json", contract)
    (work / ".gitignore").write_text("out/\n", encoding="utf-8")
    (work / "README.md").write_text("throwaway selftest workspace\n", encoding="utf-8")
    toolchain_dst = work / "release" / "toolchain.lock.json"
    shutil.copy2(_REPO / "release" / "toolchain.lock.json", toolchain_dst)
    git(work, "add", "-A")
    git(work, "commit", "-m", "selftest baseline")
    git(work, "remote", "add", "origin", "https://github.com/Unknown-fig/SongBuddy.git")
    commit = git(work, "rev-parse", "HEAD")
    tree_hash = C.compute_input_tree_hash(work)

    out = work / "out"
    (out / "unsigned").mkdir(parents=True)
    artifacts = {}
    for kind, src in unsigned_sources.items():
        dst = out / "unsigned" / src.name
        shutil.copy2(src, dst)
        meta = copy.deepcopy(template_provenance["artifacts"][kind]["metadata"])
        artifacts[kind] = {
            "artifactType": kind,
            "fileName": f"unsigned/{src.name}",
            "sha256": K.sha256_file(dst),
            "size": dst.stat().st_size,
            "metadata": meta,
        }
    prov = {
        "schemaVersion": 1,
        "pipelineVersion": K.PIPELINE_VERSION,
        "kind": "unsigned-build-provenance",
        "buildId": "bld-selftest-" + name.replace("_", "-")[:24],
        "createdAt": K.utc_now(),
        "status": "unsigned-built",
        "source": {
            "repository": "Unknown-fig/SongBuddy",
            "commit": commit,
            "branch": "main",
            "ref": "refs/heads/main",
            "cleanBeforeBuild": True,
            "cleanAfterBuild": True,
            "dirty": False,
            "changedDuringBuild": False,
            "changedFilesBefore": [],
            "changedFilesAfter": [],
            "inputTreeSha256": tree_hash,
            "inputTreeSha256AfterBuild": tree_hash,
        },
        "toolchain": copy.deepcopy(template_provenance["toolchain"]),
        "contracts": [
            {
                "contractId": cid,
                "path": f"release/contracts/{cid}.json",
                "sha256": K.sha256_file(work / "release" / "contracts" / f"{cid}.json"),
            }
            for cid in contracts
        ],
        "artifacts": artifacts,
        "contractChecks": {},
        "signing": "none: unsigned build, no signing identity or secret was present",
        "logs": {},
    }
    write_json(out / "build-provenance.json", prov)
    return work, contracts, prov


def make_env(base_env: dict, ephemeral: Path, creds: dict | None) -> dict:
    env = dict(base_env)
    for key in list(env):
        if key.endswith(("_KEYSTORE_BASE64", "_STORE_PASSWORD", "_KEY_PASSWORD")):
            env.pop(key, None)
    if creds is not None:
        env.update(creds)
    env[EPHEMERAL_ENV] = str(ephemeral)
    return env


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(description="Run positive + negative self-tests for the SongBuddy release pipeline.")
    parser.add_argument("--artifacts", default=str(_REPO / "release" / "out"), help="directory produced by build-unsigned")
    parser.add_argument("--keep", action="store_true", help="keep the temporary selftest workspace for inspection")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args(argv)

    artifacts_dir = Path(args.artifacts).resolve()
    unsigned_apk = artifacts_dir / "unsigned" / "app-release-unsigned.apk"
    unsigned_aab = artifacts_dir / "unsigned" / "app-release.aab"
    template_prov_path = artifacts_dir / "build-provenance.json"
    for p in (unsigned_apk, unsigned_aab, template_prov_path):
        if not p.is_file():
            print(f"ERROR: missing {p}; run 'python release/release_pipeline.py build-unsigned' first", file=sys.stderr)
            return 2
    template_provenance = K.read_json(template_prov_path)
    _ = K.jdk_tool("keytool")  # fail early with a clear message when JDK is absent
    K.android_sdk_root()

    contracts_dir = _REPO / "release" / "contracts"
    templates = {
        "android-test": K.read_json(contracts_dir / "android-test.json"),
        "android-play": K.read_json(contracts_dir / "android-play.json"),
        "android-direct": K.read_json(contracts_dir / "android-direct.json"),
    }
    unsigned_sources = {"apk": unsigned_apk, "aab": unsigned_aab}

    base = Path(tempfile.mkdtemp(prefix="songbuddy-selftest-"))
    ephemeral = base / "ephemeral"
    ephemeral.mkdir()
    tools_dir = base / "throwaway-keys"
    tools_dir.mkdir()
    base_env = dict(os.environ)
    results = []

    def record(name: str, ok: bool, detail: str = "") -> None:
        results.append((name, bool(ok), detail))
        state = "PASS" if ok else "FAIL"
        print(f"{state} {name}" + (f" — {detail}" if detail else ""))
        if not ok:
            raise SelftestFailure(f"{name}: {detail}")

    def cli(*cli_args, cwd, env, expect=None):
        proc = subprocess.run(
            [sys.executable, str(PIPELINE), *map(str, cli_args)], cwd=str(cwd), env=env,
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=600,
        )
        if args.verbose:
            print(f"$ release_pipeline.py {' '.join(map(str, cli_args))}\n  rc={proc.returncode}\n  out={proc.stdout.strip()}\n  err={proc.stderr.strip()}")
        if expect is not None and proc.returncode != expect:
            raise SelftestFailure(
                f"expected rc={expect}, got {proc.returncode} for {' '.join(map(str, cli_args))}\n"
                f"stdout: {proc.stdout[-1200:]}\nstderr: {proc.stderr[-1200:]}"
            )
        return proc

    def ephemeral_clean() -> bool:
        return not any(ephemeral.iterdir())

    def assert_no_output(work: Path, cid: str) -> bool:
        out = work / "out"
        signed = list((out / "signed").glob("*")) if (out / "signed").is_dir() else []
        receipts = list((out / "receipts").glob("*")) if (out / "receipts").is_dir() else []
        return not signed and not receipts

    try:
        print(f"selftest: workspace {base}")
        test_ks, test_sha = gen_keystore(tools_dir, "test", "songbuddy-test", "CN=SongBuddy Selftest Test, O=SongBuddy, C=US", base_env)
        upload_ks, upload_sha = gen_keystore(tools_dir, "upload", "songbuddy-upload", "CN=SongBuddy Selftest Upload, O=SongBuddy, C=US", base_env)
        debug_ks, debug_sha = gen_keystore(tools_dir, "debug", "songbuddy-test", "CN=Android Debug, O=Android, C=US", base_env)
        cert_shas = {"test": test_sha, "upload": upload_sha}
        creds = {
            "ANDROID_TEST_KEYSTORE_BASE64": b64(test_ks),
            "ANDROID_TEST_STORE_PASSWORD": STORE_PASS,
            "ANDROID_TEST_KEY_PASSWORD": KEY_PASS,
            "ANDROID_PLAY_UPLOAD_KEYSTORE_BASE64": b64(upload_ks),
            "ANDROID_PLAY_UPLOAD_STORE_PASSWORD": STORE_PASS,
            "ANDROID_PLAY_UPLOAD_KEY_PASSWORD": KEY_PASS,
        }
        env = make_env(base_env, ephemeral, creds)

        # ------------------------------------------------------------------
        # Positive path: test APK + Play AAB, verify, gate, handoff
        # ------------------------------------------------------------------
        work, contracts, _prov = make_workspace(base, "main", templates, cert_shas, unsigned_sources, template_provenance)
        test_app = templates["android-test"]["application"]
        test_base = f"android-test-{test_app['versionName']}-{test_app['versionCode']}"
        play_app = templates["android-play"]["application"]
        play_base = f"android-play-{play_app['versionName']}-{play_app['versionCode']}"
        receipt_rel = f"out/receipts/{test_base}.receipt.json"
        signed_rel = f"out/signed/{test_base}.apk"

        p = cli("sign", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work, env=env, expect=0)
        record("positive: test APK signed and verified", "signed and verified" in p.stdout)
        record("ephemeral workspace removed after signing", ephemeral_clean(), f"leftovers={list(ephemeral.iterdir())}")
        record("no keystore file written into repo", not list(work.rglob("*.p12")) and not list(work.rglob("*.jks")))
        signed_apk = work / signed_rel
        receipt_path = work / receipt_rel
        record("receipt + signed artifact exist", signed_apk.is_file() and receipt_path.is_file())
        rcpt = K.read_json(receipt_path)
        record("receipt proves expected signer, not debug", rcpt["signing"]["expectedSha256Matched"] is True and rcpt["signing"]["debugCertificate"] is False and rcpt["signing"]["certificateSha256"] == test_sha)
        record("APK verified with v2 scheme, not jar signed", rcpt["signing"]["schemes"].get("v2") is True and rcpt["signing"]["jarVerified"] is False and rcpt["signing"]["zipalignVerified"] is True)
        record("receipt leaves submission pending", rcpt["submission"]["status"] == "pending" and rcpt["submission"]["publicRelease"] is False)
        record("signed APK bytes differ from unsigned", rcpt["artifact"]["sha256"] != _prov["artifacts"]["apk"]["sha256"])

        artifact_sha_before = K.sha256_file(signed_apk)
        receipt_sha_before = K.sha256_file(receipt_path)
        p = cli("sign", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work, env=env, expect=0)
        record("re-running sign is an idempotent no-op", "no-op" in p.stdout and K.sha256_file(signed_apk) == artifact_sha_before and K.sha256_file(receipt_path) == receipt_sha_before)

        p = cli("verify", "--root", work, "--receipt", receipt_rel, "--contract", "release/contracts/android-test.json", cwd=work, env=env, expect=0)
        record("verify re-checks exact APK", "verify: OK" in p.stdout and test_sha in p.stdout)

        p = cli("sign", "--root", work, "--contract", "release/contracts/android-play.json", "--out", "out", cwd=work, env=env, expect=0)
        aab_receipt_path = work / f"out/receipts/{play_base}.receipt.json"
        aab_signed = work / f"out/signed/{play_base}.aab"
        aab_rcpt = K.read_json(aab_receipt_path)
        record("Play AAB signed with upload key and JAR-verified", aab_signed.is_file() and aab_rcpt["signing"]["jarVerified"] is True and aab_rcpt["signing"]["role"] == "uploadKey" and aab_rcpt["signing"]["certificateSha256"] == upload_sha)
        record("Play app signing key recorded separately from upload key", aab_rcpt["relatedIdentities"]["appSigningKey"]["sha256"] == "a" * 64 and aab_rcpt["relatedIdentities"]["appSigningKey"]["sha256"] != upload_sha and aab_rcpt["relatedIdentities"]["appSigningKey"]["owner"] == "Google Play App Signing")
        aab_unsigned_sha = _prov["artifacts"]["aab"]["sha256"]
        record("signed AAB bytes differ from unsigned (independent signing op)", aab_rcpt["artifact"]["sha256"] != aab_unsigned_sha)
        record("ephemeral workspace removed after AAB signing", ephemeral_clean())
        p = cli("verify", "--root", work, "--receipt", f"out/receipts/{play_base}.receipt.json", cwd=work, env=env, expect=0)
        record("verify re-checks exact AAB", "jarVerified=True" in p.stdout and upload_sha in p.stdout)

        # Unauthorized distribution actions must stop before any handoff.
        g_upload = cli("gate", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", "--action", "upload", cwd=work, env=env, expect=2)
        record("gate denies unauthorized upload", "not authorized" in g_upload.stderr and not (work / f"out/gates/{test_base}.gate.json").exists())
        g_test = cli("gate", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", "--action", "test-distribution", cwd=work, env=env, expect=2)
        record("gate denies unauthorized testing distribution", "not authorized" in g_test.stderr)
        g_pub = cli("gate", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", "--action", "public-release", cwd=work, env=env, expect=2)
        record("gate denies unauthorized public release", "not authorized" in g_pub.stderr)

        p = cli("gate", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", "--action", "prepare", cwd=work, env=env, expect=0)
        gate_path = work / f"out/gates/{test_base}.gate.json"
        gate_rcpt = K.read_json(gate_path)
        record("gate allows prepare and records exact artifact", "ALLOWED action=prepare" in p.stdout and gate_rcpt["decision"] == "allowed" and gate_rcpt["artifact"]["sha256"] == artifact_sha_before)
        gate_sha1 = K.sha256_file(gate_path)
        p = cli("gate", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", "--action", "prepare", cwd=work, env=env, expect=0)
        record("re-running gate reuses identical decision", K.sha256_file(gate_path) == gate_sha1)

        p = cli("handoff", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work, env=env, expect=0)
        handoff_path = work / f"out/handoff/{test_base}.handoff.json"
        handoff = K.read_json(handoff_path)
        record("handoff records exact artifact + receipt and pending submission", handoff["status"] == "pending-submission" and handoff["artifact"]["sha256"] == artifact_sha_before and handoff["receipt"]["sha256"] == receipt_sha_before and handoff["submission"]["status"] == "pending" and handoff["submission"]["performed"] == [])
        record("handoff did not rebuild or modify artifact", K.sha256_file(signed_apk) == artifact_sha_before and K.sha256_file(receipt_path) == receipt_sha_before)
        handoff_sha1 = K.sha256_file(handoff_path)
        p = cli("handoff", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work, env=env, expect=0)
        record("re-running handoff is an idempotent no-op", "no-op" in p.stdout and K.sha256_file(handoff_path) == handoff_sha1)
        record("ephemeral workspace still empty after gate/handoff", ephemeral_clean())

        # Upgrade check on same versionCode must fail; Play app signing key placeholder is same in both copies.
        p = cli("check-upgrade", "--root", work, "--previous-receipt", receipt_rel, "--candidate-receipt", receipt_rel, "--verify", cwd=work, env=env, expect=2)
        record("check-upgrade rejects same versionCode candidate", "must be greater" in p.stdout or "must be greater" in p.stderr)

        # Tamper tests on the signed APK.
        original_apk = signed_apk.read_bytes()
        original_receipt = receipt_path.read_bytes()
        tampered = bytearray(original_apk)
        tampered[len(tampered) // 2] ^= 0xFF
        signed_apk.write_bytes(bytes(tampered))
        p = cli("verify", "--root", work, "--receipt", receipt_rel, cwd=work, env=env, expect=2)
        record("tampered APK bytes rejected by verify (sha mismatch)", "sha256" in p.stderr)
        p = cli("handoff", "--root", work, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work, env=env, expect=2)
        record("existing handoff rejected after artifact tamper", "does not match" in p.stderr or "sha256" in p.stderr or "does not verify" in p.stderr)
        forged = K.read_json(receipt_path)
        forged["artifact"]["sha256"] = K.sha256_bytes(bytes(tampered))
        forged["artifact"]["size"] = len(tampered)
        write_json(receipt_path, forged)
        p = cli("verify", "--root", work, "--receipt", receipt_rel, cwd=work, env=env, expect=2)
        record("tampered APK rejected even with forged receipt hash (signature check)", p.returncode == 2)
        signed_apk.write_bytes(original_apk)
        receipt_path.write_bytes(original_receipt)
        p = cli("verify", "--root", work, "--receipt", receipt_rel, cwd=work, env=env, expect=0)
        record("restored exact artifact verifies again", "verify: OK" in p.stdout)

        # Tamper the signed AAB.
        original_aab = aab_signed.read_bytes()
        bad_aab = bytearray(original_aab)
        bad_aab[len(bad_aab) // 2] ^= 0xFF
        aab_signed.write_bytes(bytes(bad_aab))
        p = cli("verify", "--root", work, "--receipt", f"out/receipts/{play_base}.receipt.json", cwd=work, env=env, expect=2)
        record("tampered AAB rejected by verify", p.returncode == 2)
        aab_signed.write_bytes(original_aab)

        # ------------------------------------------------------------------
        # Negative: wrong package identifier
        # ------------------------------------------------------------------
        wrong_templates = {"android-test": copy.deepcopy(templates["android-test"])}
        wrong_templates["android-test"]["application"]["packageId"] = "com.songbuddy.wrong"
        wrong_templates["android-test"]["signing"]["relatedIdentities"] = {}
        work_wrong, _, _ = make_workspace(base, "wrong-package", wrong_templates, cert_shas, unsigned_sources, template_provenance)
        p = cli("sign", "--root", work_wrong, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work_wrong, env=env, expect=2)
        record("wrong packageId rejected before signing", "packageId" in p.stderr and assert_no_output(work_wrong, "android-test") and ephemeral_clean())

        # ------------------------------------------------------------------
        # Negative: debug certificate (even when contract fingerprint matches it)
        # ------------------------------------------------------------------
        debug_templates = {"android-test": copy.deepcopy(templates["android-test"])}
        debug_templates["android-test"]["signing"]["relatedIdentities"] = {}
        debug_shas = dict(cert_shas)
        debug_shas["test"] = debug_sha
        work_debug, _, _ = make_workspace(base, "debug-cert", debug_templates, debug_shas, unsigned_sources, template_provenance)
        debug_env = dict(env)
        debug_env["ANDROID_TEST_KEYSTORE_BASE64"] = b64(debug_ks)
        p = cli("sign", "--root", work_debug, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work_debug, env=debug_env, expect=2)
        record("debug certificate rejected even when contract expects its fingerprint", "debug certificate" in p.stderr.lower() and assert_no_output(work_debug, "android-test") and ephemeral_clean())

        # ------------------------------------------------------------------
        # Negative: wrong signing identity fingerprint
        # ------------------------------------------------------------------
        wrong_cert_shas = dict(cert_shas)
        wrong_cert_shas["test"] = "0" * 64
        work_cert, _, _ = make_workspace(base, "wrong-identity", {"android-test": templates["android-test"]}, wrong_cert_shas, unsigned_sources, template_provenance)
        p = cli("sign", "--root", work_cert, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work_cert, env=env, expect=2)
        record("wrong signing certificate rejected before signing", "does not match contract expected" in p.stderr and assert_no_output(work_cert, "android-test") and ephemeral_clean())

        # ------------------------------------------------------------------
        # Negative: UNPROVISIONED identity
        # ------------------------------------------------------------------
        unprov_work, _, _ = make_workspace(base, "unprovisioned", {"android-test": templates["android-test"]}, cert_shas, unsigned_sources, template_provenance)
        cpath = unprov_work / "release/contracts/android-test.json"
        cdata = K.read_json(cpath)
        cdata["signing"]["identity"]["sha256"] = K.UNPROVISIONED
        cdata["signing"]["identity"]["provisioningStatus"] = "pending"
        write_json(cpath, cdata)
        git(unprov_work, "add", "-A")
        git(unprov_work, "commit", "-m", "unprovisioned contract")
        prov_path = unprov_work / "out/build-provenance.json"
        prov = K.read_json(prov_path)
        commit = git(unprov_work, "rev-parse", "HEAD")
        tree_hash = C.compute_input_tree_hash(unprov_work)
        prov["source"].update({"commit": commit, "inputTreeSha256": tree_hash, "inputTreeSha256AfterBuild": tree_hash})
        for entry in prov["contracts"]:
            if entry["contractId"] == "android-test":
                entry["sha256"] = K.sha256_file(cpath)
        write_json(prov_path, prov)
        p = cli("sign", "--root", unprov_work, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=unprov_work, env=env, expect=2)
        record("UNPROVISIONED signing identity rejected", "UNPROVISIONED" in p.stderr and assert_no_output(unprov_work, "android-test") and ephemeral_clean())

        # ------------------------------------------------------------------
        # Negative: missing credential env (never falls back to debug/generated key)
        # ------------------------------------------------------------------
        work_nocreds, _, _ = make_workspace(base, "missing-creds", {"android-test": templates["android-test"]}, cert_shas, unsigned_sources, template_provenance)
        no_creds_env = make_env(base_env, ephemeral, None)
        p = cli("sign", "--root", work_nocreds, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work_nocreds, env=no_creds_env, expect=2)
        record("missing credentials rejected with clear message, no fallback", "Missing signing credential" in p.stderr and assert_no_output(work_nocreds, "android-test") and ephemeral_clean())

        # ------------------------------------------------------------------
        # Negative: dirty worktree and untrusted branch
        # ------------------------------------------------------------------
        work_dirty, _, _ = make_workspace(base, "dirty-source", {"android-test": templates["android-test"]}, cert_shas, unsigned_sources, template_provenance)
        (work_dirty / "stray.txt").write_text("uncommitted\n", encoding="utf-8")
        p = cli("sign", "--root", work_dirty, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work_dirty, env=env, expect=2)
        record("dirty worktree rejected by source policy", "not clean" in p.stderr and assert_no_output(work_dirty, "android-test") and ephemeral_clean())

        work_branch, _, _ = make_workspace(base, "untrusted-branch", {"android-test": templates["android-test"]}, cert_shas, unsigned_sources, template_provenance)
        git(work_branch, "checkout", "-b", "feature/not-main")
        p = cli("sign", "--root", work_branch, "--contract", "release/contracts/android-test.json", "--out", "out", cwd=work_branch, env=env, expect=2)
        record("untrusted branch rejected by source policy", "not on an allowed trusted ref" in p.stderr and assert_no_output(work_branch, "android-test") and ephemeral_clean())

        print(f"\nselftest: {len(results)} checks passed")
        return 0
    except SelftestFailure as exc:
        print(f"\nSELFTEST FAILED: {exc}", file=sys.stderr)
        return 1
    finally:
        if args.keep:
            print(f"selftest: kept workspace {base}")
        else:
            def _onexc(func, path, exc_info):
                try:
                    os.chmod(path, 0o700)
                    func(path)
                except OSError:
                    pass
            shutil.rmtree(base, onerror=_onexc)


if __name__ == "__main__":
    sys.exit(main())
