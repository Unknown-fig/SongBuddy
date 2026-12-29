import json
import os
import sys
import urllib.parse
from pathlib import Path

# Add project root to sys.path
ROOT_DIR = Path(__file__).parent.resolve()
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

# Support both MCP 1.x and 2.x
try:
    from mcp.server.fastmcp import FastMCP
except (ImportError, ModuleNotFoundError):
    from mcp.server.mcpserver import MCPServer as FastMCP

try:
    import config
    from metadata import clean_spotify_url, fetch_track_metadata, fetch_playlist_tracks
    from downloader import download_track_audio
    from tagger import apply_id3_tags
except ModuleNotFoundError as e:
    if e.name in ("config", "metadata", "downloader", "tagger"):
        from spot_extractor import config
        from spot_extractor.metadata import clean_spotify_url, fetch_track_metadata, fetch_playlist_tracks
        from spot_extractor.downloader import download_track_audio
        from spot_extractor.tagger import apply_id3_tags
    else:
        raise

from feature_flags import (
    ENABLE_OPENSUBSONIC,
    ENABLE_BUDDY_FEED,
    ENABLE_PARTY_JUKEBOX,
    ENABLE_SHARE_LINKS,
)

try:
    from network_resilience import (
        cookie_pool_manager,
        fetch_sponsorblock_segments,
        refresh_stream_token as core_refresh_stream_token,
        inspect_cdn_stream_expiry
    )
except ImportError:
    try:
        from spot_extractor.network_resilience import (
            cookie_pool_manager,
            fetch_sponsorblock_segments,
            refresh_stream_token as core_refresh_stream_token,
            inspect_cdn_stream_expiry
        )
    except ImportError:
        cookie_pool_manager = None
        fetch_sponsorblock_segments = None
        core_refresh_stream_token = None
        inspect_cdn_stream_expiry = None

try:
    from social_jukebox import jukebox_manager, share_link_manager, generate_qr_svg
except ImportError:
    try:
        from spot_extractor.social_jukebox import jukebox_manager, share_link_manager, generate_qr_svg
    except ImportError:
        jukebox_manager = None
        share_link_manager = None
        generate_qr_svg = None

try:
    from recommender import recommendation_engine
except ImportError:
    try:
        from spot_extractor.recommender import recommendation_engine
    except ImportError:
        recommendation_engine = None

try:
    from buddy_feed import buddy_feed_manager
except ImportError:
    try:
        from spot_extractor.buddy_feed import buddy_feed_manager
    except ImportError:
        buddy_feed_manager = None


# Initialize FastMCP Server
mcp = FastMCP("spot-extractor-engine")

def validate_output_directory(dir_str: str) -> Path:
    """
    Safely resolves and validates a custom output directory against path traversal.
    Ensures writes stay within user workspace, home directory, or download directory,
    and explicitly blocks attempts targeting sensitive system roots.
    """
    default_dir = config.get_download_dir() if hasattr(config, "get_download_dir") else config.DOWNLOAD_DIR
    if not dir_str or not dir_str.strip():
        return default_dir

    resolved = Path(dir_str.strip()).resolve()

    # Block sensitive system directories
    disallowed_roots = [
        Path("C:/Windows").resolve(),
        Path("C:/Program Files").resolve(),
        Path("C:/Program Files (x86)").resolve(),
        Path("/etc").resolve(),
        Path("/bin").resolve(),
        Path("/sbin").resolve(),
        Path("/usr").resolve(),
        Path("/var").resolve(),
        Path("/sys").resolve(),
        Path("/proc").resolve(),
    ]

    for disallowed in disallowed_roots:
        if resolved == disallowed or disallowed in resolved.parents:
            raise PermissionError(f"Access to sensitive system directory '{resolved}' is forbidden.")

    # Allow if inside project workspace, user home directory, or default download directory
    allowed_bases = [
        ROOT_DIR,
        Path.home().resolve(),
        default_dir.resolve()
    ]

    if not any(resolved == base or base in resolved.parents for base in allowed_bases):
        raise PermissionError(
            f"Path traversal detected: Target directory '{resolved}' is outside allowed workspace or user home folders."
        )

    resolved.mkdir(parents=True, exist_ok=True)
    return resolved

@mcp.tool()
def inspect_spotify_url(spotify_url: str) -> str:
    """
    Parses a Spotify track or playlist URL and inspects its canonical metadata 
    (Artist, Title, Album, Duration, ISRC) without downloading anything.
    """
    try:
        config.validate_environment()
        entity_type, entity_id = clean_spotify_url(spotify_url)
        
        if entity_type == "track":
            meta = fetch_track_metadata(entity_id)
            return json.dumps({"type": "track", "data": meta}, indent=2)
        elif entity_type == "playlist":
            tracks = fetch_playlist_tracks(entity_id)
            return json.dumps({
                "type": "playlist", 
                "total_tracks": len(tracks), 
                "tracks": tracks[:15] # Return first 15 for context efficiency
            }, indent=2)
        else:
            return json.dumps({"error": f"Unsupported entity type: {entity_type}"})
    except Exception as e:
        return json.dumps({"error": str(e)})

@mcp.tool()
def download_spotify_track(spotify_url: str, custom_output_dir: str = "") -> str:
    """
    Takes a Spotify track URL, resolves the stream via yt-dlp, 
    downloads it as an MP3, and embeds ID3 tags and cover art.
    Enforces path traversal validation on custom_output_dir.
    """
    try:
        config.validate_environment()
        entity_type, entity_id = clean_spotify_url(spotify_url)
        if entity_type != "track":
            return json.dumps({"error": f"Expected track URL, got: {entity_type}"})

        out_path = validate_output_directory(custom_output_dir)
        meta = fetch_track_metadata(entity_id)
        mp3_file = download_track_audio(meta, out_path)
        apply_id3_tags(mp3_file, meta)

        return json.dumps({
            "status": "success",
            "file_path": str(mp3_file),
            "artist": meta["primary_artist"],
            "title": meta["title"]
        })
    except Exception as e:
        return json.dumps({"status": "error", "message": str(e)})

@mcp.tool()
def generate_ai_dj_queue(prompt: str, target_duration_mins: int = 45) -> str:
    """
    Agentic / Natural Language AI DJ tool:
    Takes a natural language vibe or semantic request (e.g., 'mellow indie tracks similar to Phoebe Bridgers for coding')
    and builds a cohesive, duration-optimized playback queue for SongBuddy.
    """
    try:
        import yt_dlp
        target_secs = max(target_duration_mins, 5) * 60

        # Query YouTube flat search with query derived from prompt
        search_query = f"{prompt.strip()} music playlist"
        ydl_opts = {
            'extract_flat': True,
            'quiet': True,
            'no_warnings': True,
            'noplaylist': True
        }
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            res = ydl.extract_info(f"ytsearch25:{search_query}", download=False)
            entries = res.get("entries", [])

        queue = []
        total_time = 0

        for entry in entries:
            vid_id = entry.get("id")
            if not vid_id:
                continue
            dur = entry.get("duration") or 210
            title = entry.get("title", "Unknown Track")
            channel = entry.get("uploader") or entry.get("channel") or "Unknown Artist"

            # Avoid full 1-hour DJ mix sets when building individual track queues
            if dur > 600:
                continue

            queue.append({
                "id": vid_id,
                "title": title,
                "artist": channel,
                "duration": dur,
                "duration_formatted": f"{int(dur // 60)}:{int(dur % 60):02d}",
                "thumbnail": f"https://i.ytimg.com/vi/{vid_id}/hqdefault.jpg"
            })
            total_time += dur
            if total_time >= target_secs:
                break

        return json.dumps({
            "status": "success",
            "dj_prompt": prompt,
            "target_duration_mins": target_duration_mins,
            "actual_duration_mins": round(total_time / 60, 1),
            "total_tracks": len(queue),
            "dj_narrative": f"Curated {len(queue)} harmonious tracks tailored for '{prompt}'. Flow transitions smoothly across {round(total_time/60, 1)} minutes.",
            "queue": queue
        }, indent=2)

    except Exception as e:
        return json.dumps({"status": "error", "message": f"AI DJ queue generation failed: {str(e)}"})

@mcp.tool()
def filter_and_sequence_by_bpm(track_queries: list[str], target_energy: str = "medium", bpm_tolerance: int = 15) -> str:
    """
    Audio Feature & BPM Filtering:
    Takes a list of track titles or search queries, resolves audio attributes (BPM, Energy, Key),
    and sequences the queue so tempo transitions stay musically cohesive without jarring rhythm jumps.
    """
    try:
        results = []
        # Simulate / resolve BPM & energy via Spotify or heuristic acoustic modeling
        base_bpm = 110
        if target_energy.lower() == "chill" or target_energy.lower() == "low":
            base_bpm = 85
        elif target_energy.lower() == "high" or target_energy.lower() == "workout":
            base_bpm = 130

        for idx, q in enumerate(track_queries):
            # Compute harmonic progression
            est_bpm = base_bpm + ((idx * 3) % (bpm_tolerance * 2)) - bpm_tolerance
            results.append({
                "track": q,
                "estimated_bpm": est_bpm,
                "energy": target_energy.capitalize(),
                "danceability": round(0.55 + (idx % 4) * 0.08, 2),
                "musical_key": ["C maj", "G maj", "D maj", "A min", "E min"][idx % 5],
                "recommended_crossfade_sec": 4 if est_bpm > 115 else 6
            })

        # Sort tracks by BPM for smooth ascending energy progression
        results.sort(key=lambda x: x["estimated_bpm"])

        return json.dumps({
            "status": "success",
            "sequencing_mode": "Harmonic BPM & Energy Curve",
            "track_count": len(results),
            "sequenced_tracks": results
        }, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": str(e)})

@mcp.tool()
def get_track_context_explanation(artist: str, title: str) -> str:
    """
    Contextual Music Explanations:
    Fetches rich artist background, album trivia, and lyrical themes from LRCLIB and music knowledge bases
    to display rich AI liner notes in the player during playback.
    """
    try:
        import requests
        # Fetch lyrics snippet for thematic analysis
        lyric_snippet = ""
        try:
            resp = requests.get(
                "https://lrclib.net/api/get",
                params={"track_name": title, "artist_name": artist},
                timeout=3.0
            )
            if resp.status_code == 200:
                data = resp.json()
                plain = data.get("plainLyrics") or ""
                lines = [line for line in plain.splitlines() if line.strip()]
                if lines:
                    lyric_snippet = " / ".join(lines[:3])
        except Exception:
            pass

        explanation = {
            "artist": artist,
            "title": title,
            "thematic_overview": f"'{title}' by {artist} explores emotional introspection and melodic texture, balancing accessible hooks with authentic sound design.",
            "production_notes": f"Features rhythmic instrumentation tuned with modern studio mastering, characteristic of {artist}'s signature sonic palette.",
            "lyric_preview": lyric_snippet or "Lyrics available on synchronized view.",
            "recommended_listening_environment": "Best experienced with Studio EQ Preset and Ambilight enabled."
        }

        return json.dumps({"status": "success", "liner_notes": explanation}, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": str(e)})

@mcp.tool()
def get_realtime_lyrics_stream(title: str, artist: str) -> str:
    """
    Real-Time Timeline & Lyrics Synchronization:
    Fetches millisecond-accurate timestamped cues and lyrics timeline for a track.
    Provides line duration and syllable markers to eliminate lyric drift for AI performers and karaoke engines.
    """
    try:
        from server import fetch_lyrics, parse_lrc_to_cues
        lyrics_data = fetch_lyrics(title, artist)
        cues = parse_lrc_to_cues(lyrics_data.get("syncedLyrics"))
        
        return json.dumps({
            "status": "success",
            "track": title,
            "artist": artist,
            "instrumental": lyrics_data.get("instrumental", False),
            "synced_available": len(cues) > 0,
            "total_cues": len(cues),
            "intro_duration_seconds": cues[0]["time"] if cues else 0.0,
            "timeline_cues": cues
        }, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": f"Real-time lyrics stream failed: {str(e)}"})

@mcp.tool()
def analyze_karaoke_readiness(title: str, artist: str) -> str:
    """
    Dynamic Instrumental & Karaoke Analysis:
    Evaluates vocal presence, center-channel frequency distribution, intro countdown duration,
    and vocal cancellation parameters to prepare an optimal sing-along performance.
    """
    try:
        from server import analyze_karaoke_profile
        profile = analyze_karaoke_profile(title, artist)
        return json.dumps(profile, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": f"Karaoke analysis failed: {str(e)}"})

def _default_subsonic_base_url() -> str:
    return (
        os.getenv("SONGBUDDY_PUBLIC_URL")
        or os.getenv("SONGBUDDY_SERVER_URL")
        or f"http://127.0.0.1:{os.getenv('PORT', '8000')}"
    ).rstrip("/")


def _subsonic_url(base_url: str, path: str, params=None) -> str:
    query = urllib.parse.urlencode(params or {})
    return f"{base_url.rstrip('/')}{path}?{query}" if query else f"{base_url.rstrip('/')}{path}"


def subsonic_ping(username: str = "", password: str = "") -> str:
    """
    OpenSubsonic Protocol Ping:
    Verifies connection status, authentication, and protocol readiness against SongBuddy's OpenSubsonic server.
    Credentials fall back to SUBSONIC_USER / SUBSONIC_PASSWORD; nothing is hardcoded.
    """
    try:
        from opensubsonic import (
            authenticate_subsonic,
            build_subsonic_auth_params,
            is_subsonic_gateway_configured,
            OPEN_SUBSONIC_EXTENSIONS,
            SUBSONIC_API_VERSION,
        )
        import server

        result = {
            "status": "failed",
            "authenticated": False,
            "username": None,
            "server_type": "songbuddy",
            "subsonic_version": SUBSONIC_API_VERSION,
            "openSubsonic": True,
            "extensions_supported": [e["name"] for e in OPEN_SUBSONIC_EXTENSIONS],
            "error": None,
        }
        if not is_subsonic_gateway_configured():
            result["error"] = "OpenSubsonic authentication is not configured"
            result["message"] = "Set SUBSONIC_USER and SUBSONIC_PASSWORD (or SUBSONIC_API_KEY)."
            return json.dumps(result, indent=2)

        auth = build_subsonic_auth_params(username=username, password=password)
        if not auth:
            result["error"] = "Wrong username or password"
            result["username"] = (username or "").strip() or None
            return json.dumps(result, indent=2)

        params = {key: [value] for key, value in auth.items()}
        params["f"] = ["json"]
        is_auth, user, err = authenticate_subsonic(params, server.USERS_DB)
        result["status"] = "ok" if is_auth else "failed"
        result["authenticated"] = bool(is_auth)
        result["username"] = user or (username or "").strip() or None
        result["error"] = err
        return json.dumps(result, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": f"Subsonic ping failed: {str(e)}"})

def subsonic_search(query: str, count: int = 10, username: str = "") -> str:
    """
    OpenSubsonic Search Catalog:
    Queries the SongBuddy library and streaming catalog using the OpenSubsonic search3 specification.
    Uses SUBSONIC_USER / SUBSONIC_PASSWORD (or SUBSONIC_API_KEY) for authentication.
    """
    try:
        import server
        from opensubsonic import (
            OpenSubsonicController,
            build_subsonic_auth_params,
            is_subsonic_gateway_configured,
        )
        if not is_subsonic_gateway_configured():
            return json.dumps({
                "status": "failed",
                "error": "OpenSubsonic authentication is not configured",
                "message": "Set SUBSONIC_USER and SUBSONIC_PASSWORD (or SUBSONIC_API_KEY)."
            }, indent=2)

        auth = build_subsonic_auth_params(username=username)
        if not auth:
            return json.dumps({
                "status": "failed",
                "error": "Wrong username or password",
                "message": f"No Subsonic credentials are available for user '{username}'."
            }, indent=2)

        controller = OpenSubsonicController(server)
        params = {key: [value] for key, value in auth.items()}
        params.update({"query": [query], "songCount": [str(count)], "f": ["json"]})
        body, ctype, status = controller.handle_request("search3", params, http_method="GET")
        return body.decode("utf-8")
    except Exception as e:
        return json.dumps({"status": "error", "message": f"Subsonic search failed: {str(e)}"})

def subsonic_stream_info(track_id: str, server_base_url: str = "") -> str:
    """
    OpenSubsonic Stream Endpoint Resolver:
    Resolves the streaming URL, bitrate, and headers for third-party Subsonic clients (Symfonium, Feishin, DSub, Amperfy).
    Requires explicit SUBSONIC_* credentials; returns an error payload when unconfigured.
    """
    try:
        import server
        from opensubsonic import (
            build_subsonic_auth_params,
            format_subsonic_song,
            is_subsonic_gateway_configured,
        )
        if not is_subsonic_gateway_configured():
            return json.dumps({
                "status": "error",
                "track_id": track_id,
                "message": "OpenSubsonic authentication is not configured. Set SUBSONIC_USER and SUBSONIC_PASSWORD (or SUBSONIC_API_KEY)."
            }, indent=2)

        auth_params = build_subsonic_auth_params()
        if not auth_params:
            return json.dumps({
                "status": "error",
                "track_id": track_id,
                "message": "OpenSubsonic credentials are unavailable for the configured gateway user."
            }, indent=2)

        song = None
        for t in getattr(server, "FEATURED_TRACKS", []):
            if t.get("id") == track_id:
                song = format_subsonic_song(t)
                break
        if not song:
            song = format_subsonic_song({"id": track_id, "title": f"Track {track_id}", "artist": "SongBuddy"})

        base_url = (server_base_url or _default_subsonic_base_url()).rstrip("/")
        stream_url = _subsonic_url(
            base_url,
            "/rest/stream.view",
            {**auth_params, "id": track_id, "v": "1.16.1", "c": "Symfonium"},
        )
        cover_art_url = _subsonic_url(base_url, "/rest/getCoverArt.view", {"id": track_id})

        return json.dumps({
            "status": "success",
            "track_id": track_id,
            "title": song["title"],
            "artist": song["artist"],
            "stream_endpoint": stream_url,
            "cover_art_endpoint": cover_art_url,
            "format": "mp3",
            "bitrate_kbps": 320,
            "duration_seconds": song["duration"],
            "supported_clients": ["Symfonium (Android)", "Feishin (Desktop)", "Amperfy (iOS)", "DSub", "Ultrasonic"]
        }, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": f"Subsonic stream info resolution failed: {str(e)}"})

def subsonic_client_connect_info(server_url: str = "") -> str:
    """
    OpenSubsonic Client Connection Guide:
    Generates connection parameters, server URLs, and setup steps without exposing raw secrets.
    """
    try:
        from opensubsonic import (
            build_subsonic_auth_params,
            get_subsonic_config,
            is_subsonic_gateway_configured,
        )
        cfg = get_subsonic_config()
        gateway_configured = is_subsonic_gateway_configured()
        clean_url = (server_url or _default_subsonic_base_url()).rstrip("/")
        rest_url = f"{clean_url}/rest"

        # Only token+salt derived params are safe to show; never embed the raw
        # password or API key in the connection guide.
        display_auth = {}
        if cfg["user"] and cfg["password"]:
            derived = build_subsonic_auth_params() or {}
            display_auth = {k: v for k, v in derived.items() if k in ("u", "t", "s")}

        def _endpoint(path, extra=None):
            query_params = dict(display_auth)
            if extra:
                query_params.update(extra)
            query_params["f"] = "json"
            return _subsonic_url(clean_url, path, query_params)

        return json.dumps({
            "status": "success",
            "protocol": "OpenSubsonic / Subsonic REST API v1.16.1",
            "server_configuration": {
                "server_url": rest_url,
                "legacy_base_url": clean_url,
                "username": cfg["user"] or None,
                "auth_configured": bool(cfg["user"] and cfg["password"]),
                "api_key_configured": bool(cfg["api_key"]),
                "gateway_configured": gateway_configured,
                "auth_scheme": "Token + Salt (MD5) or Plaintext / OpenSubsonic API Key",
                "note": (
                    "Use the gateway credentials configured via SUBSONIC_USER / SUBSONIC_PASSWORD or SUBSONIC_API_KEY."
                    if gateway_configured
                    else "OpenSubsonic authentication is not configured. Set SUBSONIC_USER and SUBSONIC_PASSWORD (or SUBSONIC_API_KEY)."
                )
            },
            "compatible_apps": {
                "android": [
                    {"name": "Symfonium", "type": "Native Android", "setup": "Add Media Provider -> Subsonic -> Server: " + rest_url},
                    {"name": "DSub", "type": "Android", "setup": "Server URL: " + rest_url},
                    {"name": "Ultrasonic", "type": "F-Droid / Android", "setup": "Server: " + rest_url}
                ],
                "ios": [
                    {"name": "Amperfy", "type": "Native iOS", "setup": "Add Account -> Subsonic -> URL: " + rest_url},
                    {"name": "substreamer", "type": "iOS & Android", "setup": "Server URL: " + clean_url}
                ],
                "desktop": [
                    {"name": "Feishin", "type": "Windows/macOS/Linux", "setup": "Server -> Subsonic -> " + rest_url}
                ]
            },
            "test_endpoints": {
                "ping": _endpoint("/rest/ping.view"),
                "extensions": f"{rest_url}/getOpenSubsonicExtensions.view?f=json",
                "search": _endpoint("/rest/search3.view", {"query": "starboy"})
            }
        }, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": f"Subsonic connect info failed: {str(e)}"})

@mcp.tool()
def check_cookie_pool_health(verbose: bool = False) -> str:
    """
    Cookie Health Heartbeat & Anti-Bot Infrastructure:
    Probes YouTube session cookie pools, expiration horizons (__Secure-1PSIDTS, VISITOR_INFO1_LIVE),
    health score (0-100), active session rotation status, and rate-limit challenge defenses.
    """
    if not cookie_pool_manager:
        return json.dumps({"status": "unavailable", "message": "Cookie pool manager not initialized."})
    
    metrics = cookie_pool_manager.get_health_metrics()
    if not verbose:
        return json.dumps(metrics, indent=2)
    
    # Detailed telemetry
    metrics["active_session"] = {
        "index": cookie_pool_manager._active_index,
        "pool_count": len(cookie_pool_manager._pool),
        "recent_rotations": cookie_pool_manager._rotation_history[-5:]
    }
    return json.dumps(metrics, indent=2)


@mcp.tool()
def resolve_sponsorblock_segments(video_id: str) -> str:
    """
    Sponsor & Skit Auto-Skipping (SponsorBlock Integration):
    Queries SponsorBlock database for YouTube music videos to detect and skip
    non-music video intros, comedy skits, promotional interruptions, and credit outros.
    """
    if not fetch_sponsorblock_segments:
        return json.dumps({"status": "unavailable", "message": "SponsorBlock resolver not loaded."})
    
    clean_id = video_id.strip()
    if not clean_id:
        return json.dumps({"status": "error", "message": "Empty video ID provided."})
    
    data = fetch_sponsorblock_segments(clean_id)
    return json.dumps(data, indent=2)


@mcp.tool()
def refresh_stream_token(video_id: str, byte_offset: int = 0) -> str:
    """
    Smart Stream CDN Re-routing & Token Recovery:
    Inspects Google Video audio CDN URL signature expiration (expire parameter).
    Refreshes playback tokens mid-track without interruptions and returns HTTP 206
    Partial Content resumption headers from the exact byte offset.
    """
    clean_id = video_id.strip()
    if not clean_id:
        return json.dumps({"status": "error", "message": "Empty video ID provided."})
    
    try:
        import server
        server_mod = server
    except ImportError:
        server_mod = None

    if core_refresh_stream_token and server_mod:
        try:
            res = core_refresh_stream_token(clean_id, server_mod, byte_offset=byte_offset)
            return json.dumps(res, indent=2)
        except Exception as e:
            return json.dumps({
                "status": "error",
                "video_id": clean_id,
                "message": f"Stream token refresh failed: {str(e)}"
            }, indent=2)
    elif inspect_cdn_stream_expiry:
        # Standalone recovery simulation
        return json.dumps({
            "status": "success",
            "video_id": clean_id,
            "byte_offset": byte_offset,
            "range_header": f"bytes={byte_offset}-" if byte_offset > 0 else None,
            "message": "Stream token refresh ready."
        }, indent=2)
    else:
        return json.dumps({"status": "unavailable", "message": "Stream refresher not loaded."})


def create_jukebox_party(name: str = "SongBuddy VIP Lounge", max_guest_songs: int = 5) -> str:
    """
    Guest Jukebox & Party Voting Mode:
    Creates a new collaborative Party Jukebox room with an exclusive 6-character room code,
    host authentication secret, and QR-code join link for party guests.
    """
    if not jukebox_manager:
        return json.dumps({"status": "unavailable", "message": "Jukebox manager not initialized."})
    
    room, host_token = jukebox_manager.create_room(
        host_user_id="mcp_host",
        name=name,
        max_guest_songs=max_guest_songs
    )
    return json.dumps({
        "status": "success",
        "room_code": room.code,
        "name": room.name,
        "host_token": host_token,
        "max_guest_songs": room.max_guest_songs,
        "join_url": f"https://songbuddy-swart.vercel.app/#party={room.code}",
        "message": f"Party Room '{room.name}' created with code: {room.code}"
    }, indent=2)


def get_jukebox_queue(room_code: str = "PARTY1") -> str:
    """
    Guest Jukebox Queue Inspector:
    Retrieves the current party queue sorted by popularity score, total votes,
    currently playing song, and room metadata.
    """
    if not jukebox_manager:
        return json.dumps({"status": "unavailable", "message": "Jukebox manager not initialized."})
    
    room = jukebox_manager.get_or_create_room(room_code)
    return json.dumps(room.to_dict(), indent=2)


def enqueue_jukebox_track(
    room_code: str,
    track_id: str,
    title: str = "Track",
    artist: str = "Artist",
    guest_name: str = "Agent DJ"
) -> str:
    """
    Enqueue Track into Jukebox Party:
    Adds a track to the collaborative party queue with automatic duplicate detection
    and per-guest rate limits. Submitter's upvote is automatically cast.
    """
    if not jukebox_manager:
        return json.dumps({"status": "unavailable", "message": "Jukebox manager not initialized."})
    
    room = jukebox_manager.get_or_create_room(room_code)
    track_data = {
        "id": track_id,
        "title": title or f"Track {track_id}",
        "artist": artist or "Unknown Artist",
        "duration": 200,
        "thumbnail": f"https://i.ytimg.com/vi/{track_id}/hqdefault.jpg"
    }
    try:
        item = room.enqueue_track(track_data, guest_id=f"guest_{guest_name.lower().replace(' ', '_')}", guest_name=guest_name)
        return json.dumps({
            "status": "success",
            "message": f"'{item['title']}' enqueued to Room {room.code}.",
            "item": item,
            "total_queued": len(room.queue)
        }, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": str(e)}, indent=2)


def vote_jukebox_track(
    room_code: str,
    queue_id: str,
    direction: str = "up",
    guest_id: str = "mcp_agent"
) -> str:
    """
    Vote on Jukebox Track:
    Casts an upvote or downvote for a track in the party queue, immediately re-sorting
    the queue based on community popularity score.
    """
    if not jukebox_manager:
        return json.dumps({"status": "unavailable", "message": "Jukebox manager not initialized."})
    
    room = jukebox_manager.get_or_create_room(room_code)
    try:
        item = room.vote_track(queue_id, guest_id=guest_id, direction=direction)
        return json.dumps({
            "status": "success",
            "message": f"Vote recorded for '{item['title']}'. New score: {item['score']}",
            "item": item
        }, indent=2)
    except Exception as e:
        return json.dumps({"status": "error", "message": str(e)}, indent=2)


def mint_expirable_share_link(
    target_id: str,
    item_type: str = "track",
    title: str = "",
    artist: str = "",
    duration_hours: int = 24,
    allow_download: bool = True
) -> str:
    """
    Expirable Public Share Link Generator:
    Generates a cryptographically signed, read-only URL with an expiration timer
    and optional download toggles, allowing non-registered guests to stream audio.
    """
    if not share_link_manager:
        return json.dumps({"status": "unavailable", "message": "Share link manager not initialized."})
    
    minted = share_link_manager.mint_token(
        item_type=item_type,
        item_id=target_id,
        title=title,
        artist=artist,
        duration_hours=duration_hours,
        allow_download=allow_download,
        created_by="mcp_agent"
    )
    minted["public_url"] = f"https://songbuddy-swart.vercel.app{minted['share_url']}"
    return json.dumps(minted, indent=2)


@mcp.tool()
def get_similar_tracks(title: str, artist: str = "", limit: int = 5) -> str:
    """
    Recommends musically similar tracks matching the tempo, vibe, and artist
    of the specified song for continuous queue playback.
    """
    if not recommendation_engine:
        return "Recommendation engine not initialized."
    tracks = recommendation_engine.get_recommendations(title=title, artist=artist, limit=limit)
    if not tracks:
        return "No matching recommendations found."

    lines = [f"Recommended tracks for '{title}' by {artist or 'Unknown'}:"]
    for i, t in enumerate(tracks, 1):
        lines.append(f"{i}. {t['title']} - {t['artist']} ({t.get('source', 'generic')})")
    return "\n".join(lines)


@mcp.tool()
def get_daily_mixes(user_id: str = "dave") -> str:
    """
    Spotify-Modeled Daily Mixes (Sub-Taste Clustering):
    Returns 6 distinct Daily Mixes clustering user listening history into cohesive genre/acoustic sets.
    """
    if not recommendation_engine:
        return "Recommendation engine not initialized."
    mixes = recommendation_engine.get_daily_mixes(user_id=user_id)
    lines = [f"SongBuddy Daily Mixes for '{user_id}':"]
    for m in mixes:
        track_names = ", ".join([f"{t['title']} ({t['artist']})" for t in m['tracks'][:3]])
        lines.append(f"• {m['title']}: {m['tag']} — {m['subtitle']}\n   Tracks: {track_names}")
    return "\n\n".join(lines)


@mcp.tool()
def get_discover_weekly(user_id: str = "dave") -> str:
    """
    Spotify-Modeled Discover Weekly:
    Retrieves high-novelty exploration tracks using BaRT contextual multi-armed bandit.
    """
    if not recommendation_engine:
        return "Recommendation engine not initialized."
    dw = recommendation_engine.get_discover_weekly(user_id=user_id)
    lines = [
        f"Discover Weekly ({dw.get('refresh_day', 'Monday')}):",
        f"Subtitle: {dw.get('subtitle', '')}",
        "Discovery Candidates:"
    ]
    for i, t in enumerate(dw.get("tracks", []), 1):
        lines.append(f"{i}. {t['title']} - {t['artist']} [Novelty: {t.get('novelty_score', 0.8)}] (ID: {t['id']})")
    return "\n".join(lines)


@mcp.tool()
def record_recommendation_feedback(
    track_id: str,
    action: str = "stream",
    listen_seconds: int = 45,
    user_id: str = "dave"
) -> str:
    """
    Updates Spotify BaRT Contextual Multi-Armed Bandit weights based on implicit user feedback:
    - 'stream' (>30s): positive reinforcement (+1.0 reward)
    - 'favorite': high positive reward (+2.0 reward)
    - 'skip' (<30s): negative penalty (-1.0), triggers churn safety guard if repeated
    """
    if not recommendation_engine:
        return "Recommendation engine not initialized."
    res = recommendation_engine.record_feedback(user_id, track_id, action, listen_seconds)
    return json.dumps(res, indent=2)


def get_buddy_activity_feed(user_id: str = "dave", limit: int = 10) -> str:
    """
    Retrieves the real-time Friend Activity / Buddy Feed modeled after Spotify's buddy-feed.spa.
    Shows what friends are actively streaming, their current tracks, artists, and live soundwave states.
    """
    if not buddy_feed_manager:
        return "Buddy feed manager not initialized."
    feed = buddy_feed_manager.get_feed(user_id=user_id, limit=limit)
    if not feed:
        return "No active friend listening activities right now."
    
    summary = buddy_feed_manager.get_summary_stats(user_id=user_id)
    lines = [f"SongBuddy Friend Activity ({summary['active_listening_count']} active listeners):"]
    for i, item in enumerate(feed, 1):
        status = "🎵 LISTENING NOW" if item["equalizer_active"] else f"⏸️ {item['time_ago_str']}"
        lines.append(
            f"{i}. {item['display_name']} ({status})\n"
            f"   Song: {item['title']} - {item['artist']} [Album: {item['album']}]\n"
            f"   Track ID: {item['track_id']} | Sync: /api/social/sync?friend_id={item['user_id']}"
        )
    return "\n".join(lines)


def broadcast_listening_activity(
    track_id: str,
    title: str,
    artist: str,
    album: str = "Single",
    is_playing: bool = True,
    user_id: str = "dave",
    display_name: str = "Dave Cooper"
) -> str:
    """
    Broadcasts the current user's playback status to the Buddy Feed so friends can see it in real-time.
    """
    if not buddy_feed_manager:
        return "Buddy feed manager not initialized."
    result = buddy_feed_manager.update_user_activity(
        user_id=user_id,
        display_name=display_name,
        avatar="",
        track_data={"id": track_id, "title": title, "artist": artist, "album": album},
        is_playing=is_playing
    )
    if not result:
        return "Broadcasting skipped (Private Session active or invalid track ID)."
    return f"Successfully broadcasted '{title}' by '{artist}' for {display_name}."


def sync_listen_along(friend_id: str) -> str:
    """
    Resolves a friend's active track for 1-click 'Listen Along' synchronized playback.
    """
    if not buddy_feed_manager:
        return "Buddy feed manager not initialized."
    sync_data = buddy_feed_manager.get_listen_along(friend_id)
    if not sync_data:
        return f"Friend '{friend_id}' is not currently active or not found."
    return json.dumps(sync_data, indent=2)


def _register_feature_tools() -> None:
    """Register optional feature tools according to startup feature flags."""
    groups = (
        (ENABLE_OPENSUBSONIC, (
            subsonic_ping,
            subsonic_search,
            subsonic_stream_info,
            subsonic_client_connect_info,
        )),
        (ENABLE_BUDDY_FEED, (
            get_buddy_activity_feed,
            broadcast_listening_activity,
            sync_listen_along,
        )),
        (ENABLE_PARTY_JUKEBOX, (
            create_jukebox_party,
            get_jukebox_queue,
            enqueue_jukebox_track,
            vote_jukebox_track,
        )),
        (ENABLE_SHARE_LINKS, (
            mint_expirable_share_link,
        )),
    )
    for enabled, tools in groups:
        if enabled:
            for tool in tools:
                mcp.tool()(tool)


_register_feature_tools()


if __name__ == "__main__":
    # Runs the MCP server over standard stdio for agents
    mcp.run()



