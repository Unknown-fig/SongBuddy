"""Small Vercel KV / Upstash Redis REST helper for JSON values.

Environment is read on every call so tests and serverless cold starts pick up
configuration dynamically. Missing configuration turns both helpers into
silent no-ops and every transport/parse error degrades to a cache miss.
"""

import json
import logging
import os
import urllib.parse
from typing import Any, Optional, Tuple

import requests

logger = logging.getLogger("songbuddy.kv_cache")

KV_TIMEOUT = (1.0, 1.5)


def _get_kv_config() -> Tuple[Optional[str], Optional[str]]:
    url = (
        os.getenv("KV_REST_API_URL")
        or os.getenv("UPSTASH_REDIS_REST_URL")
    )
    token = (
        os.getenv("KV_REST_API_TOKEN")
        or os.getenv("UPSTASH_REDIS_REST_TOKEN")
    )
    if not url or not token:
        return None, None
    return url.rstrip("/"), token


def kv_get_json(key: str) -> Any:
    """Return the JSON value stored at ``key``, or None on miss/error/unconfigured."""
    base_url, token = _get_kv_config()
    if not base_url or not token:
        return None

    encoded_key = urllib.parse.quote(key, safe="")
    url = f"{base_url}/get/{encoded_key}"
    try:
        response = requests.get(
            url,
            headers={"Authorization": f"Bearer {token}"},
            timeout=KV_TIMEOUT,
        )
        if response.status_code != 200:
            logger.debug(f"KV GET {key} returned HTTP {response.status_code}")
            return None
        payload = response.json()
        if not isinstance(payload, dict):
            return None
        result = payload.get("result")
        if result is None:
            return None
        if isinstance(result, str):
            try:
                return json.loads(result)
            except (TypeError, ValueError):
                return None
        if isinstance(result, (dict, list)):
            return result
        return None
    except Exception as e:
        logger.debug(f"KV GET {key} failed: {e}")
        return None


def kv_set_json(key: str, value: Any, ttl: int) -> bool:
    """Store ``value`` as JSON at ``key`` with a TTL in seconds. Returns success."""
    base_url, token = _get_kv_config()
    if not base_url or not token:
        return False

    encoded_key = urllib.parse.quote(key, safe="")
    url = f"{base_url}/set/{encoded_key}?EX={int(ttl)}"
    try:
        response = requests.post(
            url,
            headers={
                "Authorization": f"Bearer {token}",
                "Content-Type": "application/json",
            },
            data=json.dumps(value, separators=(",", ":")),
            timeout=KV_TIMEOUT,
        )
        return response.status_code == 200
    except Exception as e:
        logger.debug(f"KV SET {key} failed: {e}")
        return False
