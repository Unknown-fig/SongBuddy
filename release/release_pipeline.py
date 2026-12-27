#!/usr/bin/env python3
"""SongBuddy mobile release pipeline (stdlib only).

Stages are explicit so build, signing, and distribution never blur together:

  check-contracts  validate contracts, repository facts, and toolchain lock
  build-unsigned   build unsigned release APK + AAB with all signing env stripped
  sign             sign one artifact in an ephemeral workspace, verify, write a receipt
  verify           re-verify an exact artifact against its receipt and contract
  gate             decide whether an authorized action may proceed (prepare only by default)
  handoff          write a pending handoff manifest for the exact gated artifact (no rebuild)
  check-upgrade    check applicationId, versionCode, and signing lineage compatibility

The pipeline never generates or rotates production keys, never uploads, and never publishes.
"""
from __future__ import annotations

import argparse
import base64
import binascii
import os
import platform
import re
import shutil
import signal
import stat
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Optional

_RELEASE_DIR = Path(__file__).resolve().parent
_REPO_ROOT = _RELEASE_DIR.parent
if str(_REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(_REPO_ROOT))

from release import common as K
from release import contracts as C
from release.common import PipelineError, UNPROVISIONED


def _resolve_root(value: Optional[str]) -> Path:
    return Path(value).resolve() if value else _REPO_ROOT


def _resolve_path(value: str, base: Path) -> Path:
    p = Path(value)
    return p.resolve() if p.is_absolute() else (base / p).resolve()


def _display_path(path: Path, root: Path) -> str:
    try:
        return path.resolve().relative_to(root.resolve()).as_posix()
    except ValueError:
        return str(path.resolve())


def _rel_posix(path: Path, base_dir: Path) -> str:
    return os.path.relpath(str(path.resolve()), str(base_dir.resolve())).replace(os.sep, "/")


# ---------------------------------------------------------------------------
# check-contracts
# ---------------------------------------------------------------------------

def collect_runtime_versions(lock: Optional[dict] = None) -> tuple[dict, list]:
    errors: list = []
    runtime: dict = {"python": platform.python_version()}
    runtime["host"] = K.host_description()
    try:
        runtime["node"] = K.node_version()
    except PipelineError as exc:
        runtime["node"] = None
        errors.append(str(exc))
    try:
        runtime["npm"] = K.npm_version()
    except PipelineError as exc:
        runtime["npm"] = None
        errors.append(str(exc))
    try:
        runtime["java"] = K.java_version_line()
        runtime["javaMajor"] = K.java_major()
    except PipelineError as exc:
        runtime["java"] = None
        runtime["javaMajor"] = None
        errors.append(str(exc))
    if lock:
        expected_py = lock.get("python", {}).get("ci")
        if runtime["python"] != expected_py:
            errors.append(f"Python {runtime['python']} does not match pinned {expected_py}")
        if runtime.get("node") and runtime["node"] != lock.get("node", {}).get("ci"):
            errors.append(f"Node {runtime['node']} does not match pinned {lock.get('node', {}).get('ci')}")
        if runtime.get("npm") and runtime["npm"] != lock.get("npm", {}).get("ci"):
            errors.append(f"npm {runtime['npm']} does not match pinned {lock.get('npm', {}).get('ci')}")
        if runtime.get("javaMajor") is not None and runtime["javaMajor"] != lock.get("java", {}).get("jdkMajor"):
            errors.append(
                f"Java major {runtime['javaMajor']} does not match pinned {lock.get('java', {}).get('jdkMajor')} ({lock.get('java', {}).get('distribution')})"
            )
    return runtime, errors


def evaluate_repo_contracts(root: Path, contract_paths: Optional[list] = None, *, include_runtime: bool = True) -> dict:
    paths = [Path(p).resolve() for p in contract_paths] if contract_paths else C.default_contract_paths(root)
    lock, toolchain_errors = C.validate_toolchain(root)
    facts = C.repo_facts(root)
    records: list = []
    seen_ids: dict = {}
    for path in paths:
        record: dict = {"contractId": None, "path": _display_path(path, root), "ok": False, "errors": [], "warnings": [], "details": {}}
        try:
            data = K.read_json(path)
        except PipelineError as exc:
            record["errors"].append(str(exc))
            records.append(record)
            continue
        if isinstance(data, dict):
            record["contractId"] = data.get("contractId")
        errs = C.validate_contract_data(data, filename=path.name)
        if errs:
            record["errors"].extend(errs)
        else:
            cid = data["contractId"]
            if cid in seen_ids:
                record["errors"].append(f"duplicate contractId '{cid}' also defined in {seen_ids[cid]}")
            seen_ids[cid] = path.name
            ferrs, warns = C.validate_contract_against_facts(data, facts, lock)
            record["errors"].extend(ferrs)
            record["warnings"].extend(warns)
            record["details"] = {
                "platform": data["platform"],
                "channel": data["channel"],
                "status": data["status"],
                "artifactType": data["artifactType"],
                "application": data["application"],
                "signingIdentity": (
                    data["signing"].get("identity", {}).get("role")
                    if data["platform"] == "android"
                    else "Apple Distribution / App Store profile"
                ),
                "provisioning": (
                    data["signing"]["identity"]["provisioningStatus"]
                    if data["platform"] == "android"
                    else data["signing"]["signingCertificate"]["provisioningStatus"]
                ),
                "authorization": data["authorization"],
            }
        record["ok"] = not record["errors"]
        records.append(record)
    runtime: dict = {}
    runtime_errors: list = []
    if include_runtime:
        runtime, runtime_errors = collect_runtime_versions(lock if lock else None)
    toolchain_ok = not toolchain_errors
    overall = toolchain_ok and not runtime_errors and all(r["ok"] for r in records) and not facts.get("problems")
    return {
        "schemaVersion": K.SCHEMA_VERSION,
        "pipelineVersion": K.PIPELINE_VERSION,
        "kind": "contract-check-report",
        "ok": overall,
        "contracts": records,
        "toolchain": {
            "ok": toolchain_ok and not runtime_errors,
            "fileErrors": toolchain_errors,
            "runtimeErrors": runtime_errors,
            "runtime": runtime,
        },
        "repoFacts": {
            "buildGradle": facts.get("buildGradle"),
            "agpVersion": facts.get("agpVersion"),
            "manifestPermissions": facts.get("manifestPermissions"),
            "manifestAutoVerifyAppLinks": facts.get("manifestAutoVerifyAppLinks"),
            "capacitorAppId": facts.get("capacitorAppId"),
            "packageJsonVersion": facts.get("packageJsonVersion"),
            "iosProjectExists": facts.get("iosProjectExists"),
            "gitRemoteSlug": facts.get("gitRemoteSlug"),
            "problems": facts.get("problems", []),
        },
    }


def cmd_check_contracts(args: argparse.Namespace) -> int:
    args_root = _resolve_root(args.root)
    paths = [Path(p).resolve() for p in args.contract] if args.contract else None
    report = evaluate_repo_contracts(args_root, paths, include_runtime=True)
    if args.json:
        K.print_json(report)
    else:
        for rec in report["contracts"]:
            state = "OK" if rec["ok"] else "FAIL"
            cid = rec["contractId"] or rec["path"]
            detail = rec["details"]
            extra = ""
            if detail:
                extra = f" [{detail.get('platform')}/{detail.get('channel')} {detail.get('status')}, signing={detail.get('provisioning')}, artifact={detail.get('artifactType')}]"
            print(f"{state} {rec['path']} ({cid}){extra}")
            for warn in rec["warnings"]:
                print(f"  warning: {warn}")
            for err in rec["errors"]:
                print(f"  error: {err}")
        tc = report["toolchain"]
        print(f"{'OK' if tc['ok'] else 'FAIL'} toolchain lock (Python {tc['runtime'].get('python')}, Node {tc['runtime'].get('node')}, npm {tc['runtime'].get('npm')}, Java {tc['runtime'].get('javaMajor')})")
        for err in tc["fileErrors"] + tc["runtimeErrors"]:
            print(f"  error: {err}")
        for err in report["repoFacts"].get("problems", []):
            print(f"  repo error: {err}")
        print(f"check-contracts: {'PASS' if report['ok'] else 'FAIL'}")
    return 0 if report["ok"] else 2


# ---------------------------------------------------------------------------
# build-unsigned
# ---------------------------------------------------------------------------

def _signing_secret_env_names(contracts: list) -> list:
    names: list = []
    for contract in contracts:
        identity = (contract.get("signing") or {}).get("identity") if isinstance(contract, dict) else None
        if isinstance(identity, dict) and isinstance(identity.get("credentials"), dict):
            names.extend(str(v) for v in identity["credentials"].values() if v)
    return sorted(set(names))


def _gradle_command(root: Path) -> list:
    android_dir = root / "mobile" / "android"
    if K.IS_WINDOWS:
        wrapper = android_dir / "gradlew.bat"
        if not wrapper.is_file():
            raise PipelineError(f"Gradle wrapper missing: {wrapper}")
        return [str(wrapper)]
    wrapper = android_dir / "gradlew"
    if not wrapper.is_file():
        raise PipelineError(f"Gradle wrapper missing: {wrapper}")
    return ["sh", str(wrapper)]


def _read_android_outputs(root: Path) -> tuple[Path, Path]:
    apk = root / "mobile/android/app/build/outputs/apk/release/app-release-unsigned.apk"
    aab = root / "mobile/android/app/build/outputs/bundle/release/app-release.aab"
    missing = [str(p) for p in (apk, aab) if not p.is_file()]
    if missing:
        raise PipelineError(f"Gradle did not produce expected unsigned artifacts: {missing}")
    return apk, aab


def cmd_build_unsigned(args: argparse.Namespace) -> int:
    root = _resolve_root(args.root)
    out_dir = _resolve_path(args.out, Path.cwd()) if args.out else root / "release" / "out"
    contract_paths = [Path(p).resolve() for p in args.contract] if args.contract else C.default_contract_paths(root)
    report = evaluate_repo_contracts(root, contract_paths, include_runtime=True)
    if not report["ok"]:
        problems = []
        for rec in report["contracts"]:
            problems.extend(f"{rec['contractId'] or rec['path']}: {e}" for e in rec["errors"])
        problems.extend(f"toolchain: {e}" for e in report["toolchain"]["fileErrors"] + report["toolchain"]["runtimeErrors"])
        raise PipelineError("Refusing to build: repository/contract preflight failed:\n  - " + "\n  - ".join(problems))
    contracts = [K.read_json(p) for p in contract_paths]
    lock = K.read_json(root / "release/toolchain.lock.json")
    facts = C.repo_facts(root)
    secret_names = _signing_secret_env_names(contracts)
    clean_env = K.strip_signing_env(K.prepare_android_env(), secret_names)

    if not (root / "mobile/node_modules").is_dir():
        raise PipelineError("mobile/node_modules is missing; run 'npm ci' in mobile/ first (dependencies are pinned by package-lock.json)")
    status_before = C.read_source_status(root)
    tree_before = C.compute_input_tree_hash(root)

    print(f"build-unsigned: cap sync android (source {status_before['commit'][:12]}, clean={status_before['clean']})")
    sync_proc = K.run_cmd([K.npx_command(), "cap", "sync", "android"], cwd=root / "mobile", env=clean_env, timeout=900)
    gradle = _gradle_command(root)
    gradle_args = [
        *gradle, "-p", "mobile/android", ":app:assembleRelease", ":app:bundleRelease",
        "--console=plain", "--no-daemon",
    ]
    print("build-unsigned: gradlew :app:assembleRelease :app:bundleRelease (no signing secrets in env)")
    gradle_proc = K.run_cmd(gradle_args, cwd=root, env=clean_env, timeout=3600)

    status_after = C.read_source_status(root)
    tree_after = C.compute_input_tree_hash(root)
    changed_during = (not status_after["clean"]) or status_after["commit"] != status_before["commit"] or tree_after != tree_before

    src_apk, src_aab = _read_android_outputs(root)
    unsigned_dir = out_dir / "unsigned"
    apk_out = unsigned_dir / "app-release-unsigned.apk"
    aab_out = unsigned_dir / "app-release.aab"
    unsigned_dir.mkdir(parents=True, exist_ok=True)
    K.atomic_write_bytes(apk_out, src_apk.read_bytes())
    K.atomic_write_bytes(aab_out, src_aab.read_bytes())

    bt = lock["android"]["buildToolsVersion"]
    aapt2 = K.android_tool("aapt2", bt)
    apk_meta = C.apk_metadata_from_aapt2(apk_out, aapt2)
    aab_meta = C.manifest_metadata_from_aab(aab_out)
    by_type = {}
    for contract in contracts:
        if contract.get("platform") == "android":
            by_type.setdefault(contract["artifactType"], contract)
    contract_checks: dict = {}
    for kind, meta in (("apk", apk_meta), ("aab", aab_meta)):
        contract = by_type.get(kind)
        if contract is None:
            continue
        errs = C.evaluate_metadata(meta, contract)
        contract_checks[contract["contractId"]] = {"ok": not errs, "errors": errs}
    if any(not c["ok"] for c in contract_checks.values()):
        detail = "; ".join(f"{cid}: {e}" for cid, c in contract_checks.items() for e in c["errors"])
        raise PipelineError(f"Unsigned build artifacts do not match the active contracts: {detail}")

    lock_path = root / "release/toolchain.lock.json"
    provenance = {
        "schemaVersion": K.SCHEMA_VERSION,
        "pipelineVersion": K.PIPELINE_VERSION,
        "kind": "unsigned-build-provenance",
        "buildId": "bld-" + uuid.uuid4().hex[:16],
        "createdAt": K.utc_now(),
        "status": "unsigned-built",
        "source": {
            "repository": status_before.get("remoteSlug"),
            "commit": status_before["commit"],
            "branch": status_before["branch"],
            "ref": status_before["ref"],
            "cleanBeforeBuild": status_before["clean"],
            "cleanAfterBuild": status_after["clean"],
            "dirty": (not status_before["clean"]) or changed_during,
            "changedDuringBuild": changed_during,
            "changedFilesBefore": status_before["changedFiles"],
            "changedFilesAfter": status_after["changedFiles"],
            "inputTreeSha256": tree_before,
            "inputTreeSha256AfterBuild": tree_after,
        },
        "toolchain": {
            "lockPath": "release/toolchain.lock.json",
            "lockSha256": K.sha256_file(lock_path),
            "runtime": report["toolchain"]["runtime"],
            "gradleVersion": lock["gradle"]["version"],
            "gradleWrapperJarSha256": lock["gradle"]["wrapperJarSha256"],
            "agpVersion": facts.get("agpVersion"),
            "buildToolsVersion": bt,
            "compileSdkPlatform": lock["android"].get("compileSdkPlatform"),
            "nodeModulesLockSha256": lock["capacitor"]["lockfileSha256"],
        },
        "contracts": [
            {
                "contractId": c["contractId"],
                "path": _display_path(p, root),
                "sha256": K.sha256_file(p),
            }
            for p, c in zip(contract_paths, contracts)
        ],
        "artifacts": {
            "apk": {
                "artifactType": "apk",
                "fileName": _rel_posix(apk_out, out_dir),
                "sha256": K.sha256_file(apk_out),
                "size": apk_out.stat().st_size,
                "metadata": apk_meta,
            },
            "aab": {
                "artifactType": "aab",
                "fileName": _rel_posix(aab_out, out_dir),
                "sha256": K.sha256_file(aab_out),
                "size": aab_out.stat().st_size,
                "metadata": aab_meta,
            },
        },
        "contractChecks": contract_checks,
        "signing": "none: unsigned build, no signing identity or secret was present",
        "logs": {
            "capSyncTail": K.tail_output(sync_proc, 5),
            "gradleTail": K.tail_output(gradle_proc, 12),
        },
    }
    prov_path = out_dir / "build-provenance.json"
    K.dump_json_atomic(prov_path, provenance)
    print(f"build-unsigned: APK {apk_out.name} {apk_meta['versionName']} ({apk_meta['versionCode']}) {provenance['artifacts']['apk']['size']} bytes sha256={provenance['artifacts']['apk']['sha256']}")
    print(f"build-unsigned: AAB {aab_out.name} {aab_meta['versionName']} ({aab_meta['versionCode']}) {provenance['artifacts']['aab']['size']} bytes sha256={provenance['artifacts']['aab']['sha256']}")
    print(f"build-unsigned: provenance {prov_path} (dirty={provenance['source']['dirty']}, inputTree={tree_before[:16]}...)")
    if changed_during:
        print("build-unsigned: WARNING source changed during build; signing will reject this provenance", file=sys.stderr)
    return 0


# ---------------------------------------------------------------------------
# Ephemeral signing workspace and secret handling
# ---------------------------------------------------------------------------

class EphemeralWorkspace:
    """Temporary private directory for decoded keystore and signing intermediates.

    Removed in __exit__ on success, failure, and handled cancellation signals (SIGTERM/SIGINT/SIGHUP).
    SIGKILL cannot be caught; CI runners are themselves ephemeral single-use VMs.
    """

    def __init__(self, root: Path):
        self.root = Path(root).resolve()
        self.path: Optional[Path] = None
        self._old_handlers: dict = {}
        self._active = False

    def __enter__(self) -> Path:
        base_env = os.environ.get("SONGBUDDY_EPHEMERAL_DIR")
        base = Path(base_env).resolve() if base_env else Path(tempfile.gettempdir()).resolve()
        if base == self.root or self.root in base.parents:
            raise PipelineError(
                f"Ephemeral signing workspace must live outside the repository (got {base}); "
                "set SONGBUDDY_EPHEMERAL_DIR to a runner temp directory"
            )
        base.mkdir(parents=True, exist_ok=True)
        self.path = Path(tempfile.mkdtemp(prefix="songbuddy-sign-", dir=str(base)))
        try:
            os.chmod(self.path, 0o700)
        except OSError:
            pass

        def _cancel(signum, _frame):
            raise SystemExit(128 + signum)

        for name in ("SIGTERM", "SIGHUP", "SIGBREAK"):
            sig = getattr(signal, name, None)
            if sig is None:
                continue
            try:
                self._old_handlers[sig] = signal.signal(sig, _cancel)
            except (ValueError, OSError):
                pass
        self._active = True
        return self.path

    def _remove(self) -> None:
        if not self.path or not self.path.exists():
            return

        def _onerror(func, target, _exc_info):
            try:
                os.chmod(target, stat.S_IWRITE | stat.S_IREAD | stat.S_IEXEC)
                func(target)
            except OSError:
                pass

        for _ in range(3):
            if not self.path.exists():
                return
            try:
                shutil.rmtree(self.path, onerror=_onerror)
            except OSError:
                time.sleep(0.1)
        if self.path.exists():
            try:
                shutil.rmtree(self.path, ignore_errors=True)
            except OSError:
                pass

    def __exit__(self, exc_type, exc, tb):
        for sig, old in self._old_handlers.items():
            try:
                signal.signal(sig, old)
            except (ValueError, OSError):
                pass
        self._old_handlers.clear()
        self._remove()
        self._active = False
        if self.path and self.path.exists():
            message = f"failed to remove ephemeral signing workspace {self.path}; remove it manually"
            if exc_type is None:
                raise PipelineError(message)
            print(f"WARNING: {message}", file=sys.stderr)
        return False


def _verification_env() -> dict:
    """Environment for verification tools: no signing credential variables at all."""
    return K.strip_signing_env(K.prepare_android_env(), [])


def _credentials_from_env(contract: dict) -> tuple[bytearray, str, str]:
    identity = contract["signing"]["identity"]
    creds = identity["credentials"]
    names = [creds["keystoreBase64Env"], creds["storePasswordEnv"], creds["keyPasswordEnv"]]
    missing = [name for name in names if not os.environ.get(name)]
    if missing:
        raise PipelineError(
            "Missing signing credential environment variable(s): "
            + ", ".join(missing)
            + f". Inject them from the approved secret store ({identity.get('secretStore', 'environment')}); "
            "the pipeline never falls back to a debug or generated key."
        )
    b64 = "".join(os.environ[creds["keystoreBase64Env"]].split())
    try:
        decoded = base64.b64decode(b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise PipelineError(f"{creds['keystoreBase64Env']} is not valid base64-encoded keystore data") from exc
    if not decoded:
        raise PipelineError(f"{creds['keystoreBase64Env']} decoded to an empty keystore")
    return bytearray(decoded), os.environ[creds["storePasswordEnv"]], os.environ[creds["keyPasswordEnv"]]


def _normalize_fp(value: str) -> str:
    return value.replace(":", "").strip().lower()


def _tool_env_with_secrets(contract: dict, store_password: str, key_password: str) -> dict:
    names = list(contract["signing"]["identity"]["credentials"].values())
    env = K.strip_signing_env(K.prepare_android_env(), names)
    env["SB_STORE_PASS"] = store_password
    env["SB_KEY_PASS"] = key_password
    return env


def _preflight_identity(keystore_path: Path, contract: dict, tool_env: dict) -> dict:
    identity = contract["signing"]["identity"]
    expected = identity["sha256"]
    if expected == UNPROVISIONED or identity["provisioningStatus"] != "provisioned":
        raise PipelineError(
            f"Signing identity for contract {contract['contractId']} is not provisioned "
            f"(sha256={expected!r}, status={identity['provisioningStatus']!r}); record the expected certificate SHA-256 first"
        )
    keytool = K.jdk_tool("keytool")
    args = [
        keytool, "-J-Duser.language=en", "-J-Duser.country=US", "-list", "-v",
        "-keystore", str(keystore_path), "-storetype", identity["keystoreType"],
        "-storepass:env", "SB_STORE_PASS", "-alias", identity["keyAlias"],
    ]
    proc = K.run_cmd(args, env=tool_env, timeout=120)
    out = proc.stdout
    if "Entry type: PrivateKeyEntry" not in out:
        raise PipelineError(f"Keystore alias {identity['keyAlias']!r} is not a PrivateKeyEntry")
    owner_match = re.search(r"^Owner:\s*(.+)$", out, re.MULTILINE)
    if not owner_match:
        raise PipelineError("Could not read certificate owner from keystore")
    owner = owner_match.group(1).strip()
    fp_match = re.search(r"SHA256:\s*([0-9A-Fa-f:]+)", out)
    if not fp_match:
        raise PipelineError("Could not read certificate SHA-256 from keystore")
    actual = _normalize_fp(fp_match.group(1))
    if C.DEBUG_DN_RE.search(owner):
        raise PipelineError(f"Refusing to sign with an Android debug certificate (owner: {owner})")
    key_match = re.search(r"Subject Public Key Algorithm:\s*(\d+)-bit\s+([A-Za-z0-9]+)\s+key", out)
    if key_match:
        bits, alg = int(key_match.group(1)), key_match.group(2).upper()
        if alg != identity["keyAlgorithm"].upper() or bits != identity["keySizeBits"]:
            raise PipelineError(
                f"Keystore key is {bits}-bit {alg}, contract requires {identity['keySizeBits']}-bit {identity['keyAlgorithm']}"
            )
    if actual != expected:
        raise PipelineError(
            f"Keystore certificate SHA-256 {actual} does not match contract expected {expected} for alias {identity['keyAlias']!r}; refusing to sign"
        )
    return {"certificateSha256": actual, "certificateDn": owner}


# ---------------------------------------------------------------------------
# Signature + metadata verification
# ---------------------------------------------------------------------------

def verify_apk_artifact(path: Path, contract: dict, lock: dict) -> tuple[dict, dict]:
    bt = lock["android"]["buildToolsVersion"]
    aapt2 = K.android_tool("aapt2", bt)
    apksigner = K.android_tool("apksigner", bt)
    zipalign = K.android_tool("zipalign", bt)
    env = _verification_env()
    metadata = C.apk_metadata_from_aapt2(path, aapt2)
    metadata_errors = C.evaluate_metadata(metadata, contract)
    if metadata_errors:
        raise PipelineError("APK metadata check failed: " + "; ".join(metadata_errors))
    proc = K.run_cmd([apksigner, "verify", "--verbose", "--print-certs", str(path)], env=env, timeout=300, check=False)
    text = (proc.stdout or "") + "\n" + (proc.stderr or "")
    if proc.returncode != 0 or "DOES NOT VERIFY" in text or not re.search(r"^Verifies\s*$", text, re.MULTILINE):
        raise PipelineError(f"apksigner verification failed for {path}:\n" + K.tail_output(proc, 15))
    signer_match = re.search(r"Number of signers:\s*(\d+)", text)
    signer_count = int(signer_match.group(1)) if signer_match else 0
    shas = [_normalize_fp(x) for x in re.findall(r"Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F]{64})", text)]
    dns = [x.strip() for x in re.findall(r"Signer #\d+ certificate DN:\s*(.+)", text)]
    expected_count = contract["signing"]["expectedVerification"]["signerCount"]
    if signer_count != expected_count or len(shas) != expected_count:
        raise PipelineError(f"Expected {expected_count} APK signer(s), apksigner reported {signer_count} (digests found: {len(shas)})")
    schemes: dict = {}
    for scheme, state in re.findall(r"Verified using (.+?) scheme(?: \([^)]*\))?:\s*(true|false)", text):
        schemes[scheme.strip()] = state == "true"
    if schemes.get("v2") is not True:
        raise PipelineError(f"APK Signature Scheme v2 verification is required (schemes={schemes})")
    expected_sha = contract["signing"]["identity"]["sha256"]
    if expected_sha == UNPROVISIONED or not C.SHA256_RE.match(expected_sha):
        raise PipelineError("Contract signing identity is not provisioned; cannot verify APK signer")
    if set(shas) != {expected_sha}:
        raise PipelineError(f"APK signer SHA-256 {sorted(set(shas))} does not match contract expected {expected_sha}")
    if any(C.DEBUG_DN_RE.search(dn) for dn in dns):
        raise PipelineError(f"APK is signed with an Android debug certificate: {dns}")
    zproc = K.run_cmd([zipalign, "-c", "-P", "16", "4", str(path)], env=env, timeout=120, check=False)
    if zproc.returncode != 0:
        raise PipelineError(f"zipalign check failed for {path}:\n" + K.tail_output(zproc, 10))
    signing = {
        "scheme": contract["signing"]["scheme"],
        "verificationTool": "apksigner",
        "signerCount": signer_count,
        "certificateSha256": shas[0],
        "certificateDn": dns[0] if dns else "",
        "expectedSha256": expected_sha,
        "expectedSha256Matched": True,
        "debugCertificate": False,
        "verified": True,
        "jarVerified": False,
        "schemes": schemes,
        "zipalignVerified": True,
    }
    return metadata, signing


def verify_aab_artifact(path: Path, contract: dict, lock: dict) -> tuple[dict, dict]:
    jarsigner = K.jdk_tool("jarsigner")
    keytool = K.jdk_tool("keytool")
    env = _verification_env()
    metadata = C.manifest_metadata_from_aab(path)
    metadata_errors = C.evaluate_metadata(metadata, contract)
    if metadata_errors:
        raise PipelineError("AAB metadata check failed: " + "; ".join(metadata_errors))
    proc = K.run_cmd(
        [jarsigner, "-J-Duser.language=en", "-J-Duser.country=US", "-verify", "-verbose", "-certs", str(path)],
        env=env, timeout=300, check=False,
    )
    text = (proc.stdout or "") + "\n" + (proc.stderr or "")
    if proc.returncode != 0 or not re.search(r"^jar verified\.\s*$", text, re.MULTILINE):
        raise PipelineError(f"jarsigner verification failed for {path}:\n" + K.tail_output(proc, 15))
    tail = text.lower().split("jar verified.")[-1]
    if "jar verified, with signer errors" in text or "jar is unsigned" in text or "signer errors" in tail or "unsigned" in tail:
        raise PipelineError(f"jarsigner reported signer errors or an unsigned JAR for {path}")
    cert_proc = K.run_cmd(
        [keytool, "-J-Duser.language=en", "-J-Duser.country=US", "-printcert", "-jarfile", str(path)],
        env=env, timeout=120,
    )
    # keytool prints one "Signer #N:" section per signer; within a section the first certificate is the
    # signer leaf (any additional certificates are its chain), so inspect only the first Owner/SHA256.
    sections = re.split(r"(?m)^Signer #\d+:\s*$", cert_proc.stdout)[1:]
    owners: list = []
    shas: list = []
    for section in sections:
        owner_match = re.search(r"^Owner:\s*(.+)$", section, re.MULTILINE)
        sha_match = re.search(r"SHA256:\s*([0-9A-Fa-f:]+)", section)
        if owner_match and sha_match:
            owners.append(owner_match.group(1).strip())
            shas.append(_normalize_fp(sha_match.group(1)))
    expected_count = contract["signing"]["expectedVerification"]["signerCount"]
    if len(shas) != expected_count or len(owners) != expected_count:
        raise PipelineError(
            f"Expected {expected_count} AAB signer(s), keytool reported {len(shas)} digest(s) and {len(owners)} owner(s)"
        )
    expected_sha = contract["signing"]["identity"]["sha256"]
    if expected_sha == UNPROVISIONED or not C.SHA256_RE.match(expected_sha):
        raise PipelineError("Contract signing identity is not provisioned; cannot verify AAB signer")
    if set(shas) != {expected_sha}:
        raise PipelineError(f"AAB signer SHA-256 {shas} does not match contract expected {expected_sha}")
    if any(C.DEBUG_DN_RE.search(owner) for owner in owners):
        raise PipelineError(f"AAB is signed with an Android debug certificate: {owners}")
    signing = {
        "scheme": contract["signing"]["scheme"],
        "verificationTool": "jarsigner",
        "signerCount": len(shas),
        "certificateSha256": shas[0],
        "certificateDn": owners[0],
        "expectedSha256": expected_sha,
        "expectedSha256Matched": True,
        "debugCertificate": False,
        "verified": True,
        "jarVerified": True,
        "schemes": {"jar": True},
        "zipalignVerified": None,
    }
    return metadata, signing


def verify_signed_artifact(path: Path, contract: dict, kind: str, lock: dict) -> tuple[dict, dict]:
    if kind == "apk":
        return verify_apk_artifact(path, contract, lock)
    if kind == "aab":
        return verify_aab_artifact(path, contract, lock)
    raise PipelineError(f"Unsupported artifact kind: {kind!r}")


def _artifact_base(contract: dict) -> str:
    app = contract["application"]
    return f"{contract['contractId']}-{app['versionName']}-{app['versionCode']}"


def artifact_paths(out_dir: Path, contract: dict) -> dict:
    base = _artifact_base(contract)
    ext = contract["artifactType"]
    return {
        "base": base,
        "signed": out_dir / "signed" / f"{base}.{ext}",
        "staging": out_dir / "signed" / f".{base}.{ext}.staging",
        "receipt": out_dir / "receipts" / f"{base}.receipt.json",
        "gate": out_dir / "gates" / f"{base}.gate.json",
        "handoff": out_dir / "handoff" / f"{base}.handoff.json",
    }


# ---------------------------------------------------------------------------
# sign
# ---------------------------------------------------------------------------

def cmd_sign(args: argparse.Namespace) -> int:
    root = _resolve_root(args.root)
    contract_path = _resolve_path(args.contract, Path.cwd())
    raw_contract = K.read_json(contract_path)
    errors = C.validate_contract_data(raw_contract, filename=contract_path.name)
    if errors:
        raise PipelineError(f"Invalid contract {contract_path}:\n  - " + "\n  - ".join(errors))
    contract = raw_contract
    if contract["platform"] != "android" or contract["status"] != "active":
        raise PipelineError(f"Signing is only implemented for active Android contracts (got {contract['platform']}/{contract['status']})")
    identity = contract["signing"]["identity"]
    if identity["sha256"] == UNPROVISIONED or identity["provisioningStatus"] != "provisioned":
        raise PipelineError(
            f"Signing identity for {contract['contractId']} is UNPROVISIONED. Record the expected certificate SHA-256 "
            f"in {_display_path(contract_path, root)} and set provisioningStatus to 'provisioned' before signing."
        )
    out_dir = _resolve_path(args.out, Path.cwd()) if args.out else root / "release" / "out"
    provenance_path = _resolve_path(args.provenance, Path.cwd()) if args.provenance else out_dir / "build-provenance.json"
    provenance_sha = K.sha256_file(provenance_path)
    provenance = K.read_json(provenance_path)
    if provenance.get("kind") != "unsigned-build-provenance" or provenance.get("schemaVersion") != 1:
        raise PipelineError(f"Unsupported build provenance file: {provenance_path}")
    contract_sha = K.sha256_file(contract_path)
    matches = [c for c in provenance.get("contracts", []) if c.get("contractId") == contract["contractId"]]
    if len(matches) != 1:
        raise PipelineError(f"Contract {contract['contractId']} is not recorded in build provenance {provenance_path}; rebuild via build-unsigned")
    if matches[0].get("sha256") != contract_sha:
        raise PipelineError("Contract changed after build-unsigned (sha256 mismatch with provenance); rebuild before signing")
    source = provenance.get("source", {})
    if source.get("dirty") or not source.get("cleanBeforeBuild") or not source.get("cleanAfterBuild") or source.get("changedDuringBuild"):
        raise PipelineError("Build provenance is dirty or the source changed during the build; signing requires a clean trusted build")
    policy = C.check_source_policy(root, contract, expected_commit=source.get("commit"))
    if not policy["ok"]:
        raise PipelineError("Source policy rejected signing:\n  - " + "\n  - ".join(policy["problems"]))
    current_tree = C.compute_input_tree_hash(root)
    if current_tree != source.get("inputTreeSha256") or current_tree != source.get("inputTreeSha256AfterBuild"):
        raise PipelineError("Current input tree differs from the provenance input tree; source changed since build-unsigned")

    kind = contract["artifactType"]
    prov_artifact = (provenance.get("artifacts") or {}).get(kind)
    if not isinstance(prov_artifact, dict):
        raise PipelineError(f"Build provenance has no {kind} artifact")
    unsigned_path = (provenance_path.parent / prov_artifact["fileName"]).resolve()
    if not unsigned_path.is_file():
        raise PipelineError(f"Unsigned {kind} artifact missing: {unsigned_path}")
    unsigned_sha = K.sha256_file(unsigned_path)
    unsigned_size = unsigned_path.stat().st_size
    if unsigned_sha != prov_artifact.get("sha256") or unsigned_size != prov_artifact.get("size"):
        raise PipelineError(f"Unsigned {kind} artifact does not match build provenance (sha256/size mismatch)")

    lock = K.read_json(root / "release/toolchain.lock.json")
    paths = artifact_paths(out_dir, contract)
    signed_path, receipt_path = paths["signed"], paths["receipt"]

    # Idempotent repeat: if a complete matching signed output already exists, verify and return it.
    if receipt_path.exists():
        if not signed_path.is_file():
            raise PipelineError(f"Existing receipt without artifact: {receipt_path}; refusing to overwrite")
        try:
            summary = verify_receipt(root, receipt_path, contract_path)
        except PipelineError as exc:
            raise PipelineError(f"Existing signed output does not verify; refusing to overwrite ({receipt_path}): {exc}") from exc
        rec = summary["receipt"]
        if rec["build"]["sha256"] != provenance_sha or rec["artifact"]["sha256"] == unsigned_sha:
            raise PipelineError(f"Existing receipt was produced from different inputs; refusing to overwrite {receipt_path}")
        if rec["signing"]["certificateSha256"] != identity["sha256"]:
            raise PipelineError(f"Existing receipt signed with a different certificate; refusing to overwrite {receipt_path}")
        print(f"sign: already signed and verified {signed_path} sha256={rec['artifact']['sha256']} (no-op)")
        return 0
    if signed_path.exists():
        raise PipelineError(f"Refusing to overwrite existing signed artifact without receipt: {signed_path}")

    # Recompute unsigned metadata to make sure bytes still match contract before using credentials.
    aapt2 = K.android_tool("aapt2", lock["android"]["buildToolsVersion"])
    unsigned_meta = C.apk_metadata_from_aapt2(unsigned_path, aapt2) if kind == "apk" else C.manifest_metadata_from_aab(unsigned_path)
    meta_errors = C.evaluate_metadata(unsigned_meta, contract)
    if meta_errors:
        raise PipelineError("Unsigned artifact metadata does not match contract: " + "; ".join(meta_errors))

    ks_bytes, store_password, key_password = _credentials_from_env(contract)
    tool_env = _tool_env_with_secrets(contract, store_password, key_password)
    signed_dir = out_dir / "signed"
    signed_dir.mkdir(parents=True, exist_ok=True)
    staged_path = paths["staging"]
    if staged_path.exists():
        staged_path.unlink()

    try:
        with EphemeralWorkspace(root) as ws:
            ks_path = ws / "keystore.p12"
            flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0)
            fd = os.open(str(ks_path), flags, 0o600)
            try:
                payload = bytes(ks_bytes)
                offset = 0
                while offset < len(payload):
                    offset += os.write(fd, payload[offset:])
            finally:
                os.close(fd)
                ks_bytes[:] = b"\x00" * len(ks_bytes)
            try:
                os.chmod(ks_path, 0o600)
            except OSError:
                pass
            preflight = _preflight_identity(ks_path, contract, tool_env)
            ws_unsigned = ws / f"unsigned.{kind}"
            K.atomic_write_bytes(ws_unsigned, unsigned_path.read_bytes())
            ws_signed = ws / f"signed.{kind}"
            if kind == "apk":
                zipalign = K.android_tool("zipalign", lock["android"]["buildToolsVersion"])
                apksigner = K.android_tool("apksigner", lock["android"]["buildToolsVersion"])
                aligned = ws / "aligned.apk"
                K.run_cmd([zipalign, "-f", "-P", "16", "4", ws_unsigned, aligned], env=tool_env, timeout=180)
                K.run_cmd([
                    apksigner, "sign", "--ks", ks_path, "--ks-key-alias", identity["keyAlias"],
                    "--ks-type", identity["keystoreType"], "--ks-pass", "env:SB_STORE_PASS",
                    "--key-pass", "env:SB_KEY_PASS", "--out", ws_signed, aligned,
                ], env=tool_env, timeout=300)
                signing_tool = f"zipalign -P 16 4 + apksigner sign ({identity['keystoreType']}, {identity['keyAlias']})"
            else:
                jarsigner = K.jdk_tool("jarsigner")
                # jarsigner signs a JAR/AAB in place, so give it a private copy inside the ephemeral workspace.
                K.atomic_write_bytes(ws_signed, ws_unsigned.read_bytes())
                K.run_cmd([
                    jarsigner, "-J-Duser.language=en", "-J-Duser.country=US", "-keystore", ks_path,
                    "-storetype", identity["keystoreType"], "-storepass:env", "SB_STORE_PASS",
                    "-keypass:env", "SB_KEY_PASS", "-sigalg", "SHA256withRSA", "-digestalg", "SHA-256",
                    ws_signed, identity["keyAlias"],
                ], env=tool_env, timeout=300)
                signing_tool = f"jarsigner SHA256withRSA/SHA-256 ({identity['keystoreType']}, {identity['keyAlias']})"
            _, ws_signing = verify_signed_artifact(ws_signed, contract, kind, lock)
            if ws_signing["certificateSha256"] != preflight["certificateSha256"]:
                raise PipelineError("Post-sign certificate does not match preflight keystore certificate")
            # Stage a copy in the output directory and verify the exact staged bytes.
            K.atomic_write_bytes(staged_path, ws_signed.read_bytes())
        # Workspace has been removed here; only the signed artifact bytes remain staged.
        _, staged_signing = verify_signed_artifact(staged_path, contract, kind, lock)
        final_sha = K.sha256_file(staged_path)
        final_size = staged_path.stat().st_size
        receipt_dir = receipt_path.parent
        artifact_rel = _rel_posix(signed_path, receipt_dir)
        receipt = {
            "schemaVersion": K.SCHEMA_VERSION,
            "pipelineVersion": K.PIPELINE_VERSION,
            "kind": "release-artifact-receipt",
            "status": "signed-and-verified",
            "receiptId": "rcpt-" + uuid.uuid4().hex[:16],
            "createdAt": K.utc_now(),
            "contractId": contract["contractId"],
            "platform": contract["platform"],
            "channel": contract["channel"],
            "distribution": contract["distribution"],
            "artifactType": kind,
            "contract": {
                "path": _display_path(contract_path, root),
                "sha256": contract_sha,
                "authorization": contract["authorization"],
                "sourcePolicy": contract["sourcePolicy"],
                "appLinks": contract["appLinks"],
                "upgradeContract": contract["upgradeContract"],
            },
            "source": {
                "repository": policy["repository"],
                "commit": source["commit"],
                "matchedRef": policy["matchedRef"],
                "clean": True,
                "inputTreeSha256": source["inputTreeSha256"],
            },
            "toolchain": provenance.get("toolchain"),
            "build": {
                "provenanceFileName": _rel_posix(provenance_path, receipt_dir),
                "sha256": provenance_sha,
                "buildId": provenance.get("buildId"),
                "unsignedArtifact": {
                    "fileName": _rel_posix(unsigned_path, receipt_dir),
                    "sha256": unsigned_sha,
                    "size": unsigned_size,
                },
            },
            "artifact": {
                "artifactType": kind,
                "fileName": artifact_rel,
                "sha256": final_sha,
                "size": final_size,
            },
            "metadata": unsigned_meta,
            "signing": {
                "role": identity["role"],
                "kind": identity["kind"],
                "keyAlias": identity["keyAlias"],
                "keystoreType": identity["keystoreType"],
                "keyAlgorithm": identity["keyAlgorithm"],
                "keySizeBits": identity["keySizeBits"],
                "allowDebugCertificate": False,
                "signingTool": signing_tool,
                **staged_signing,
            },
            "relatedIdentities": contract["signing"].get("relatedIdentities", {}),
            "permissions": {
                "expectedDeclared": contract["permissions"]["expectedDeclared"],
                "permitted": contract["permissions"]["permitted"],
                "actual": unsigned_meta["permissions"],
            },
            "submission": {
                "status": "pending",
                "uploads": [],
                "testDistributions": [],
                "publicRelease": False,
                "note": "Preparation output only. No upload, testing-channel distribution, or public release was performed.",
            },
        }
        if signed_path.exists() or receipt_path.exists():
            raise PipelineError(f"Signed artifact or receipt appeared concurrently: {signed_path}")
        os.replace(staged_path, signed_path)
        try:
            K.dump_json_atomic(receipt_path, receipt)
        except Exception:
            if signed_path.exists():
                signed_path.unlink()
            raise
        print(f"sign: signed and verified {_display_path(signed_path, root)}")
        print(f"sign: artifact sha256={final_sha} size={final_size} signer={staged_signing['certificateSha256']} role={identity['role']}")
        print(f"sign: receipt {_display_path(receipt_path, root)}")
        return 0
    finally:
        if staged_path.exists():
            try:
                staged_path.unlink()
            except OSError:
                pass


# ---------------------------------------------------------------------------
# verify
# ---------------------------------------------------------------------------

def verify_receipt(root: Path, receipt_path: Path, contract_path: Optional[Path] = None) -> dict:
    root = Path(root).resolve()
    receipt_path = Path(receipt_path).resolve()
    if not receipt_path.is_file():
        raise PipelineError(f"Receipt not found: {receipt_path}")
    receipt = K.read_json(receipt_path)
    receipt_dir = receipt_path.parent
    if receipt.get("kind") != "release-artifact-receipt" or receipt.get("schemaVersion") != 1:
        raise PipelineError(f"Not a release artifact receipt: {receipt_path}")
    if receipt.get("status") != "signed-and-verified":
        raise PipelineError(f"Receipt status is not signed-and-verified: {receipt.get('status')!r}")
    if contract_path is None:
        recorded = Path(receipt.get("contract", {}).get("path", ""))
        contract_path = recorded if recorded.is_absolute() else root / recorded
    contract_path = Path(contract_path).resolve()
    if not contract_path.is_file():
        raise PipelineError(f"Contract recorded by receipt is missing: {contract_path}")
    contract = K.read_json(contract_path)
    errs = C.validate_contract_data(contract, filename=contract_path.name)
    if errs:
        raise PipelineError(f"Contract {contract_path} is invalid:\n  - " + "\n  - ".join(errs))
    cid = receipt.get("contractId")
    if contract.get("contractId") != cid or receipt.get("channel") != contract["channel"] or receipt.get("platform") != contract["platform"]:
        raise PipelineError("Receipt contractId/platform/channel do not match the contract")
    if receipt.get("artifactType") != contract["artifactType"]:
        raise PipelineError("Receipt artifactType does not match the contract")
    if K.sha256_file(contract_path) != receipt.get("contract", {}).get("sha256"):
        raise PipelineError("Contract file changed after signing (sha256 mismatch with receipt)")
    if receipt["contract"].get("authorization") != contract["authorization"]:
        raise PipelineError("Receipt authorization snapshot does not match the contract")
    if receipt["contract"].get("appLinks") != contract["appLinks"] or receipt["contract"].get("upgradeContract") != contract["upgradeContract"]:
        raise PipelineError("Receipt contract snapshot (appLinks/upgradeContract) does not match the contract")
    lock_path = root / "release/toolchain.lock.json"
    if not lock_path.is_file():
        raise PipelineError(f"Toolchain lock missing: {lock_path}")
    lock = K.read_json(lock_path)
    kind = contract["artifactType"]
    artifact_path = (receipt_dir / receipt["artifact"]["fileName"]).resolve()
    if not artifact_path.is_file():
        raise PipelineError(f"Signed artifact missing: {artifact_path}")
    if artifact_path.stat().st_size != receipt["artifact"].get("size"):
        raise PipelineError("Signed artifact size does not match receipt")
    actual_sha = K.sha256_file(artifact_path)
    if actual_sha != receipt["artifact"].get("sha256"):
        raise PipelineError(f"Signed artifact sha256 {actual_sha} does not match receipt {receipt['artifact'].get('sha256')}")
    metadata, signing = verify_signed_artifact(artifact_path, contract, kind, lock)
    recorded_meta = receipt.get("metadata", {})
    for key in ("packageId", "versionName", "versionCode", "minSdk", "targetSdk", "compileSdk", "permissions"):
        if recorded_meta.get(key) != metadata.get(key):
            raise PipelineError(f"Re-read artifact metadata '{key}' does not match receipt")
    rec_sign = receipt.get("signing", {})
    for key in ("scheme", "verificationTool", "signerCount", "certificateSha256", "certificateDn", "expectedSha256",
                "expectedSha256Matched", "debugCertificate", "verified", "jarVerified", "schemes", "zipalignVerified"):
        if rec_sign.get(key) != signing.get(key):
            raise PipelineError(f"Re-verified signing field '{key}' does not match receipt")
    identity = contract["signing"]["identity"]
    if rec_sign.get("role") != identity["role"] or rec_sign.get("kind") != identity["kind"] or rec_sign.get("keyAlias") != identity["keyAlias"]:
        raise PipelineError("Receipt signing identity does not match contract identity")
    if rec_sign.get("expectedSha256") != identity["sha256"] or rec_sign.get("expectedSha256Matched") is not True:
        raise PipelineError("Receipt does not prove the contract's expected signer fingerprint")
    if rec_sign.get("debugCertificate") is not False or rec_sign.get("allowDebugCertificate") is not False:
        raise PipelineError("Receipt does not explicitly reject debug identities")
    # Build provenance chain
    prov_path = (receipt_dir / receipt.get("build", {}).get("provenanceFileName", "")).resolve()
    if not receipt.get("build", {}).get("provenanceFileName") or not prov_path.is_file():
        raise PipelineError(f"Build provenance recorded by receipt is missing: {prov_path}")
    prov_sha = K.sha256_file(prov_path)
    if prov_sha != receipt["build"].get("sha256"):
        raise PipelineError("Build provenance sha256 does not match receipt")
    prov = K.read_json(prov_path)
    if prov.get("kind") != "unsigned-build-provenance" or prov.get("buildId") != receipt["build"].get("buildId"):
        raise PipelineError("Build provenance kind/buildId does not match receipt")
    prov_contracts = [c for c in prov.get("contracts", []) if c.get("contractId") == cid]
    if len(prov_contracts) != 1 or prov_contracts[0].get("sha256") != K.sha256_file(contract_path):
        raise PipelineError("Build provenance does not record this exact contract")
    prov_art = (prov.get("artifacts") or {}).get(kind, {})
    rec_unsigned = receipt["build"].get("unsignedArtifact", {})
    if prov_art.get("sha256") != rec_unsigned.get("sha256") or prov_art.get("size") != rec_unsigned.get("size"):
        raise PipelineError("Receipt unsigned artifact record does not match build provenance")
    unsigned_path = (prov_path.parent / prov_art.get("fileName", "")).resolve()
    if not unsigned_path.is_file():
        raise PipelineError(f"Unsigned artifact from provenance is missing: {unsigned_path}")
    if K.sha256_file(unsigned_path) != prov_art.get("sha256"):
        raise PipelineError("Unsigned artifact no longer matches build provenance")
    return {
        "valid": True,
        "receiptPath": str(receipt_path),
        "receiptSha256": K.sha256_file(receipt_path),
        "artifactPath": str(artifact_path),
        "artifactSha256": actual_sha,
        "artifactSize": artifact_path.stat().st_size,
        "contractPath": str(contract_path),
        "contract": contract,
        "receipt": receipt,
        "metadata": metadata,
        "signing": signing,
        "provenancePath": str(prov_path),
        "provenanceSha256": prov_sha,
    }


def cmd_verify(args: argparse.Namespace) -> int:
    root = _resolve_root(args.root)
    receipt_path = _resolve_path(args.receipt, Path.cwd())
    contract_path = _resolve_path(args.contract, Path.cwd()) if args.contract else None
    summary = verify_receipt(root, receipt_path, contract_path)
    out = {
        "valid": True,
        "contractId": summary["receipt"]["contractId"],
        "channel": summary["receipt"]["channel"],
        "artifactType": summary["receipt"]["artifactType"],
        "artifactPath": _display_path(Path(summary["artifactPath"]), root),
        "artifactSha256": summary["artifactSha256"],
        "artifactSize": summary["artifactSize"],
        "certificateSha256": summary["signing"]["certificateSha256"],
        "signerCount": summary["signing"]["signerCount"],
        "jarVerified": summary["signing"]["jarVerified"],
        "schemes": summary["signing"]["schemes"],
        "source": summary["receipt"]["source"],
        "buildId": summary["receipt"]["build"]["buildId"],
    }
    if args.json:
        K.print_json(out)
    else:
        print(f"verify: OK {out['artifactPath']} ({out['artifactType']}, channel={out['channel']})")
        print(f"verify: sha256={out['artifactSha256']} signer={out['certificateSha256']} signers={out['signerCount']}")
        print(f"verify: jarVerified={out['jarVerified']} schemes={out['schemes']} buildId={out['buildId']}")
    return 0


# ---------------------------------------------------------------------------
# gate + handoff
# ---------------------------------------------------------------------------

def _load_valid_contract(contract_path: Path) -> dict:
    contract = K.read_json(contract_path)
    errs = C.validate_contract_data(contract, filename=contract_path.name)
    if errs:
        raise PipelineError(f"Invalid contract {contract_path}:\n  - " + "\n  - ".join(errs))
    return contract


def _gate_matches(existing: dict, candidate: dict) -> bool:
    keys = ("decision", "action", "contractId", "channel", "artifactType", "artifact", "receipt", "signing", "source", "authorization")
    return all(existing.get(k) == candidate.get(k) for k in keys)


def run_gate(root: Path, contract_path: Path, receipt_path: Path, out_dir: Path, action: str, *, emit: bool = True) -> dict:
    root = Path(root).resolve()
    contract_path = Path(contract_path).resolve()
    contract = _load_valid_contract(contract_path)
    if contract["platform"] != "android" or contract["status"] != "active":
        raise PipelineError(f"Gate denied: contract {contract['contractId']} is not an active Android contract")
    auth_key = C.ACTION_TO_AUTH_KEY[action]
    if contract["authorization"].get(auth_key) is not True:
        raise PipelineError(
            f"Gate denied: action '{action}' is not authorized by contract {contract['contractId']} "
            f"(authorization.{auth_key}=false). Deliver the verified artifact and receipt; submission stays pending."
        )
    receipt_path = Path(receipt_path).resolve()
    summary = verify_receipt(root, receipt_path, contract_path)
    receipt = summary["receipt"]
    policy = C.check_source_policy(root, contract, expected_commit=receipt["source"]["commit"])
    if not policy["ok"]:
        raise PipelineError("Gate denied: source policy check failed:\n  - " + "\n  - ".join(policy["problems"]))
    current_tree = C.compute_input_tree_hash(root)
    if current_tree != receipt["source"]["inputTreeSha256"]:
        raise PipelineError("Gate denied: current input tree differs from the receipt source input tree")
    paths = artifact_paths(out_dir, contract)
    gate_path = paths["gate"]
    gate_dir = gate_path.parent
    candidate = {
        "schemaVersion": K.SCHEMA_VERSION,
        "pipelineVersion": K.PIPELINE_VERSION,
        "kind": "release-gate-decision",
        "decision": "allowed",
        "action": action,
        "contractId": contract["contractId"],
        "channel": contract["channel"],
        "distribution": contract["distribution"],
        "artifactType": contract["artifactType"],
        "artifact": {
            "fileName": _rel_posix(Path(summary["artifactPath"]), gate_dir),
            "sha256": summary["artifactSha256"],
            "size": summary["artifactSize"],
        },
        "receipt": {
            "fileName": _rel_posix(receipt_path, gate_dir),
            "sha256": summary["receiptSha256"],
        },
        "signing": {
            "role": receipt["signing"]["role"],
            "certificateSha256": receipt["signing"]["certificateSha256"],
            "expectedSha256Matched": True,
            "debugCertificate": False,
        },
        "source": {
            "commit": receipt["source"]["commit"],
            "matchedRef": policy["matchedRef"],
            "inputTreeSha256": receipt["source"]["inputTreeSha256"],
        },
        "authorization": contract["authorization"],
        "submissionStatus": "pending",
        "checks": [
            "contract structurally valid and sha256 matches receipt snapshot",
            "artifact size and sha256 match receipt",
            "signature and metadata re-verified against contract expected identity",
            "build provenance and unsigned artifact chain match",
            "source commit is clean and on an allowed trusted ref",
            "requested action is explicitly authorized by contract",
        ],
    }
    if gate_path.is_file():
        try:
            existing = K.read_json(gate_path)
        except PipelineError:
            existing = None
        if isinstance(existing, dict) and existing.get("decision") == "allowed" and _gate_matches(existing, candidate):
            gate = existing
        else:
            gate = {**candidate, "evaluatedAt": K.utc_now()}
            K.dump_json_atomic(gate_path, gate)
    else:
        gate = {**candidate, "evaluatedAt": K.utc_now()}
        K.dump_json_atomic(gate_path, gate)
    result = {"gate": gate, "gatePath": gate_path, "gateSha256": K.sha256_file(gate_path), "summary": summary}
    if emit:
        print(f"gate: ALLOWED action={action} contract={contract['contractId']} artifact={_display_path(Path(summary['artifactPath']), root)}")
        print(f"gate: sha256={summary['artifactSha256']} receipt={_display_path(receipt_path, root)}")
        print(f"gate: decision file {_display_path(gate_path, root)}")
    return result


def cmd_gate(args: argparse.Namespace) -> int:
    root = _resolve_root(args.root)
    contract_path = _resolve_path(args.contract, Path.cwd())
    contract = _load_valid_contract(contract_path)
    out_dir = _resolve_path(args.out, Path.cwd()) if args.out else root / "release" / "out"
    paths = artifact_paths(out_dir, contract)
    receipt_path = _resolve_path(args.receipt, Path.cwd()) if args.receipt else paths["receipt"]
    run_gate(root, contract_path, receipt_path, out_dir, args.action)
    return 0


def _handoff_payload(summary: dict, gate_result: dict, contract: dict, action: str) -> dict:
    handoff_dir = Path(gate_result["gatePath"]).resolve().parent.parent / "handoff"
    receipt_path = Path(summary["receiptPath"])
    artifact_path = Path(summary["artifactPath"])
    gate_path = Path(gate_result["gatePath"])
    return {
        "schemaVersion": K.SCHEMA_VERSION,
        "pipelineVersion": K.PIPELINE_VERSION,
        "kind": "release-handoff",
        "status": "pending-submission",
        "handoffId": "hand-" + uuid.uuid4().hex[:16],
        "createdAt": K.utc_now(),
        "action": action,
        "contractId": contract["contractId"],
        "platform": contract["platform"],
        "channel": contract["channel"],
        "distribution": contract["distribution"],
        "artifactType": contract["artifactType"],
        "artifact": {
            "fileName": _rel_posix(artifact_path, handoff_dir),
            "sha256": summary["artifactSha256"],
            "size": summary["artifactSize"],
        },
        "receipt": {
            "fileName": _rel_posix(receipt_path, handoff_dir),
            "sha256": summary["receiptSha256"],
        },
        "gate": {
            "fileName": _rel_posix(gate_path, handoff_dir),
            "sha256": gate_result["gateSha256"],
            "decision": "allowed",
            "action": action,
        },
        "contract": {
            "path": summary["receipt"]["contract"]["path"],
            "sha256": summary["receipt"]["contract"]["sha256"],
        },
        "source": summary["receipt"]["source"],
        "toolchain": summary["receipt"]["toolchain"],
        "metadata": summary["metadata"],
        "signing": {
            "role": summary["receipt"]["signing"]["role"],
            "kind": summary["receipt"]["signing"]["kind"],
            "scheme": summary["receipt"]["signing"]["scheme"],
            "verificationTool": summary["receipt"]["signing"]["verificationTool"],
            "signerCount": summary["receipt"]["signing"]["signerCount"],
            "certificateSha256": summary["receipt"]["signing"]["certificateSha256"],
            "certificateDn": summary["receipt"]["signing"]["certificateDn"],
            "expectedSha256Matched": True,
            "debugCertificate": False,
            "jarVerified": summary["receipt"]["signing"]["jarVerified"],
            "schemes": summary["receipt"]["signing"]["schemes"],
            "zipalignVerified": summary["receipt"]["signing"]["zipalignVerified"],
        },
        "relatedIdentities": summary["receipt"].get("relatedIdentities", {}),
        "appLinks": contract["appLinks"],
        "upgradeContract": contract["upgradeContract"],
        "submission": {
            "status": "pending",
            "performed": [],
            "uploadAuthorized": contract["authorization"]["upload"],
            "testDistributionAuthorized": contract["authorization"]["testDistribution"],
            "publicReleaseAuthorized": contract["authorization"]["publicRelease"],
            "note": (
                "Preparation is authorized. Hand off this exact artifact, receipt, and gate record for any separately "
                "authorized upload, testing-channel distribution, or public release. Nothing was uploaded, distributed, "
                "or published by this pipeline; no rebuild is permitted after this handoff."
            ),
        },
    }


def _existing_handoff_valid(root: Path, handoff_path: Path, contract_path: Path, receipt_path: Path, out_dir: Path, contract: dict) -> Optional[dict]:
    try:
        existing = K.read_json(handoff_path)
    except PipelineError:
        return None
    if existing.get("kind") != "release-handoff" or existing.get("status") != "pending-submission":
        return None
    hdir = handoff_path.parent
    gate_path = (hdir / existing.get("gate", {}).get("fileName", "")).resolve()
    if not gate_path.is_file() or K.sha256_file(gate_path) != existing["gate"].get("sha256"):
        return None
    gate = K.read_json(gate_path)
    if gate.get("decision") != "allowed" or gate.get("action") != "prepare":
        return None
    summary = verify_receipt(root, receipt_path, contract_path)
    if existing.get("artifact", {}).get("sha256") != summary["artifactSha256"]:
        return None
    if existing.get("receipt", {}).get("sha256") != summary["receiptSha256"]:
        return None
    if gate.get("artifact", {}).get("sha256") != summary["artifactSha256"] or gate.get("receipt", {}).get("sha256") != summary["receiptSha256"]:
        return None
    policy = C.check_source_policy(root, contract, expected_commit=summary["receipt"]["source"]["commit"])
    if not policy["ok"]:
        return None
    if C.compute_input_tree_hash(root) != summary["receipt"]["source"]["inputTreeSha256"]:
        return None
    return existing


def cmd_handoff(args: argparse.Namespace) -> int:
    root = _resolve_root(args.root)
    if args.action != "prepare":
        raise PipelineError("Handoff only supports --action prepare; uploads, testing-channel distribution, and public release are not implemented by this pipeline")
    contract_path = _resolve_path(args.contract, Path.cwd())
    contract = _load_valid_contract(contract_path)
    out_dir = _resolve_path(args.out, Path.cwd()) if args.out else root / "release" / "out"
    paths = artifact_paths(out_dir, contract)
    receipt_path = _resolve_path(args.receipt, Path.cwd()) if args.receipt else paths["receipt"]
    handoff_path = paths["handoff"]
    if handoff_path.is_file():
        existing = _existing_handoff_valid(root, handoff_path, contract_path, receipt_path, out_dir, contract)
        if existing is None:
            raise PipelineError(
                f"Existing handoff {handoff_path} does not match the current verified receipt/artifact/gate; refusing to overwrite. "
                "Use a new --out directory or remove the stale handoff deliberately."
            )
        print(f"handoff: already exists and still valid {_display_path(handoff_path, root)} (no-op)")
        print(f"handoff: submission status={existing['submission']['status']} artifact sha256={existing['artifact']['sha256']}")
        return 0
    gate_result = run_gate(root, contract_path, receipt_path, out_dir, "prepare", emit=False)
    payload = _handoff_payload(gate_result["summary"], gate_result, contract, "prepare")
    K.dump_json_atomic(handoff_path, payload)
    print(f"handoff: prepared exact artifact {_display_path(Path(gate_result['summary']['artifactPath']), root)}")
    print(f"handoff: artifact sha256={payload['artifact']['sha256']} size={payload['artifact']['size']}")
    print(f"handoff: manifest {_display_path(handoff_path, root)}")
    print("handoff: submission status=pending (nothing uploaded or published)")
    return 0


# ---------------------------------------------------------------------------
# check-upgrade
# ---------------------------------------------------------------------------

def cmd_check_upgrade(args: argparse.Namespace) -> int:
    root = _resolve_root(args.root)
    prev_receipt_path = _resolve_path(args.previous_receipt, Path.cwd())
    cand_receipt_path = _resolve_path(args.candidate_receipt, Path.cwd())
    prev_receipt = K.read_json(prev_receipt_path)
    cand_receipt = K.read_json(cand_receipt_path)
    prev_contract_arg = _resolve_path(args.previous_contract, Path.cwd()) if args.previous_contract else None
    cand_contract_arg = _resolve_path(args.candidate_contract, Path.cwd()) if args.candidate_contract else None
    if args.verify:
        prev_receipt = verify_receipt(root, prev_receipt_path, prev_contract_arg)["receipt"]
        cand_receipt = verify_receipt(root, cand_receipt_path, cand_contract_arg)["receipt"]
    prev_contract_path = prev_contract_arg if prev_contract_arg is not None else root / prev_receipt["contract"]["path"]
    cand_contract_path = cand_contract_arg if cand_contract_arg is not None else root / cand_receipt["contract"]["path"]
    prev_contract = _load_valid_contract(prev_contract_path)
    cand_contract = _load_valid_contract(cand_contract_path)
    result = C.evaluate_upgrade(prev_receipt, cand_receipt, prev_contract, cand_contract)
    if args.json:
        K.print_json(result)
    else:
        print(f"check-upgrade: {'COMPATIBLE' if result['compatible'] else 'INCOMPATIBLE'} lineage={result['lineage']} versionCode {result['previousVersionCode']} -> {result['candidateVersionCode']}")
        for warn in result["warnings"]:
            print(f"  warning: {warn}")
        for err in result["errors"]:
            print(f"  error: {err}")
    return 0 if result["compatible"] else 2


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="release_pipeline.py",
        description="SongBuddy mobile release pipeline: signed, verified, receipted artifacts; never uploads or publishes.",
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {K.PIPELINE_VERSION}")
    sub = parser.add_subparsers(dest="command", required=True)

    p = sub.add_parser("check-contracts", help="validate contracts, repository facts, toolchain pins, and runtime versions")
    p.add_argument("--root", help="repository root (default: parent of release/)")
    p.add_argument("--contract", action="append", help="contract file (repeatable; default: all release/contracts/*.json)")
    p.add_argument("--json", action="store_true", help="emit full JSON report")
    p.set_defaults(func=cmd_check_contracts)

    p = sub.add_parser("build-unsigned", help="cap sync + release build with all signing secrets stripped from env")
    p.add_argument("--root")
    p.add_argument("--out", help="output directory (default: <root>/release/out)")
    p.add_argument("--contract", action="append")
    p.set_defaults(func=cmd_build_unsigned)

    p = sub.add_parser("sign", help="sign one unsigned artifact in an ephemeral workspace and write a verified receipt")
    p.add_argument("--root")
    p.add_argument("--contract", required=True)
    p.add_argument("--provenance", help="build-provenance.json (default: <out>/build-provenance.json)")
    p.add_argument("--out", help="output directory (default: <root>/release/out)")
    p.set_defaults(func=cmd_sign)

    p = sub.add_parser("verify", help="re-verify an exact artifact against its receipt, contract, and build provenance")
    p.add_argument("--root")
    p.add_argument("--receipt", required=True)
    p.add_argument("--contract", help="override contract path recorded in receipt")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_verify)

    p = sub.add_parser("gate", help="gate an action (default prepare) on exact artifact, source policy, and contract authorization")
    p.add_argument("--root")
    p.add_argument("--contract", required=True)
    p.add_argument("--receipt", help="default: <out>/receipts/<contractId>-<versionName>-<versionCode>.receipt.json")
    p.add_argument("--out", help="output directory (default: <root>/release/out)")
    p.add_argument("--action", default="prepare", choices=list(C.ACTION_TO_AUTH_KEY))
    p.set_defaults(func=cmd_gate)

    p = sub.add_parser("handoff", help="write a pending-submission handoff for the exact gated artifact (no rebuild, no upload)")
    p.add_argument("--root")
    p.add_argument("--contract", required=True)
    p.add_argument("--receipt")
    p.add_argument("--out", help="output directory (default: <root>/release/out)")
    p.add_argument("--action", default="prepare", choices=list(C.ACTION_TO_AUTH_KEY))
    p.set_defaults(func=cmd_handoff)

    p = sub.add_parser("check-upgrade", help="check applicationId, versionCode, channel, and signing lineage compatibility")
    p.add_argument("--root")
    p.add_argument("--previous-receipt", required=True)
    p.add_argument("--candidate-receipt", required=True)
    p.add_argument("--previous-contract")
    p.add_argument("--candidate-contract")
    p.add_argument("--verify", action="store_true", help="re-verify both receipts/artifacts before comparing")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=cmd_check_upgrade)

    return parser


def main(argv: Optional[list] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except PipelineError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        print("ERROR: interrupted", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
