"""Contract, toolchain, provenance, and artifact metadata checks (stdlib only)."""
from __future__ import annotations

import datetime as _dt
import os
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from typing import Any, Optional

from release import common as K
from release.common import PipelineError, UNPROVISIONED


SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
GIT_SHA_RE = re.compile(r"^[0-9a-f]{40}$")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
ENV_RE = re.compile(r"^[A-Z][A-Z0-9_]+$")
KEY_ALIAS_RE = re.compile(r"^[A-Za-z0-9._-]+$")
VERSION_NAME_RE = re.compile(r"^[0-9A-Za-z][0-9A-Za-z._+-]*$")
PERMISSION_RE = re.compile(r"^[A-Za-z0-9_.]+$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
DEBUG_DN_RE = re.compile(r"(^|[,=/\s])CN=Android Debug($|[,/\s])", re.IGNORECASE)

ANDROID_CHANNEL_SHAPES = {
    "play": ("aab", "google-play"),
    "direct": ("apk", "direct-apk"),
    "internal-test": ("apk", "internal-test-apk"),
}
ANDROID_IDENTITY_ROLES = {
    "play": ("uploadKey", "upload"),
    "direct": ("releaseKey", "release"),
    "internal-test": ("testKey", "test"),
}
ANDROID_SIGNING_LINEAGE = {
    "play": "appSigningKey",
    "direct": "releaseKey",
    "internal-test": "testKey",
}
ANDROID_APP_LINKS_TRUST = {
    "play": "appSigningKey",
    "direct": "releaseKey",
    "internal-test": "testKey",
}
AUTH_KEYS = ("prepare", "testDistribution", "upload", "publicRelease")
ACTION_TO_AUTH_KEY = {
    "prepare": "prepare",
    "test-distribution": "testDistribution",
    "upload": "upload",
    "public-release": "publicRelease",
}


def is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_bool(value: Any) -> bool:
    return isinstance(value, bool)


def is_nonempty_str(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def check_keys(obj: Any, label: str, required: set, optional: set, errors: list) -> bool:
    if not isinstance(obj, dict):
        errors.append(f"{label}: must be an object")
        return False
    missing = sorted(required - set(obj))
    unknown = sorted(set(obj) - required - optional)
    if missing:
        errors.append(f"{label}: missing keys {missing}")
    if unknown:
        errors.append(f"{label}: unknown keys {unknown} (typos are rejected on purpose)")
    return not missing


def _check_sha_or_unprovisioned(value: Any, label: str, errors: list) -> None:
    if value == UNPROVISIONED:
        return
    if not isinstance(value, str) or not SHA256_RE.match(value):
        errors.append(f"{label}: must be 64 lowercase hex characters or {UNPROVISIONED}")


def _check_provisioning(sha: Any, status: Any, label: str, errors: list) -> None:
    if status not in ("pending", "provisioned"):
        errors.append(f"{label}.provisioningStatus: must be 'pending' or 'provisioned'")
        return
    if status == "pending" and sha != UNPROVISIONED:
        errors.append(f"{label}: provisioningStatus 'pending' requires sha256 {UNPROVISIONED}")
    if status == "provisioned" and (not isinstance(sha, str) or not SHA256_RE.match(sha)):
        errors.append(f"{label}: provisioningStatus 'provisioned' requires a 64-hex sha256")


def validate_contract_data(data: Any, filename: Optional[str] = None) -> list:
    """Return a list of human-readable contract errors (empty means valid)."""
    errors: list = []
    if not isinstance(data, dict):
        return ["contract: top-level JSON value must be an object"]
    base_required = {
        "schemaVersion", "contractId", "platform", "channel", "distribution",
        "status", "artifactType", "application", "sourcePolicy", "signing",
        "authorization", "notes",
    }
    base_optional = {"appLinks", "permissions", "upgradeContract", "statusReason"}
    if not check_keys(data, "contract", base_required, base_optional, errors):
        if not isinstance(data, dict):
            return errors
    if data.get("schemaVersion") != 1:
        errors.append("schemaVersion: must be 1")
    cid = data.get("contractId")
    if not isinstance(cid, str) or not ID_RE.match(cid):
        errors.append("contractId: must match ^[a-z0-9][a-z0-9-]*$")
    elif filename:
        stem = Path(filename).name
        stem = stem[:-5] if stem.endswith(".json") else Path(stem).stem
        if cid != stem:
            errors.append(f"contractId '{cid}' must match file name '{stem}.json'")
    platform = data.get("platform")
    channel = data.get("channel")
    status = data.get("status")
    if not isinstance(channel, str) or not ID_RE.match(channel):
        errors.append("channel: must match ^[a-z0-9][a-z0-9-]*$")
    if platform == "android":
        shape = ANDROID_CHANNEL_SHAPES.get(channel)
        if not shape:
            errors.append(f"channel: unknown Android channel '{channel}'")
        else:
            if data.get("artifactType") != shape[0]:
                errors.append(f"artifactType: channel {channel} requires '{shape[0]}'")
            if data.get("distribution") != shape[1]:
                errors.append(f"distribution: channel {channel} requires '{shape[1]}'")
        if status != "active":
            errors.append("status: active Android contracts must have status 'active'")
        _validate_android_contract(data, errors)
    elif platform == "ios":
        if channel != "app-store":
            errors.append("channel: iOS contracts must use channel 'app-store'")
        if data.get("artifactType") != "ipa" or data.get("distribution") != "app-store":
            errors.append("iOS contract requires artifactType 'ipa' and distribution 'app-store'")
        if status not in ("active", "not-configured"):
            errors.append("status: iOS status must be 'active' or 'not-configured'")
        _validate_ios_contract(data, errors)
    else:
        errors.append("platform: must be 'android' or 'ios'")
    if "notes" in data and not isinstance(data.get("notes"), str):
        errors.append("notes: must be a string")
    _validate_shared(data, errors)
    return errors


def _validate_shared(data: dict, errors: list) -> None:
    source = data.get("sourcePolicy")
    if check_keys(source, "sourcePolicy", {"repository", "allowedRefs", "requireCleanWorktree"}, set(), errors):
        if not isinstance(source.get("repository"), str) or not REPO_RE.match(source["repository"]):
            errors.append("sourcePolicy.repository: must be 'owner/repo'")
        refs = source.get("allowedRefs")
        if not isinstance(refs, list) or not refs or not all(isinstance(r, str) and r.startswith("refs/heads/") and len(r) > 11 for r in refs):
            errors.append("sourcePolicy.allowedRefs: must be a non-empty list of refs/heads/<branch>")
        if not is_bool(source.get("requireCleanWorktree")):
            errors.append("sourcePolicy.requireCleanWorktree: must be a boolean")
        elif data.get("status") == "active" and source.get("requireCleanWorktree") is not True:
            errors.append("sourcePolicy.requireCleanWorktree: active contracts must require a clean worktree")
    auth = data.get("authorization")
    if check_keys(auth, "authorization", set(AUTH_KEYS), set(), errors):
        for key in AUTH_KEYS:
            if not is_bool(auth.get(key)):
                errors.append(f"authorization.{key}: must be a boolean")
        if isinstance(auth.get("publicRelease"), bool) and auth.get("publicRelease") and not auth.get("upload"):
            errors.append("authorization: publicRelease cannot be true unless upload is also authorized")
        if data.get("status") == "not-configured" and any(auth.get(k) is True for k in AUTH_KEYS):
            errors.append("authorization: a not-configured contract cannot authorize any action")


def _validate_credentials(creds: Any, label: str, errors: list) -> None:
    keys = {"keystoreBase64Env", "storePasswordEnv", "keyPasswordEnv"}
    if not check_keys(creds, label, keys, set(), errors):
        return
    names = []
    for key in sorted(keys):
        value = creds.get(key)
        if not isinstance(value, str) or not ENV_RE.match(value):
            errors.append(f"{label}.{key}: must be an environment variable name (A-Z, 0-9, _)")
        else:
            names.append(value)
    if len(set(names)) != len(names):
        errors.append(f"{label}: keystoreBase64Env, storePasswordEnv and keyPasswordEnv must be distinct")


def _validate_identity(identity: Any, label: str, expected_role: str, expected_kind: str, errors: list) -> None:
    required = {
        "role", "kind", "keyAlias", "keystoreType", "credentials", "keyAlgorithm",
        "keySizeBits", "sha256", "provisioningStatus", "secretStore",
    }
    if not check_keys(identity, label, required, set(), errors):
        return
    if identity.get("role") != expected_role:
        errors.append(f"{label}.role: must be '{expected_role}'")
    if identity.get("kind") != expected_kind:
        errors.append(f"{label}.kind: must be '{expected_kind}'")
    if not isinstance(identity.get("keyAlias"), str) or not KEY_ALIAS_RE.match(identity["keyAlias"]):
        errors.append(f"{label}.keyAlias: must match {KEY_ALIAS_RE.pattern}")
    if identity.get("keystoreType") not in ("PKCS12", "JKS"):
        errors.append(f"{label}.keystoreType: must be 'PKCS12' or 'JKS'")
    if identity.get("keyAlgorithm") != "RSA":
        errors.append(f"{label}.keyAlgorithm: must be 'RSA'")
    if not is_int(identity.get("keySizeBits")) or identity["keySizeBits"] < 2048:
        errors.append(f"{label}.keySizeBits: must be an integer >= 2048")
    _check_sha_or_unprovisioned(identity.get("sha256"), f"{label}.sha256", errors)
    _check_provisioning(identity.get("sha256"), identity.get("provisioningStatus"), label, errors)
    if not is_nonempty_str(identity.get("secretStore")):
        errors.append(f"{label}.secretStore: must describe the approved secret store")
    _validate_credentials(identity.get("credentials"), f"{label}.credentials", errors)


def _validate_android_contract(data: dict, errors: list) -> None:
    channel = data.get("channel")
    app = data.get("application")
    if check_keys(app, "application", {"packageId", "versionName", "versionCode", "minSdk", "targetSdk", "compileSdk"}, set(), errors):
        if not isinstance(app.get("packageId"), str) or not PERMISSION_RE.match(app["packageId"]):
            errors.append("application.packageId: must be a valid Android applicationId")
        if not isinstance(app.get("versionName"), str) or not VERSION_NAME_RE.match(app["versionName"]):
            errors.append("application.versionName: invalid version name")
        if not is_int(app.get("versionCode")) or app["versionCode"] < 1:
            errors.append("application.versionCode: must be a positive integer")
        for key in ("minSdk", "targetSdk", "compileSdk"):
            if not is_int(app.get(key)) or not (1 <= app[key] <= 1000):
                errors.append(f"application.{key}: must be an integer SDK level")

    signing = data.get("signing")
    if check_keys(signing, "signing", {"scheme", "verificationTool", "identity", "relatedIdentities", "allowDebugCertificate", "expectedVerification"}, set(), errors):
        expected_scheme = "jar" if channel == "play" else "apk"
        expected_tool = "jarsigner" if channel == "play" else "apksigner"
        if signing.get("scheme") != expected_scheme:
            errors.append(f"signing.scheme: must be '{expected_scheme}'")
        if signing.get("verificationTool") != expected_tool:
            errors.append(f"signing.verificationTool: must be '{expected_tool}'")
        if signing.get("allowDebugCertificate") is not False:
            errors.append("signing.allowDebugCertificate: must be false (debug identities are never allowed)")
        ev = signing.get("expectedVerification")
        if check_keys(ev, "signing.expectedVerification", {"signerCount", "requireJarVerified"}, set(), errors):
            if ev.get("signerCount") != 1:
                errors.append("signing.expectedVerification.signerCount: pipeline supports exactly 1 signer")
            if not is_bool(ev.get("requireJarVerified")):
                errors.append("signing.expectedVerification.requireJarVerified: must be a boolean")
            elif channel == "play" and ev.get("requireJarVerified") is not True:
                errors.append("signing.expectedVerification.requireJarVerified: must be true for JAR-signed AABs")
        roles = ANDROID_IDENTITY_ROLES.get(channel)
        if roles:
            _validate_identity(signing.get("identity"), "signing.identity", roles[0], roles[1], errors)
        related = signing.get("relatedIdentities")
        if not isinstance(related, dict):
            errors.append("signing.relatedIdentities: must be an object")
        elif channel == "play":
            if check_keys(related, "signing.relatedIdentities", {"appSigningKey"}, set(), errors):
                ask = related.get("appSigningKey")
                keys = {"role", "owner", "sha256", "provisioningStatus", "note"}
                if check_keys(ask, "signing.relatedIdentities.appSigningKey", keys, set(), errors):
                    if ask.get("role") != "appSigningKey":
                        errors.append("appSigningKey.role: must be 'appSigningKey'")
                    if not isinstance(ask.get("owner"), str) or "Google Play" not in ask["owner"]:
                        errors.append("appSigningKey.owner: must be Google Play App Signing")
                    _check_sha_or_unprovisioned(ask.get("sha256"), "appSigningKey.sha256", errors)
                    _check_provisioning(ask.get("sha256"), ask.get("provisioningStatus"), "appSigningKey", errors)
                    if not is_nonempty_str(ask.get("note")):
                        errors.append("appSigningKey.note: must explain where to record the app signing fingerprint")
                    upload = signing.get("identity") if isinstance(signing.get("identity"), dict) else {}
                    if ask.get("provisioningStatus") == "provisioned" and upload.get("provisioningStatus") == "provisioned" and ask.get("sha256") == upload.get("sha256"):
                        errors.append("appSigningKey.sha256: must be distinct from the upload key; Play App Signing holds a separate app signing key")
        elif related:
            errors.append("signing.relatedIdentities: only the Play channel records an appSigningKey (must be {})")

    links = data.get("appLinks")
    if check_keys(links, "appLinks", {"configured", "hosts", "assetLinksPath", "trustIdentity", "note"}, set(), errors):
        if not is_bool(links.get("configured")):
            errors.append("appLinks.configured: must be a boolean")
        hosts = links.get("hosts")
        if not isinstance(hosts, list) or not all(isinstance(h, str) and h and "://" not in h for h in hosts):
            errors.append("appLinks.hosts: must be a list of host names (no scheme)")
        elif links.get("configured") is False and hosts:
            errors.append("appLinks.hosts: must be empty while appLinks.configured is false")
        elif links.get("configured") is True and not hosts:
            errors.append("appLinks.hosts: must list every verified host when configured")
        path = links.get("assetLinksPath")
        if not isinstance(path, str) or not path.startswith("/") or not path.endswith("assetlinks.json"):
            errors.append("appLinks.assetLinksPath: must be an absolute path ending in assetlinks.json")
        expected_trust = ANDROID_APP_LINKS_TRUST.get(channel)
        if expected_trust and links.get("trustIdentity") != expected_trust:
            errors.append(f"appLinks.trustIdentity: channel {channel} assetlinks must trust '{expected_trust}'")
        if channel == "internal-test" and links.get("configured") is not False:
            errors.append("appLinks.configured: internal-test builds must never configure App Links")
        if not is_nonempty_str(links.get("note")):
            errors.append("appLinks.note: must explain which certificate assetlinks.json trusts")

    perms = data.get("permissions")
    if check_keys(perms, "permissions", {"expectedDeclared", "permitted", "rationale"}, set(), errors):
        exp = perms.get("expectedDeclared")
        allowed = perms.get("permitted")
        if not isinstance(exp, list) or not exp or not all(isinstance(p, str) and PERMISSION_RE.match(p) for p in exp):
            errors.append("permissions.expectedDeclared: must be a non-empty list of Android permission names")
            exp = []
        if not isinstance(allowed, list) or not allowed or not all(isinstance(p, str) and PERMISSION_RE.match(p) for p in allowed):
            errors.append("permissions.permitted: must be a non-empty list of Android permission names")
            allowed = []
        if len(set(exp)) != len(exp):
            errors.append("permissions.expectedDeclared: duplicate entries")
        if len(set(allowed)) != len(allowed):
            errors.append("permissions.permitted: duplicate entries")
        extra = sorted(set(exp) - set(allowed))
        if extra:
            errors.append(f"permissions: expectedDeclared permissions not in permitted list: {extra}")
        if not is_nonempty_str(perms.get("rationale")):
            errors.append("permissions.rationale: must explain why each permission is needed")

    upgrade = data.get("upgradeContract")
    if check_keys(upgrade, "upgradeContract", {"applicationIdStable", "requiresVersionCodeIncrease", "signingLineage", "testChannel", "previous", "notes"}, set(), errors):
        if upgrade.get("applicationIdStable") is not True:
            errors.append("upgradeContract.applicationIdStable: must be true")
        if not is_bool(upgrade.get("requiresVersionCodeIncrease")):
            errors.append("upgradeContract.requiresVersionCodeIncrease: must be a boolean")
        expected_lineage = ANDROID_SIGNING_LINEAGE.get(channel)
        if expected_lineage and upgrade.get("signingLineage") != expected_lineage:
            errors.append(f"upgradeContract.signingLineage: channel {channel} requires '{expected_lineage}'")
        if not isinstance(upgrade.get("testChannel"), str) or not ID_RE.match(upgrade["testChannel"]):
            errors.append("upgradeContract.testChannel: must be a valid channel id")
        prev = upgrade.get("previous")
        if check_keys(prev, "upgradeContract.previous", {"versionName", "versionCode"}, set(), errors):
            if not isinstance(prev.get("versionName"), str) or not VERSION_NAME_RE.match(prev["versionName"]):
                errors.append("upgradeContract.previous.versionName: invalid")
            if not is_int(prev.get("versionCode")) or prev["versionCode"] < 1:
                errors.append("upgradeContract.previous.versionCode: must be a positive integer")
            elif isinstance(app, dict) and is_int(app.get("versionCode")):
                if upgrade.get("requiresVersionCodeIncrease") and app["versionCode"] <= prev["versionCode"]:
                    errors.append(
                        f"upgradeContract: candidate versionCode {app['versionCode']} must be greater than previous {prev['versionCode']}"
                    )
        if not is_nonempty_str(upgrade.get("notes")):
            errors.append("upgradeContract.notes: must describe the upgrade/test channel lineage")


def validate_ios_entitlements(
    profile_entitlements: dict,
    app_entitlements: dict,
    distribution_method: str,
    expires_on: str,
    *,
    today: Optional[_dt.date] = None,
    bundle_id: Optional[str] = None,
) -> list:
    """Inspect an iOS app's entitlements against its provisioning profile and distribution method."""
    errors: list = []
    if distribution_method != "app-store":
        errors.append("iOS distributionMethod must be 'app-store'")
    if app_entitlements.get("get-task-allow") is not False:
        errors.append("app entitlements: get-task-allow must be false for App Store distribution (true is a development/simulator build)")
    if profile_entitlements.get("get-task-allow") is not False:
        errors.append("profile entitlements: get-task-allow must be false for an App Store profile")
    if app_entitlements.get("beta-reports-active") is not True:
        errors.append("app entitlements: beta-reports-active must be true for App Store distribution")
    if profile_entitlements.get("beta-reports-active") is not True:
        errors.append("profile entitlements: beta-reports-active must be true for an App Store profile")
    if not DATE_RE.match(str(expires_on)):
        errors.append("profile expiresOn must be YYYY-MM-DD")
    else:
        try:
            expiry = _dt.date.fromisoformat(expires_on)
            if expiry < (today or _dt.date.today()):
                errors.append(f"provisioning profile expired on {expires_on}")
        except ValueError:
            errors.append("profile expiresOn is not a valid calendar date")
    for key, value in app_entitlements.items():
        if key not in profile_entitlements:
            errors.append(f"app entitlement '{key}' is not permitted by the provisioning profile")
        elif profile_entitlements[key] != value:
            errors.append(f"app entitlement '{key}' value {value!r} does not match profile value {profile_entitlements[key]!r}")
    if bundle_id and isinstance(app_entitlements.get("application-identifier"), str):
        if not app_entitlements["application-identifier"].endswith("." + bundle_id):
            errors.append("application-identifier must end with the bundle ID")
    return errors


def _validate_ios_contract(data: dict, errors: list) -> None:
    app = data.get("application")
    if check_keys(app, "application", {"bundleId", "versionName", "buildNumber", "minimumOSVersion"}, set(), errors):
        if not isinstance(app.get("bundleId"), str) or not PERMISSION_RE.match(app["bundleId"]):
            errors.append("application.bundleId: must be a valid bundle identifier")
        if not isinstance(app.get("versionName"), str) or not VERSION_NAME_RE.match(app["versionName"]):
            errors.append("application.versionName: invalid")
        if not isinstance(app.get("buildNumber"), str) or not app["buildNumber"].isdigit():
            errors.append("application.buildNumber: must be a non-empty digit string")
        if not isinstance(app.get("minimumOSVersion"), str) or not re.match(r"^\d+\.\d+$", app["minimumOSVersion"]):
            errors.append("application.minimumOSVersion: must look like '15.0'")
    signing = data.get("signing")
    req = {"teamId", "distributionMethod", "signingCertificate", "provisioningProfile", "appEntitlements", "embeddedExtensions"}
    if not check_keys(signing, "signing", req, set(), errors):
        return
    if signing.get("distributionMethod") != "app-store":
        errors.append("signing.distributionMethod: must be 'app-store'")
    active = data.get("status") == "active"
    team = signing.get("teamId")
    if not isinstance(team, str) or (active and not re.match(r"^[A-Z0-9]{10}$", team)):
        errors.append("signing.teamId: active iOS contracts require a 10-character Apple Team ID")
    cert = signing.get("signingCertificate")
    if check_keys(cert, "signing.signingCertificate", {"type", "sha256", "provisioningStatus"}, set(), errors):
        if cert.get("type") != "Apple Distribution":
            errors.append("signingCertificate.type: must be 'Apple Distribution'")
        _check_sha_or_unprovisioned(cert.get("sha256"), "signingCertificate.sha256", errors)
        _check_provisioning(cert.get("sha256"), cert.get("provisioningStatus"), "signingCertificate", errors)
    profile = signing.get("provisioningProfile")
    preq = {"name", "uuid", "sha256", "expiresOn", "provisioningStatus", "expectedEntitlements"}
    if check_keys(profile, "signing.provisioningProfile", preq, set(), errors):
        if not is_nonempty_str(profile.get("name")):
            errors.append("provisioningProfile.name: required")
        if not is_nonempty_str(profile.get("uuid")):
            errors.append("provisioningProfile.uuid: required")
        _check_sha_or_unprovisioned(profile.get("sha256"), "provisioningProfile.sha256", errors)
        _check_provisioning(profile.get("sha256"), profile.get("provisioningStatus"), "provisioningProfile", errors)
        if not isinstance(profile.get("expectedEntitlements"), dict):
            errors.append("provisioningProfile.expectedEntitlements: must be an object")
    app_ent = signing.get("appEntitlements")
    if not isinstance(app_ent, dict):
        errors.append("signing.appEntitlements: must be an object")
    exts = signing.get("embeddedExtensions")
    if not isinstance(exts, list) or not all(isinstance(e, dict) for e in exts):
        errors.append("signing.embeddedExtensions: must be a list of extension objects")
    if active and isinstance(cert, dict) and isinstance(profile, dict) and isinstance(app_ent, dict):
        bundle = app.get("bundleId") if isinstance(app, dict) else None
        if cert.get("provisioningStatus") != "provisioned":
            errors.append("signingCertificate: must be provisioned for an active iOS contract")
        if profile.get("provisioningStatus") != "provisioned":
            errors.append("provisioningProfile: must be provisioned for an active iOS contract")
        if not isinstance(profile.get("uuid"), str) or profile.get("uuid") == UNPROVISIONED:
            errors.append("provisioningProfile.uuid: required for an active iOS contract")
        if not isinstance(profile.get("sha256"), str) or profile.get("sha256") == UNPROVISIONED:
            errors.append("provisioningProfile.sha256: required for an active iOS contract")
        if isinstance(profile.get("expectedEntitlements"), dict):
            if not isinstance(profile.get("expiresOn"), str):
                errors.append("provisioningProfile.expiresOn: required")
            else:
                for msg in validate_ios_entitlements(
                    profile["expectedEntitlements"], app_ent, signing.get("distributionMethod", ""),
                    profile["expiresOn"], bundle_id=bundle,
                ):
                    errors.append(f"iOS entitlements: {msg}")
        expected_app_id = f"{team}.{bundle}" if isinstance(team, str) and bundle else None
        if expected_app_id and app_ent.get("application-identifier") != expected_app_id:
            errors.append(f"signing.appEntitlements.application-identifier: must be '{expected_app_id}'")
    if not active:
        if not is_nonempty_str(data.get("statusReason")):
            errors.append("statusReason: required when status is 'not-configured'")
        if isinstance(app_ent, dict):
            if app_ent.get("get-task-allow") is not False or app_ent.get("beta-reports-active") is not True:
                errors.append("iOS appEntitlements: even a reserved contract must model App Store distribution (get-task-allow false, beta-reports-active true)")
        if any(isinstance(x, dict) and x.get("status") == "provisioned" for x in exts):
            errors.append("embeddedExtensions: not-configured contract cannot have provisioned extensions")


def load_contract(path: Path) -> dict:
    data = K.read_json(path)
    errors = validate_contract_data(data, filename=path.name)
    if errors:
        raise PipelineError(f"Invalid contract {path}:\n  - " + "\n  - ".join(errors))
    return data


def default_contract_paths(root: Path) -> list:
    cdir = root / "release" / "contracts"
    paths = sorted(cdir.glob("*.json"))
    if not paths:
        raise PipelineError(f"No contracts found under {cdir}")
    return paths


# ---------------------------------------------------------------------------
# Repository facts and toolchain pin validation
# ---------------------------------------------------------------------------

def _extract_gradle_block(text: str, name: str) -> str:
    match = re.search(rf"\b{re.escape(name)}\s*\{{", text)
    if not match:
        return ""
    depth = 0
    start = match.end() - 1
    for idx in range(start, len(text)):
        ch = text[idx]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[start + 1:idx]
    return ""


def repo_facts(root: Path) -> dict:
    root = Path(root)
    facts: dict = {}
    problems: list = []
    app_gradle_path = root / "mobile/android/app/build.gradle"
    vars_path = root / "mobile/android/variables.gradle"
    top_gradle_path = root / "mobile/android/build.gradle"
    manifest_path = root / "mobile/android/app/src/main/AndroidManifest.xml"
    cap_path = root / "mobile/capacitor.config.json"
    pkg_path = root / "mobile/package.json"
    lock_path = root / "mobile/package-lock.json"
    for path in (app_gradle_path, vars_path, top_gradle_path, manifest_path, cap_path, pkg_path, lock_path):
        if not path.is_file():
            problems.append(f"missing required source file: {path.relative_to(root)}")
    if problems:
        return {"problems": problems}
    app_gradle = app_gradle_path.read_text(encoding="utf-8")
    variables = vars_path.read_text(encoding="utf-8")
    top_gradle = top_gradle_path.read_text(encoding="utf-8")
    cap = K.read_json(cap_path)
    pkg = K.read_json(pkg_path)

    def grab(pattern: str, text: str, label: str, flags: int = 0):
        m = re.search(pattern, text, flags)
        if not m:
            problems.append(f"could not parse {label}")
            return None
        return m.group(1)

    build = {
        "namespace": grab(r"\bnamespace\s*=\s*[\"']([^\"']+)[\"']", app_gradle, "namespace in app/build.gradle"),
        "applicationId": grab(r"\bapplicationId\s+[\"']([^\"']+)[\"']", app_gradle, "applicationId in app/build.gradle"),
        "versionCode": grab(r"\bversionCode\s+(\d+)\b", app_gradle, "versionCode in app/build.gradle"),
        "versionName": grab(r"\bversionName\s+[\"']([^\"']+)[\"']", app_gradle, "versionName in app/build.gradle"),
        "minSdkVersion": grab(r"\bminSdkVersion\s*=?\s*(\d+)", variables, "minSdkVersion in variables.gradle"),
        "compileSdkVersion": grab(r"\bcompileSdkVersion\s*=?\s*(\d+)", variables, "compileSdkVersion in variables.gradle"),
        "targetSdkVersion": grab(r"\btargetSdkVersion\s*=?\s*(\d+)", variables, "targetSdkVersion in variables.gradle"),
        "buildToolsVersion": grab(r"\bbuildToolsVersion\s*=\s*[\"']([^\"']+)[\"']", variables, "buildToolsVersion in variables.gradle"),
    }
    for key in ("versionCode", "minSdkVersion", "compileSdkVersion", "targetSdkVersion"):
        if build[key] is not None:
            build[key] = int(build[key])
    release_block = _extract_gradle_block(app_gradle, "release")
    build["releaseBlockFound"] = bool(release_block)
    build["releaseHasSigningConfig"] = bool(re.search(r"\bsigningConfig\b", release_block))
    build["releaseMinifyEnabled"] = bool(re.search(r"\bminifyEnabled\s+true\b", release_block))
    build["usesPinnedBuildTools"] = bool(re.search(r"\bbuildToolsVersion\s*=\s*rootProject\.ext\.buildToolsVersion\b", app_gradle))
    agp = grab(r"com\.android\.tools\.build:gradle:([0-9][0-9A-Za-z.+-]*)", top_gradle, "AGP version in android/build.gradle")
    gms = grab(r"com\.google\.gms:google-services:([0-9][0-9A-Za-z.+-]*)", top_gradle, "google-services version")
    if not release_block:
        problems.append("could not find buildTypes.release block in app/build.gradle")

    try:
        manifest_root = ET.parse(manifest_path).getroot()
        android_ns = "{http://schemas.android.com/apk/res/android}"
        manifest_permissions = sorted({
            el.attrib.get(android_ns + "name", "")
            for el in manifest_root.findall("uses-permission")
            if el.attrib.get(android_ns + "name")
        })
        manifest_permissions_sdk = sorted({
            el.attrib.get(android_ns + "name", "")
            for el in manifest_root.findall("uses-permission-sdk-23")
            if el.attrib.get(android_ns + "name")
        })
        auto_verify = False
        for filt in manifest_root.iter("intent-filter"):
            if str(filt.attrib.get(android_ns + "autoVerify", "")).lower() == "true":
                actions = {a.attrib.get(android_ns + "name") for a in filt.findall("action")}
                cats = {c.attrib.get(android_ns + "name") for c in filt.findall("category")}
                if "android.intent.action.VIEW" in actions and "android.intent.category.BROWSABLE" in cats:
                    auto_verify = True
    except ET.ParseError as exc:
        problems.append(f"could not parse AndroidManifest.xml: {exc}")
        manifest_permissions, manifest_permissions_sdk, auto_verify = [], [], False

    remote_slug = None
    if (root / ".git").exists() or (root / ".git").is_file():
        proc = K.run_cmd(["git", "-C", str(root), "remote", "get-url", "origin"], check=False)
        if proc.returncode == 0:
            url = proc.stdout.strip()
            m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", url)
            if m:
                remote_slug = m.group(1)

    facts.update({
        "buildGradle": build,
        "agpVersion": agp,
        "googleServicesPluginVersion": gms,
        "manifestPermissions": manifest_permissions,
        "manifestPermissionsSdk23": manifest_permissions_sdk,
        "manifestAutoVerifyAppLinks": auto_verify,
        "capacitorAppId": cap.get("appId"),
        "packageJsonVersion": pkg.get("version"),
        "packageLockPath": lock_path,
        "iosProjectExists": (root / "mobile/ios").exists(),
        "gitRemoteSlug": remote_slug,
        "problems": problems,
    })
    return facts


def validate_toolchain(root: Path) -> tuple[dict, list]:
    root = Path(root)
    errors: list = []
    lock_path = root / "release/toolchain.lock.json"
    if not lock_path.is_file():
        return {}, ["missing release/toolchain.lock.json"]
    lock = K.read_json(lock_path)
    android = lock.get("android", {})
    gradle = lock.get("gradle", {})
    cap = lock.get("capacitor", {})
    ax = lock.get("androidx", {})
    if lock.get("schemaVersion") != 1:
        errors.append("toolchain.lock.json: schemaVersion must be 1")

    wrapper_dir = root / "mobile/android/gradle/wrapper"
    props = wrapper_dir / "gradle-wrapper.properties"
    jar = wrapper_dir / "gradle-wrapper.jar"
    if not props.is_file() or not jar.is_file():
        errors.append("gradle wrapper files missing under mobile/android/gradle/wrapper")
    else:
        props_text = props.read_text(encoding="utf-8")
        url_match = re.search(r"^distributionUrl=(.+)$", props_text, re.MULTILINE)
        expected_url = str(gradle.get("distributionUrl", "")).replace(":", "\\:")
        actual_url = url_match.group(1).strip() if url_match else ""
        # Properties files escape ':' as '\:'; normalize before comparing.
        if actual_url.replace("\\:", ":") != str(gradle.get("distributionUrl", "")):
            errors.append(f"gradle-wrapper.properties: distributionUrl does not match pinned {gradle.get('distributionUrl')}")
        if f"gradle-{gradle.get('version')}-all.zip" not in expected_url:
            errors.append("toolchain lock gradle.version and distributionUrl disagree")
        jar_sha = K.sha256_file(jar)
        if jar_sha != gradle.get("wrapperJarSha256"):
            errors.append(f"gradle-wrapper.jar sha256 {jar_sha} does not match pinned {gradle.get('wrapperJarSha256')}")

    top_gradle = root / "mobile/android/build.gradle"
    app_gradle = root / "mobile/android/app/build.gradle"
    variables = root / "mobile/android/variables.gradle"
    for path in (top_gradle, app_gradle, variables):
        if not path.is_file():
            errors.append(f"missing {path.relative_to(root)}")
    if top_gradle.is_file():
        text = top_gradle.read_text(encoding="utf-8")
        m = re.search(r"com\.android\.tools\.build:gradle:([0-9][0-9A-Za-z.+-]*)", text)
        if not m or m.group(1) != android.get("agpVersion"):
            errors.append(f"AGP version must be pinned to {android.get('agpVersion')} (found {m.group(1) if m else 'none'})")
        m = re.search(r"com\.google\.gms:google-services:([0-9][0-9A-Za-z.+-]*)", text)
        if not m or m.group(1) != android.get("googleServicesPluginVersion"):
            errors.append(f"google-services version must be pinned to {android.get('googleServicesPluginVersion')}")
    if variables.is_file():
        text = variables.read_text(encoding="utf-8")
        pins = {
            "minSdkVersion": android.get("minSdk"),
            "compileSdkVersion": android.get("compileSdk"),
            "targetSdkVersion": android.get("targetSdk"),
        }
        for name, pinned in pins.items():
            m = re.search(rf"\b{name}\s*=?\s*(\d+)", text)
            if not m or int(m.group(1)) != pinned:
                errors.append(f"variables.gradle {name} must match toolchain lock value {pinned}")
        m = re.search(r"\bbuildToolsVersion\s*=\s*[\"']([^\"']+)[\"']", text)
        if not m or m.group(1) != android.get("buildToolsVersion"):
            errors.append(f"variables.gradle buildToolsVersion must match toolchain lock {android.get('buildToolsVersion')}")
        for key, pinned in ax.items():
            m = re.search(rf"\b{re.escape(key)}\s*=\s*[\"']([^\"']+)[\"']", text)
            if not m or m.group(1) != pinned:
                errors.append(f"variables.gradle {key} must match toolchain lock {pinned}")
    if app_gradle.is_file():
        text = app_gradle.read_text(encoding="utf-8")
        if not re.search(r"\bbuildToolsVersion\s*=\s*rootProject\.ext\.buildToolsVersion\b", text):
            errors.append("app/build.gradle must set buildToolsVersion = rootProject.ext.buildToolsVersion")
        release_block = _extract_gradle_block(text, "release")
        if not release_block:
            errors.append("app/build.gradle release buildType block not found")
        else:
            if re.search(r"\bsigningConfig\b", release_block):
                errors.append("app/build.gradle release buildType must not set signingConfig (release builds are unsigned; signing is a separate job)")
            if not re.search(r"\bminifyEnabled\s+true\b", release_block):
                errors.append("app/build.gradle release buildType must keep minifyEnabled true")

    lock_json = root / "mobile/package-lock.json"
    if not lock_json.is_file():
        errors.append("missing mobile/package-lock.json")
    else:
        actual_lock_sha = K.sha256_file(lock_json)
        if actual_lock_sha != cap.get("lockfileSha256"):
            errors.append("mobile/package-lock.json sha256 does not match toolchain.lock.json capacitor.lockfileSha256")
        plock = K.read_json(lock_json)
        packages = plock.get("packages", {})
        for name, pinned in cap.get("packages", {}).items():
            found = packages.get(f"node_modules/{name}", {}).get("version")
            if found != pinned:
                errors.append(f"package-lock {name} version {found!r} does not match pinned {pinned!r}")
    tracked = K.run_cmd(["git", "-C", str(root), "ls-files"], check=False)
    if tracked.returncode == 0:
        bad = [line for line in tracked.stdout.splitlines() if re.search(r"\.(jks|keystore|p12|pfx|pem|key|mobileprovision|p8)$", line, re.IGNORECASE)]
        if bad:
            errors.append(f"signing/credential files must never be tracked in git: {bad}")
    return lock, errors


def expected_package_version(version_name: str) -> str:
    """package.json carries a 3-part version; legacy 2-part Android names get a trailing .0."""
    text = str(version_name or "")
    return f"{text}.0" if text.count(".") == 1 else text


def validate_contract_against_facts(contract: dict, facts: dict, lock: dict) -> tuple[list, list]:
    errors: list = []
    warnings: list = []
    cid = contract.get("contractId")
    if facts.get("problems"):
        return [f"{p}" for p in facts["problems"]], warnings
    platform = contract["platform"]
    app = contract["application"]
    bg = facts["buildGradle"]
    if platform == "ios":
        if contract["application"]["bundleId"] != facts["capacitorAppId"]:
            errors.append(f"{cid}: bundleId {contract['application']['bundleId']} != capacitor appId {facts['capacitorAppId']}")
        expected = expected_package_version(bg["versionName"])
        if facts["packageJsonVersion"] != expected:
            errors.append(f"{cid}: package.json version {facts['packageJsonVersion']} != {expected}")
        if contract["status"] == "not-configured":
            if facts["iosProjectExists"]:
                errors.append(f"{cid}: mobile/ios now exists; configure the iOS contract instead of leaving it not-configured")
            warnings.append(f"{cid}: not-configured (no iOS project); App Store signing/entitlements are not exercised locally or in the simulator")
        else:
            if not facts["iosProjectExists"]:
                errors.append(f"{cid}: active iOS contract requires a mobile/ios project")
            if (lock.get("ios") or {}).get("xcode") is None:
                errors.append(f"{cid}: active iOS contract requires iOS toolchain pins in release/toolchain.lock.json")
        return errors, warnings

    # Android facts
    if bg["applicationId"] != app["packageId"] or bg["namespace"] != app["packageId"]:
        errors.append(f"{cid}: packageId {app['packageId']} must match applicationId/namespace ({bg['applicationId']}/{bg['namespace']})")
    if facts["capacitorAppId"] != app["packageId"]:
        errors.append(f"{cid}: packageId {app['packageId']} != capacitor appId {facts['capacitorAppId']}")
    if bg["versionName"] != app["versionName"]:
        errors.append(f"{cid}: versionName {app['versionName']} != build.gradle {bg['versionName']}")
    if bg["versionCode"] != app["versionCode"]:
        errors.append(f"{cid}: versionCode {app['versionCode']} != build.gradle {bg['versionCode']}")
    for key in ("minSdkVersion", "targetSdkVersion", "compileSdkVersion"):
        ckey = {"minSdkVersion": "minSdk", "targetSdkVersion": "targetSdk", "compileSdkVersion": "compileSdk"}[key]
        if bg[key] != app[ckey]:
            errors.append(f"{cid}: {ckey} {app[ckey]} != variables.gradle {bg[key]}")
    expected_pkg_version = expected_package_version(app["versionName"])
    if facts["packageJsonVersion"] != expected_pkg_version:
        errors.append(f"{cid}: package.json version {facts['packageJsonVersion']} != {expected_pkg_version}")
    if bg.get("releaseHasSigningConfig"):
        errors.append(f"{cid}: release buildType configures signingConfig; builds must stay unsigned and signing must be a separate job")
    if not bg.get("releaseBlockFound"):
        errors.append(f"{cid}: release buildType block missing")
    android_lock = lock.get("android", {})
    if bg.get("buildToolsVersion") != android_lock.get("buildToolsVersion"):
        errors.append(f"{cid}: variables.gradle buildToolsVersion {bg.get('buildToolsVersion')} != toolchain lock {android_lock.get('buildToolsVersion')}")
    if not bg.get("usesPinnedBuildTools"):
        errors.append(f"{cid}: app/build.gradle must pin buildToolsVersion from variables.gradle")
    for key, lkey in (("compileSdk", "compileSdk"), ("targetSdk", "targetSdk"), ("minSdk", "minSdk")):
        if android_lock.get(lkey) != app[key]:
            errors.append(f"{cid}: {key} {app[key]} != toolchain lock {android_lock.get(lkey)}")
    perms = contract["permissions"]
    source_perms = sorted(facts["manifestPermissions"] + facts["manifestPermissionsSdk23"])
    if sorted(perms["expectedDeclared"]) != source_perms:
        errors.append(
            f"{cid}: permissions.expectedDeclared {sorted(perms['expectedDeclared'])} != source AndroidManifest permissions {source_perms}"
        )
    extra = sorted(set(source_perms) - set(perms["permitted"]))
    if extra:
        errors.append(f"{cid}: source manifest declares permissions not in permitted list: {extra}")
    if contract["appLinks"]["configured"] != facts["manifestAutoVerifyAppLinks"]:
        errors.append(
            f"{cid}: appLinks.configured={contract['appLinks']['configured']} but manifest autoVerify App Links present={facts['manifestAutoVerifyAppLinks']}"
        )
    repo = contract["sourcePolicy"]["repository"]
    if facts.get("gitRemoteSlug") and facts["gitRemoteSlug"] != repo:
        errors.append(f"{cid}: sourcePolicy.repository {repo} != git origin {facts['gitRemoteSlug']}")
    elif not facts.get("gitRemoteSlug"):
        errors.append(f"{cid}: cannot verify sourcePolicy.repository: git origin remote is not configured")
    if contract["upgradeContract"]["testChannel"] != "internal-test":
        warnings.append(f"{cid}: upgrade testChannel is {contract['upgradeContract']['testChannel']!r}; the repository provisions 'internal-test'")
    return errors, warnings


# ---------------------------------------------------------------------------
# Git source/provenance helpers
# ---------------------------------------------------------------------------

def read_source_status(root: Path) -> dict:
    root = Path(root)
    commit = K.run_cmd(["git", "-C", str(root), "rev-parse", "HEAD"]).stdout.strip()
    branch_proc = K.run_cmd(["git", "-C", str(root), "symbolic-ref", "--short", "-q", "HEAD"], check=False)
    branch = branch_proc.stdout.strip() if branch_proc.returncode == 0 else None
    status = K.run_cmd(["git", "-C", str(root), "status", "--porcelain=v1", "--untracked-files=all"]).stdout
    changed = [line for line in status.splitlines() if line.strip()]
    remote_proc = K.run_cmd(["git", "-C", str(root), "remote", "get-url", "origin"], check=False)
    slug = None
    if remote_proc.returncode == 0:
        m = re.search(r"github\.com[:/]([^/]+/[^/]+?)(?:\.git)?$", remote_proc.stdout.strip())
        if m:
            slug = m.group(1)
    return {
        "commit": commit,
        "branch": branch,
        "ref": f"refs/heads/{branch}" if branch else None,
        "clean": not changed,
        "changedFiles": changed[:50],
        "changedCount": len(changed),
        "remoteSlug": slug,
    }


def compute_input_tree_hash(root: Path) -> str:
    """Hash every tracked/untracked-nonignored input file path + content (working tree)."""
    root = Path(root)
    listing = K.run_cmd(
        ["git", "-C", str(root), "ls-files", "-z", "--cached", "--others", "--exclude-standard"]
    ).stdout
    paths = sorted({p for p in listing.split("\0") if p})
    digest = __import__("hashlib").sha256()
    for rel in paths:
        full = root / rel
        digest.update(rel.encode("utf-8", "surrogateescape"))
        digest.update(b"\0")
        if full.is_file():
            digest.update(b"F")
            digest.update(bytes.fromhex(K.sha256_file(full)))
        elif full.is_symlink():
            digest.update(b"L")
            digest.update(os.readlink(full).encode("utf-8", "surrogateescape"))
        else:
            digest.update(b"M")  # missing/deleted tracked file
        digest.update(b"\0")
    return digest.hexdigest()


def _git_commit_exists(root: Path, ref: str) -> bool:
    return K.run_cmd(["git", "-C", str(root), "rev-parse", "--verify", "-q", f"{ref}^{{commit}}"], check=False).returncode == 0


def _is_ancestor(root: Path, commit: str, ref: str) -> bool:
    return K.run_cmd(["git", "-C", str(root), "merge-base", "--is-ancestor", commit, ref], check=False).returncode == 0


def check_source_policy(root: Path, contract: dict, expected_commit: Optional[str] = None) -> dict:
    root = Path(root)
    status = read_source_status(root)
    policy = contract["sourcePolicy"]
    problems: list = []
    if expected_commit and status["commit"] != expected_commit:
        problems.append(f"source commit {status['commit']} does not match expected commit {expected_commit}")
    if policy["requireCleanWorktree"] and not status["clean"]:
        problems.append(f"worktree is not clean ({status['changedCount']} changed paths: {status['changedFiles'][:5]})")
    if status["remoteSlug"] != policy["repository"]:
        problems.append(f"git origin repository {status['remoteSlug']!r} != contract repository {policy['repository']!r}")
    allowed = list(policy["allowedRefs"])
    matched_ref = None
    if status["ref"] is not None:
        # On a named branch, the branch itself must be one of the trusted refs. Never infer trust
        # from ancestry here: a side branch based on main is still an untrusted branch.
        if status["ref"] in allowed:
            matched_ref = status["ref"]
    else:
        # Detached HEAD (CI checkout by commit): trust only an explicit matching GITHUB_REF/GITHUB_SHA
        # or a commit that is an ancestor of the fetched origin/<branch> of an allowed ref.
        gh_ref = os.environ.get("GITHUB_REF")
        gh_sha = os.environ.get("GITHUB_SHA")
        if gh_ref in allowed and (not gh_sha or gh_sha == status["commit"]):
            matched_ref = gh_ref
        else:
            for ref in allowed:
                branch = ref[len("refs/heads/"):]
                candidate = f"refs/remotes/origin/{branch}"
                if _git_commit_exists(root, candidate) and _is_ancestor(root, status["commit"], candidate):
                    matched_ref = ref
                    break
    if not matched_ref:
        problems.append(
            f"commit {status['commit'][:12]} (branch {status['branch']!r}) is not on an allowed trusted ref {allowed}"
        )
    return {
        "ok": not problems,
        "commit": status["commit"],
        "branch": status["branch"],
        "matchedRef": matched_ref,
        "clean": status["clean"],
        "changedCount": status["changedCount"],
        "changedFiles": status["changedFiles"],
        "repository": status["remoteSlug"],
        "allowedRefs": allowed,
        "problems": problems,
    }


# ---------------------------------------------------------------------------
# Artifact metadata readers
# ---------------------------------------------------------------------------

def _read_varint(buf: bytes, idx: int) -> tuple[int, int]:
    result = 0
    shift = 0
    while True:
        byte = buf[idx]
        idx += 1
        result |= (byte & 0x7F) << shift
        if not (byte & 0x80):
            return result, idx
        shift += 7
        if shift > 70:
            raise PipelineError("corrupt protobuf varint in AAB manifest")


def _proto_fields(buf: bytes) -> list:
    idx = 0
    out = []
    while idx < len(buf):
        key, idx = _read_varint(buf, idx)
        field, wire = key >> 3, key & 7
        if wire == 0:
            value, idx = _read_varint(buf, idx)
        elif wire == 2:
            length, idx = _read_varint(buf, idx)
            value = buf[idx:idx + length]
            idx += length
        elif wire == 1:
            value = buf[idx:idx + 8]
            idx += 8
        elif wire == 5:
            value = buf[idx:idx + 4]
            idx += 4
        else:
            raise PipelineError(f"unsupported protobuf wire type {wire} in AAB manifest")
        out.append((field, wire, value))
    return out


def _parse_xml_node(buf: bytes) -> Optional[dict]:
    for field, wire, value in _proto_fields(buf):
        if field == 1 and wire == 2:
            return _parse_xml_element(value)
    return None


def _parse_xml_element(buf: bytes) -> dict:
    name = ""
    attrs: dict = {}
    children: list = []
    for field, wire, value in _proto_fields(buf):
        if field == 3 and wire == 2:
            name = value.decode("utf-8", "replace")
        elif field == 4 and wire == 2:
            aname = None
            aval = None
            for af, aw, av in _proto_fields(value):
                if af == 2 and aw == 2:
                    aname = av.decode("utf-8", "replace")
                elif af == 3 and aw == 2:
                    aval = av.decode("utf-8", "replace")
            if aname is not None:
                attrs[aname] = aval
        elif field == 5 and wire == 2:
            child = _parse_xml_node(value)
            if child:
                children.append(child)
    return {"name": name, "attrs": attrs, "children": children}


def manifest_metadata_from_aab(path: Path) -> dict:
    try:
        with zipfile.ZipFile(path) as zf:
            raw = zf.read("base/manifest/AndroidManifest.xml")
    except (zipfile.BadZipFile, KeyError) as exc:
        raise PipelineError(f"AAB manifest unreadable in {path}: {exc}") from exc
    root = _parse_xml_node(raw)
    if not root or root["name"] != "manifest":
        raise PipelineError(f"AAB manifest root element missing in {path}")
    attrs = root["attrs"]
    uses_sdk = next((c for c in root["children"] if c["name"] == "uses-sdk"), {"attrs": {}})
    perms = sorted({
        c["attrs"].get("name", "") for c in root["children"]
        if c["name"] in ("uses-permission", "uses-permission-sdk-23") and c["attrs"].get("name")
    })

    def as_int(value):
        try:
            return int(value) if value is not None else None
        except (TypeError, ValueError):
            return None

    return {
        "packageId": attrs.get("package"),
        "versionCode": as_int(attrs.get("versionCode")),
        "versionName": attrs.get("versionName"),
        "compileSdk": as_int(attrs.get("compileSdkVersion")),
        "minSdk": as_int(uses_sdk["attrs"].get("minSdkVersion")),
        "targetSdk": as_int(uses_sdk["attrs"].get("targetSdkVersion")),
        "permissions": perms,
        "source": "aab-manifest",
    }


def apk_metadata_from_aapt2(path: Path, aapt2: Path) -> dict:
    proc = K.run_cmd([str(aapt2), "dump", "badging", str(path)])
    text = proc.stdout + "\n" + proc.stderr
    pkg_line = next((line for line in text.splitlines() if line.startswith("package:")), "")
    if not pkg_line:
        raise PipelineError(f"aapt2 could not read package metadata from {path}")

    def find(pattern: str, source: str, label: str):
        m = re.search(pattern, source)
        if not m:
            raise PipelineError(f"aapt2 output missing {label} for {path}")
        return m.group(1)

    meta = {
        "packageId": find(r"name='([^']+)'", pkg_line, "package name"),
        "versionCode": int(find(r"versionCode='(\d+)'", pkg_line, "versionCode")),
        "versionName": find(r"versionName='([^']*)'", pkg_line, "versionName"),
        "compileSdk": int(find(r"compileSdkVersion='(\d+)'", pkg_line, "compileSdkVersion")),
        "minSdk": int(find(r"(?:minSdkVersion|sdkVersion):'(\d+)'", text, "minSdkVersion")),
        "targetSdk": int(find(r"targetSdkVersion:'(\d+)'", text, "targetSdkVersion")),
        "permissions": sorted(set(re.findall(r"uses-permission(?:-sdk-\d+)?: name='([^']+)'", text))),
        "source": "aapt2-badging",
    }
    return meta


def evaluate_metadata(metadata: dict, contract: dict) -> list:
    errors: list = []
    app = contract["application"]
    if metadata.get("packageId") != app.get("packageId"):
        errors.append(f"artifact packageId {metadata.get('packageId')!r} != contract {app.get('packageId')!r}")
    if metadata.get("versionName") != app.get("versionName"):
        errors.append(f"artifact versionName {metadata.get('versionName')!r} != contract {app.get('versionName')!r}")
    if metadata.get("versionCode") != app.get("versionCode"):
        errors.append(f"artifact versionCode {metadata.get('versionCode')!r} != contract {app.get('versionCode')!r}")
    for key in ("minSdk", "targetSdk", "compileSdk"):
        if metadata.get(key) != app.get(key):
            errors.append(f"artifact {key} {metadata.get(key)!r} != contract {app.get(key)!r}")
    actual = set(metadata.get("permissions") or [])
    permitted = set(contract["permissions"]["permitted"])
    expected = set(contract["permissions"]["expectedDeclared"])
    extra = sorted(actual - permitted)
    missing = sorted(expected - actual)
    if extra:
        errors.append(f"artifact declares permissions outside the contract permitted list: {extra}")
    if missing:
        errors.append(f"artifact is missing expected declared permissions: {missing}")
    return errors


def evaluate_upgrade(previous_receipt: dict, candidate_receipt: dict, previous_contract: dict, candidate_contract: dict) -> dict:
    """Check whether candidate can upgrade an install of previous without data loss."""
    errors: list = []
    warnings: list = []
    for label, receipt, contract in (("previous", previous_receipt, previous_contract), ("candidate", candidate_receipt, candidate_contract)):
        if receipt.get("platform") != "android" or contract.get("platform") != "android":
            errors.append(f"{label}: upgrade checks apply to Android receipts/contracts")
        if receipt.get("contractId") != contract.get("contractId"):
            errors.append(f"{label}: receipt contractId {receipt.get('contractId')!r} != contract {contract.get('contractId')!r}")
        if not isinstance(receipt.get("signing"), dict) or receipt["signing"].get("certificateSha256") is None:
            errors.append(f"{label}: receipt has no signing certificate record")
        metadata = receipt.get("metadata", {})
        if metadata.get("packageId") != contract.get("application", {}).get("packageId"):
            errors.append(f"{label}: receipt artifact packageId does not match its contract")
        if metadata.get("versionCode") != contract.get("application", {}).get("versionCode"):
            errors.append(f"{label}: receipt artifact versionCode does not match its contract")
        if receipt.get("signing", {}).get("debugCertificate") is not False:
            errors.append(f"{label}: receipt is not explicitly non-debug")
    prev_meta = previous_receipt.get("metadata", {})
    cand_meta = candidate_receipt.get("metadata", {})
    if prev_meta.get("packageId") != cand_meta.get("packageId"):
        errors.append(f"applicationId changed: {prev_meta.get('packageId')!r} -> {cand_meta.get('packageId')!r}; installed data would not be upgraded")
    if not (isinstance(prev_meta.get("versionCode"), int) and isinstance(cand_meta.get("versionCode"), int) and cand_meta["versionCode"] > prev_meta["versionCode"]):
        errors.append(f"candidate versionCode {cand_meta.get('versionCode')!r} must be greater than previous {prev_meta.get('versionCode')!r}")
    prev_up = previous_contract.get("upgradeContract", {})
    cand_up = candidate_contract.get("upgradeContract", {})
    lineage = cand_up.get("signingLineage")
    if prev_up.get("signingLineage") != lineage:
        errors.append(f"signing lineage changed: {prev_up.get('signingLineage')!r} -> {lineage!r}")
    if cand_up.get("testChannel") != prev_up.get("testChannel"):
        errors.append(f"test channel changed: {prev_up.get('testChannel')!r} -> {cand_up.get('testChannel')!r}")
    if lineage == "appSigningKey":
        prev_ask = (previous_contract.get("signing", {}).get("relatedIdentities", {}) or {}).get("appSigningKey", {})
        cand_ask = (candidate_contract.get("signing", {}).get("relatedIdentities", {}) or {}).get("appSigningKey", {})
        if prev_ask.get("provisioningStatus") != "provisioned" or cand_ask.get("provisioningStatus") != "provisioned":
            errors.append("Play upgrade lineage cannot be verified until the Google Play app signing key SHA-256 is recorded (provisioned) in both contracts")
        elif prev_ask.get("sha256") != cand_ask.get("sha256"):
            errors.append(f"Play app signing key changed: {prev_ask.get('sha256')!r} -> {cand_ask.get('sha256')!r}; installed upgrades would fail")
        if previous_receipt.get("signing", {}).get("certificateSha256") == candidate_receipt.get("signing", {}).get("certificateSha256"):
            warnings.append("upload-key signatures match; installed Play upgrades still depend on the Google-held app signing key")
        else:
            warnings.append("upload-key signatures differ; allowed only if Play Console upload key was reset, installed upgrades depend on the unchanged app signing key")
    elif lineage in ("releaseKey", "testKey"):
        prev_cert = previous_receipt.get("signing", {}).get("certificateSha256")
        cand_cert = candidate_receipt.get("signing", {}).get("certificateSha256")
        if not prev_cert or prev_cert != cand_cert:
            errors.append(f"signing certificate changed within lineage {lineage}: {prev_cert!r} -> {cand_cert!r}; Android blocks in-place upgrade (INSTALL_FAILED_UPDATE_INCOMPATIBLE)")
        expected_prev = previous_contract.get("signing", {}).get("identity", {}).get("sha256")
        expected_cand = candidate_contract.get("signing", {}).get("identity", {}).get("sha256")
        if prev_cert != expected_prev or cand_cert != expected_cand:
            errors.append("receipt certificate does not match the contract's expected signature identity")
        if previous_contract.get("channel") != candidate_contract.get("channel"):
            errors.append(f"upgrade test must stay within one channel/lineage: {previous_contract.get('channel')!r} -> {candidate_contract.get('channel')!r}")
    else:
        errors.append(f"unknown upgrade signingLineage: {lineage!r}")
    return {"compatible": not errors, "lineage": lineage, "previousVersionCode": prev_meta.get("versionCode"), "candidateVersionCode": cand_meta.get("versionCode"), "errors": errors, "warnings": warnings}
