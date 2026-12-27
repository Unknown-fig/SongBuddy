import re
from typing import List, Optional
from pydantic import BaseModel, Field, StrictStr, field_validator

class SearchQueryValidator(BaseModel):
    q: str = Field(..., min_length=1, max_length=200)
    limit: Optional[int] = Field(default=16, ge=1, le=50)

    @field_validator("q")
    @classmethod
    def sanitize_query(cls, v: str) -> str:
        cleaned = re.sub(r'[<>"\'\x00-\x1f]', "", v.strip())
        if not cleaned:
            raise ValueError("Query string contains only invalid or control characters.")
        return cleaned

class VideoIDValidator(BaseModel):
    id: str = Field(..., pattern=r"^[A-Za-z0-9_-]{11}$")

class LyricsQueryValidator(BaseModel):
    title: str = Field(..., min_length=1, max_length=200)
    artist: str = Field(..., min_length=1, max_length=200)
    duration: Optional[float] = Field(default=None, ge=0, le=7200)

    @field_validator("title", "artist")
    @classmethod
    def sanitize_text(cls, v: str) -> str:
        return re.sub(r'[<>"\'\x00-\x1f]', "", v.strip())

EMAIL_PATTERN = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}"
    r"@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)


class UserCredentialsValidator(BaseModel):
    username: str = Field(..., min_length=3, max_length=50, pattern=r"^[a-zA-Z0-9_-]+$")
    password: str = Field(..., min_length=8, max_length=128)
    name: Optional[str] = Field(default=None, max_length=100)
    email: Optional[str] = Field(default=None, max_length=254)

    @field_validator("password")
    @classmethod
    def validate_password_strength(cls, v: str) -> str:
        if len(v) < 8:
            raise ValueError("Password must be at least 8 characters long.")
        if not any(c.isupper() for c in v):
            raise ValueError("Password must contain at least one uppercase letter.")
        if not any(c.islower() for c in v):
            raise ValueError("Password must contain at least one lowercase letter.")
        if not any(c.isdigit() for c in v):
            raise ValueError("Password must contain at least one number.")
        return v

    @field_validator("name")
    @classmethod
    def sanitize_display_name(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        cleaned = re.sub(r'[\x00-\x1f\x7f<>"\']', "", v)
        cleaned = re.sub(r"\s+", " ", cleaned).strip()
        return cleaned or None

    @field_validator("email")
    @classmethod
    def validate_email(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        candidate = v.strip().lower()
        if not candidate:
            return None
        if not EMAIL_PATTERN.match(candidate):
            raise ValueError("Invalid email address.")
        return candidate


FEEDBACK_ACTIONS = {
    "impression", "click", "play", "complete", "skip", "like", "unlike", "dislike",
}
FEEDBACK_FACETS = {"home", "radio", "smart_shuffle", "discover", "player"}


def _sanitize_text(value: str) -> str:
    return re.sub(r'[\x00-\x1f<>"\']', "", value.strip())


class RecentTrackValidator(BaseModel):
    id: Optional[StrictStr] = Field(default=None, max_length=64)
    title: Optional[StrictStr] = Field(default=None, max_length=300)
    artist: Optional[StrictStr] = Field(default=None, max_length=200)

    @field_validator("id", "title", "artist")
    @classmethod
    def sanitize_fields(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        return _sanitize_text(v) or None


class RecommendationProfileValidator(BaseModel):
    history_ids: List[StrictStr] = Field(default_factory=list, max_length=50)
    liked_artists: List[StrictStr] = Field(default_factory=list, max_length=20)
    recent_tracks: List[RecentTrackValidator] = Field(default_factory=list, max_length=50)
    facet: Optional[StrictStr] = Field(default="home", max_length=32)
    profile_id: Optional[StrictStr] = Field(default=None, max_length=128)

    @field_validator("history_ids")
    @classmethod
    def validate_history_ids(cls, items: List[str]) -> List[str]:
        cleaned: List[str] = []
        for raw in items:
            s = re.sub(r'[\x00-\x1f<>]', "", raw.strip())
            if not s or len(s) > 64:
                raise ValueError("Each history_id must be 1..64 valid characters.")
            cleaned.append(s)
        return cleaned

    @field_validator("liked_artists")
    @classmethod
    def validate_liked_artists(cls, items: List[str]) -> List[str]:
        cleaned: List[str] = []
        for raw in items:
            s = re.sub(r'[\x00-\x1f<>]', "", raw.strip())
            if not s or len(s) > 100:
                raise ValueError("Each liked_artist must be 1..100 valid characters.")
            cleaned.append(s)
        return cleaned

    @field_validator("facet")
    @classmethod
    def validate_facet(cls, value: Optional[str]) -> str:
        cleaned = re.sub(r"[^a-z_]", "", (value or "home").lower())
        return cleaned if cleaned in FEEDBACK_FACETS - {"player"} else "home"

    @field_validator("profile_id")
    @classmethod
    def validate_profile_id(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = re.sub(r"[^A-Za-z0-9_.:-]", "", value.strip())
        return cleaned[:128] or None


class FeedbackEventValidator(BaseModel):
    track_id: Optional[StrictStr] = Field(default=None, max_length=64)
    artist: Optional[StrictStr] = Field(default=None, max_length=200)
    action: StrictStr
    position: Optional[int] = Field(default=None, ge=0, le=1000)
    facet: Optional[StrictStr] = Field(default="home", max_length=32)
    listen_seconds: Optional[float] = Field(default=None, ge=0, le=86400)

    @field_validator("track_id", "artist", "facet")
    @classmethod
    def sanitize_fields(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        return _sanitize_text(v) or None

    @field_validator("action")
    @classmethod
    def validate_action(cls, value: str) -> str:
        cleaned = re.sub(r"[^a-z_]", "", (value or "").lower())
        if cleaned not in FEEDBACK_ACTIONS:
            raise ValueError(f"action must be one of: {', '.join(sorted(FEEDBACK_ACTIONS))}")
        return cleaned


class FeedbackRequestValidator(BaseModel):
    profile_id: StrictStr = Field(..., min_length=1, max_length=128)
    events: List[FeedbackEventValidator] = Field(default_factory=list, max_length=50)

    @field_validator("profile_id")
    @classmethod
    def validate_profile_id(cls, value: str) -> str:
        cleaned = re.sub(r"[^A-Za-z0-9_.:-]", "", value.strip())
        if not cleaned:
            raise ValueError("profile_id must contain at least one valid character.")
        return cleaned[:128]
