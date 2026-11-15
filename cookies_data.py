"""
Embedded fallback cookies placeholder for deployment environments where filesystem cookies are excluded by gitignore.
Real cookies should NEVER be committed to version control. Set the YOUTUBE_COOKIES_B64 environment variable instead.
"""
import os
import base64
import binascii
import logging

def _load_embedded_cookies() -> str:
    """Safely extracts cookies from environment variable YOUTUBE_COOKIES_B64 if set."""
    env_b64 = os.getenv("YOUTUBE_COOKIES_B64", "")
    if env_b64:
        try:
            return base64.b64decode(env_b64.strip()).decode("utf-8", errors="ignore")
        except (ValueError, binascii.Error) as err:
            logging.debug("Could not decode base64 cookies from environment: %s", err)
    return ""

EMBEDDED_COOKIES = _load_embedded_cookies()
