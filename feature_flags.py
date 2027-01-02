"""Startup feature flags for optional SongBuddy capabilities.

Each flag is read once at import time. Truthy values are 1, true, yes, or on
(case-insensitive); everything else, including unset, is off.
"""

import os


_TRUTHY_VALUES = {"1", "true", "yes", "on"}


def _read_flag(name: str) -> bool:
    return os.getenv(name, "").strip().lower() in _TRUTHY_VALUES


ENABLE_OPENSUBSONIC = _read_flag("ENABLE_OPENSUBSONIC")
ENABLE_BUDDY_FEED = _read_flag("ENABLE_BUDDY_FEED")
ENABLE_PARTY_JUKEBOX = _read_flag("ENABLE_PARTY_JUKEBOX")
ENABLE_SHARE_LINKS = _read_flag("ENABLE_SHARE_LINKS")
ENABLE_SECONDARY_PLAYBACK = _read_flag("ENABLE_SECONDARY_PLAYBACK")
