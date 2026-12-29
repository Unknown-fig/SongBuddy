"""
Social Listening & Access Control compatibility shim for the spot_extractor package.
All implementation and feature gating live in the root social_jukebox module.
"""
import sys
from pathlib import Path

ROOT = Path(__file__).parent.parent.resolve()
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from social_jukebox import (
    JukeboxQueueItem,
    JukeboxRoom,
    JukeboxManager,
    ShareLinkManager,
    generate_qr_svg,
    jukebox_manager,
    share_link_manager,
)

__all__ = [
    "JukeboxQueueItem",
    "JukeboxRoom",
    "JukeboxManager",
    "ShareLinkManager",
    "generate_qr_svg",
    "jukebox_manager",
    "share_link_manager",
]
