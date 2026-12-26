#!/usr/bin/env python3
"""Generate SongBuddy Android launcher icons and splash screens.

Palette is locked to the Editorial Light theme:
  ink #0B0B12 | paper #F6F1E6 | acid #C8F536 | accent #E11D48

The note silhouette is extracted from the web app mark
(public/assets/icons/icon-512.png) so the launcher icon keeps the same
brand shape, re-inked for the app theme.

Usage:
    python mobile/scripts/generate_brand_assets.py

Requirements:
    Python 3.10+ and Pillow (``pip install pillow``).
"""

from __future__ import annotations

import math
import sys
from pathlib import Path

try:
    from PIL import Image, ImageDraw, ImageFont
except ImportError:  # pragma: no cover - first-run guidance
    sys.exit("Pillow is required: pip install pillow")

ROOT = Path(__file__).resolve().parents[2]
ICON_SRC = ROOT / "public" / "assets" / "icons" / "icon-512.png"
RES_DIR = ROOT / "mobile" / "android" / "app" / "src" / "main" / "res"

INK = (11, 11, 18)
PAPER = (246, 241, 230)
ACID = (200, 245, 54)
CORAL = (225, 29, 72)

# Legacy launcher icons and adaptive foreground sizes per density bucket.
DENSITIES = {
    "mdpi": {"legacy": 48, "foreground": 108},
    "hdpi": {"legacy": 72, "foreground": 162},
    "xhdpi": {"legacy": 96, "foreground": 216},
    "xxhdpi": {"legacy": 144, "foreground": 324},
    "xxxhdpi": {"legacy": 192, "foreground": 432},
}

SPLASH_SIZES = {
    "drawable/splash.png": (480, 320),
    "drawable-land-mdpi/splash.png": (480, 320),
    "drawable-land-hdpi/splash.png": (800, 480),
    "drawable-land-xhdpi/splash.png": (1280, 720),
    "drawable-land-xxhdpi/splash.png": (1600, 960),
    "drawable-land-xxxhdpi/splash.png": (1920, 1280),
    "drawable-port-mdpi/splash.png": (320, 480),
    "drawable-port-hdpi/splash.png": (480, 800),
    "drawable-port-xhdpi/splash.png": (720, 1280),
    "drawable-port-xxhdpi/splash.png": (960, 1600),
    "drawable-port-xxxhdpi/splash.png": (1280, 1920),
}

FONT_CANDIDATES = {
    "wordmark": [
        r"C:\Windows\Fonts\georgiab.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf",
        "/System/Library/Fonts/Supplemental/Georgia Bold.ttf",
    ],
    "kicker": [
        r"C:\Windows\Fonts\seguisb.ttf",
        r"C:\Windows\Fonts\segoeuib.ttf",
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    ],
}


def require_source() -> None:
    if not ICON_SRC.is_file():
        sys.exit(f"Source icon not found: {ICON_SRC}")
    if not RES_DIR.is_dir():
        sys.exit(f"Android res directory not found: {RES_DIR} (run `npx cap add android` first)")


def find_font(kind: str) -> Path:
    for candidate in FONT_CANDIDATES[kind]:
        path = Path(candidate)
        if path.is_file():
            return path
    tried = "\n  ".join(FONT_CANDIDATES[kind])
    sys.exit(f"No usable {kind} font found. Install one of:\n  {tried}")


def extract_note_mask() -> Image.Image:
    """Return the brand note as an L-mode alpha mask cropped to its ink bounds."""
    src = Image.open(ICON_SRC).convert("RGBA")
    px = src.load()
    w, h = src.size
    mask = Image.new("L", (w, h), 0)
    mp = mask.load()
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if a == 0:
                continue
            # Indigo background keeps min(r, g) <= 94; the white note is 255.
            t = (min(r, g) - 110) / (255 - 110)
            if t <= 0:
                continue
            mp[x, y] = round(min(1.0, t) * (a / 255.0) * 255)
    bbox = mask.getbbox()
    if not bbox:
        sys.exit("Could not extract the note mask from the source icon")
    return mask.crop(bbox)


def note_radius_ratio(mask: Image.Image) -> float:
    """Max distance from the note's bbox centre to an opaque pixel, relative to height."""
    px = mask.load()
    w, h = mask.size
    cx, cy = w / 2.0, h / 2.0
    rmax = 0.0
    for y in range(h):
        for x in range(w):
            if px[x, y] > 200:
                rmax = max(rmax, math.hypot(x - cx, y - cy))
    return rmax / h


def shape_mask(size: int, radius_ratio: float, circle: bool = False, ss: int = 8) -> Image.Image:
    """Antialiased rounded-square or circle alpha mask at the requested pixel size."""
    big = size * ss
    m = Image.new("L", (big, big), 0)
    d = ImageDraw.Draw(m)
    if circle:
        d.ellipse([0, 0, big - 1, big - 1], fill=255)
    else:
        d.rounded_rectangle([0, 0, big - 1, big - 1], radius=round(big * radius_ratio), fill=255)
    return m.resize((size, size), Image.LANCZOS)


def colored_mask(mask: Image.Image, color: tuple[int, int, int]) -> Image.Image:
    layer = Image.new("RGBA", mask.size, color + (255,))
    layer.putalpha(mask)
    return layer


def scaled_note(mask: Image.Image, height_px: int, color: tuple[int, int, int]) -> Image.Image:
    mw, mh = mask.size
    width_px = max(1, round(height_px * mw / mh))
    nm = mask.resize((width_px, height_px), Image.LANCZOS)
    return colored_mask(nm, color)


def build_legacy_icon(mask: Image.Image, size: int, round_icon: bool) -> Image.Image:
    tile_mask = shape_mask(size, 0.225, circle=round_icon)
    canvas = colored_mask(tile_mask, INK)
    note = scaled_note(mask, round(size * 0.50), ACID)
    canvas.alpha_composite(note, ((size - note.width) // 2, (size - note.height) // 2))
    return canvas


def build_adaptive_foreground(mask: Image.Image, size: int, rmax_ratio: float) -> Image.Image:
    # Adaptive icons are a 108dp canvas; content must stay inside the central
    # 66dp safe circle (33dp radius). Keep the note's furthest pixel at 31.5dp.
    max_radius_fraction = 31.5 / 108.0  # 31.5dp of the 108dp canvas
    note_height = round(size * max_radius_fraction / rmax_ratio)
    note = scaled_note(mask, note_height, ACID)
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    canvas.alpha_composite(note, ((size - note.width) // 2, (size - note.height) // 2))
    return canvas


def draw_tracked_text(
    draw: ImageDraw.ImageDraw,
    cx: float,
    baseline_y: float,
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, int, int],
    tracking: float,
) -> None:
    widths = [draw.textlength(ch, font=font) for ch in text]
    total = sum(widths) + tracking * (len(text) - 1)
    x = cx - total / 2.0
    for ch, w in zip(text, widths):
        draw.text((x, baseline_y), ch, font=font, fill=fill, anchor="ls")
        x += w + tracking


def tracked_text_width(draw: ImageDraw.ImageDraw, text: str, font: ImageFont.FreeTypeFont, tracking: float) -> float:
    widths = [draw.textlength(ch, font=font) for ch in text]
    return sum(widths) + tracking * (len(text) - 1)


def build_splash(mask: Image.Image, width: int, height: int, wordmark_path: Path, kicker_path: Path) -> Image.Image:
    """Paper splash with a centered lockup that survives CENTER_CROP on tall phones."""
    ss = 3
    W, H = width * ss, height * ss
    # Design units: short side = 320u. CENTER_CROP on a 20:9 phone keeps only
    # ~216u of the short side visible, so all content stays inside ~190u.
    unit = min(width, height) / 320.0 * ss
    portrait = height >= width

    canvas = Image.new("RGBA", (W, H), PAPER + (255,))
    draw = ImageDraw.Draw(canvas)

    tile_u = 80.0
    note_u = 43.0
    gap_tile_wordmark_u = 21.0
    gap_wordmark_kicker_u = 13.0
    wordmark = "SongBuddy"
    kicker = "PREMIUM MUSIC STREAMING & AUTOMIX"
    max_content_u = 188.0

    # Fit wordmark inside the safe column.
    wm_size_u = 40.0
    while wm_size_u > 16.0:
        wm_font = ImageFont.truetype(str(wordmark_path), round(wm_size_u * unit))
        wm_bbox = draw.textbbox((0, 0), wordmark, font=wm_font, anchor="ms")
        wm_w_u = (wm_bbox[2] - wm_bbox[0]) / unit
        if wm_w_u <= max_content_u:
            break
        wm_size_u -= 0.5

    # Fit tracked kicker inside the safe column.
    kick_size_u = 8.4
    kick_tracking_u = 1.9
    while kick_size_u > 5.0:
        kick_font = ImageFont.truetype(str(kicker_path), round(kick_size_u * unit))
        kick_tracking = kick_tracking_u * unit
        kick_w_u = tracked_text_width(draw, kicker, kick_font, kick_tracking) / unit
        if kick_w_u <= max_content_u:
            break
        kick_size_u -= 0.2
        kick_tracking_u = max(0.8, kick_tracking_u - 0.08)

    cap_bbox = draw.textbbox((0, 0), "H", font=kick_font, anchor="ls")
    kick_h = cap_bbox[3] - cap_bbox[1]
    wm_h = wm_bbox[3] - wm_bbox[1]

    tile_px = round(tile_u * unit)
    gap1 = gap_tile_wordmark_u * unit
    gap2 = gap_wordmark_kicker_u * unit
    stack_h = tile_px + gap1 + wm_h + gap2 + kick_h

    cx = W / 2.0
    cy = H * (0.455 if portrait else 0.47)
    top = cy - stack_h / 2.0

    # Ink tile + acid note (drawn at 2x for clean rounded corners at this size).
    tile_ss = 2
    tile_big = tile_px * tile_ss
    tile_mask = shape_mask(tile_big, 0.235)
    tile = colored_mask(tile_mask, INK).resize((tile_px, tile_px), Image.LANCZOS)
    note = scaled_note(mask, round(note_u * unit), ACID)
    tile.alpha_composite(note, ((tile_px - note.width) // 2, (tile_px - note.height) // 2))
    canvas.alpha_composite(tile, (round(cx - tile_px / 2.0), round(top)))

    # Wordmark: ink serif, optically centered.
    y_wordmark_top = top + tile_px + gap1
    y_wordmark_baseline = y_wordmark_top - wm_bbox[1]
    draw.text((cx, y_wordmark_baseline), wordmark, font=wm_font, fill=INK + (255,), anchor="ms")

    # Kicker: coral caps with wide tracking, below the descender line.
    y_kicker_top = y_wordmark_top + wm_h + gap2
    y_kicker_baseline = y_kicker_top - cap_bbox[1]
    draw_tracked_text(draw, cx, y_kicker_baseline, kicker, kick_font, CORAL + (255,), kick_tracking)

    return canvas.resize((width, height), Image.LANCZOS).convert("RGB")


def save_png(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, "PNG", optimize=True)


def main() -> None:
    require_source()
    wordmark_path = find_font("wordmark")
    kicker_path = find_font("kicker")
    mask = extract_note_mask()
    rmax_ratio = note_radius_ratio(mask)

    written: list[Path] = []
    for density, sizes in DENSITIES.items():
        folder = RES_DIR / f"mipmap-{density}"
        targets = {
            folder / "ic_launcher.png": build_legacy_icon(mask, sizes["legacy"], round_icon=False),
            folder / "ic_launcher_round.png": build_legacy_icon(mask, sizes["legacy"], round_icon=True),
            folder / "ic_launcher_foreground.png": build_adaptive_foreground(mask, sizes["foreground"], rmax_ratio),
        }
        for path, img in targets.items():
            save_png(img, path)
            written.append(path)

    for rel, (w, h) in SPLASH_SIZES.items():
        path = RES_DIR / rel
        save_png(build_splash(mask, w, h, wordmark_path, kicker_path), path)
        written.append(path)

    print(f"Source note mask: {mask.size[0]}x{mask.size[1]} (max radius ratio {rmax_ratio:.3f})")
    print(f"Wrote {len(written)} files under {RES_DIR}")


if __name__ == "__main__":
    main()
