import math
import re
from typing import Any, Collection, List, Mapping, Optional, Sequence

from pydantic import BaseModel, Field, StrictFloat, StrictInt, StrictStr, field_validator

STREAM_QUALITIES = ("low", "high", "auto")
WEEKDAYS = (
    "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
)
FEEDBACK_ACTIONS = {
    "impression", "click", "play", "complete", "skip", "like", "unlike", "dislike",
}
FEEDBACK_FACETS = {"home", "radio", "smart_shuffle", "discover", "player"}
RECOMMENDATION_FACETS = ("home", "radio", "smart_shuffle", "discover")
RECOMMENDATION_FACET_SET = frozenset(RECOMMENDATION_FACETS)
FEEDBACK_ENDPOINT_ACTIONS = ("stream", "favorite", "like", "add", "skip")

PROFILE_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")
_LOGIN_USERNAME_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,50}$")
_UNSET = object()
_MAX_INT_TEXT_LENGTH = 32
_QUERY_INT_PATTERN = re.compile(r"^[0-9]+$")
_QUERY_FLOAT_PATTERN = re.compile(r"^[+-]?[0-9]{1,18}(?:\.[0-9]{1,18})?$")
_QUERY_FLOAT_MAX_LENGTH = 40


class InputValidationError(ValueError):
    """Raised when raw request input fails strict parsing."""


def _get_query_raw(params: Mapping[str, Sequence[str]], name: str) -> Any:
    values = params.get(name)
    if values is None:
        return _UNSET
    if isinstance(values, str):
        return values
    if not values:
        return ""
    return values[0]


def parse_query_int(
    params: Mapping[str, Sequence[str]],
    name: str,
    *,
    default: Any = _UNSET,
    min_value: Optional[int] = None,
    max_value: Optional[int] = None,
) -> Any:
    """Parses an optional strict non-negative integer query parameter."""
    raw = _get_query_raw(params, name)
    if raw is _UNSET:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' parameter.")
        return default
    if (
        not isinstance(raw, str)
        or not raw
        or len(raw) > _MAX_INT_TEXT_LENGTH
        or not _QUERY_INT_PATTERN.fullmatch(raw)
    ):
        raise InputValidationError(f"Invalid '{name}' parameter: must be a non-negative integer.")
    value = int(raw)
    if min_value is not None and value < min_value:
        raise InputValidationError(f"Invalid '{name}' parameter: must be at least {min_value}.")
    if max_value is not None and value > max_value:
        raise InputValidationError(f"Invalid '{name}' parameter: must be at most {max_value}.")
    return value


def parse_query_float(
    params: Mapping[str, Sequence[str]],
    name: str,
    *,
    default: Any = _UNSET,
    min_value: Optional[float] = None,
    max_value: Optional[float] = None,
) -> Any:
    """Parses an optional strict finite decimal query parameter."""
    raw = _get_query_raw(params, name)
    if raw is _UNSET:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' parameter.")
        return default
    if (
        not isinstance(raw, str)
        or not raw
        or len(raw) > _QUERY_FLOAT_MAX_LENGTH
        or not _QUERY_FLOAT_PATTERN.fullmatch(raw)
    ):
        raise InputValidationError(f"Invalid '{name}' parameter: must be a finite number.")
    value = float(raw)
    if not math.isfinite(value):
        raise InputValidationError(f"Invalid '{name}' parameter: must be a finite number.")
    if min_value is not None and value < min_value:
        raise InputValidationError(f"Invalid '{name}' parameter: must be at least {min_value}.")
    if max_value is not None and value > max_value:
        raise InputValidationError(f"Invalid '{name}' parameter: must be at most {max_value}.")
    return value


def parse_query_bool(
    params: Mapping[str, Sequence[str]],
    name: str,
    *,
    default: Any = _UNSET,
) -> Any:
    """Parses an optional strict boolean query parameter (true/false/1/0)."""
    raw = _get_query_raw(params, name)
    if raw is _UNSET:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' parameter.")
        return default
    if not isinstance(raw, str):
        raise InputValidationError(f"Invalid '{name}' parameter: must be true, false, 1, or 0.")
    lowered = raw.lower()
    if lowered in ("1", "true"):
        return True
    if lowered in ("0", "false"):
        return False
    raise InputValidationError(f"Invalid '{name}' parameter: must be true, false, 1, or 0.")


def parse_query_enum(
    params: Mapping[str, Sequence[str]],
    name: str,
    *,
    allowed: Collection[str],
    default: Any = _UNSET,
    case_insensitive: bool = True,
) -> Any:
    """Parses an optional strict enum query parameter."""
    raw = _get_query_raw(params, name)
    if raw is _UNSET:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' parameter.")
        return default
    if not isinstance(raw, str) or not raw or raw != raw.strip():
        raise InputValidationError(f"Invalid '{name}' parameter.")
    if case_insensitive:
        allowed_values = {str(value).lower() for value in allowed}
        candidate = raw.lower()
    else:
        allowed_values = {str(value) for value in allowed}
        candidate = raw
    if candidate not in allowed_values:
        raise InputValidationError(
            f"Invalid '{name}' parameter. Allowed values: {', '.join(sorted(allowed_values))}."
        )
    return candidate


def parse_json_int(
    data: Mapping[str, Any],
    name: str,
    *,
    default: Any = _UNSET,
    min_value: Optional[int] = None,
    max_value: Optional[int] = None,
) -> Any:
    """Parses an optional strict JSON integer (rejects booleans, floats, strings)."""
    if name not in data:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' field.")
        return default
    value = data.get(name)
    if type(value) is not int:
        raise InputValidationError(f"Invalid '{name}' field: must be an integer.")
    if min_value is not None and value < min_value:
        raise InputValidationError(f"Invalid '{name}' field: must be at least {min_value}.")
    if max_value is not None and value > max_value:
        raise InputValidationError(f"Invalid '{name}' field: must be at most {max_value}.")
    return value


def parse_json_str(
    data: Mapping[str, Any],
    name: str,
    *,
    default: Any = _UNSET,
    min_length: int = 1,
    max_length: Optional[int] = None,
    strip: bool = True,
    lowercase: bool = False,
) -> Any:
    """Parses an optional strict JSON string (rejects non-strings and blanks)."""
    if name not in data:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' field.")
        return default
    value = data.get(name)
    if type(value) is not str:
        raise InputValidationError(f"Invalid '{name}' field: must be a string.")
    if not value.strip():
        raise InputValidationError(f"Invalid '{name}' field: must not be blank.")
    cleaned = value.strip() if strip else value
    if lowercase:
        cleaned = cleaned.lower()
    if len(cleaned) < min_length:
        raise InputValidationError(f"Invalid '{name}' field: must be at least {min_length} characters.")
    if max_length is not None and len(cleaned) > max_length:
        raise InputValidationError(f"Invalid '{name}' field: must be at most {max_length} characters.")
    return cleaned


def parse_json_enum(
    data: Mapping[str, Any],
    name: str,
    *,
    allowed: Collection[str],
    default: Any = _UNSET,
    case_insensitive: bool = True,
) -> Any:
    """Parses an optional strict JSON string enum."""
    if name not in data:
        if default is _UNSET:
            raise InputValidationError(f"Missing required '{name}' field.")
        return default
    raw = parse_json_str(data, name, max_length=64)
    if case_insensitive:
        allowed_values = {str(value).lower() for value in allowed}
        candidate = raw.lower()
    else:
        allowed_values = {str(value) for value in allowed}
        candidate = raw
    if candidate not in allowed_values:
        raise InputValidationError(
            f"Invalid '{name}' field. Allowed values: {', '.join(sorted(allowed_values))}."
        )
    return candidate


class SearchQueryValidator(BaseModel):
    q: StrictStr = Field(..., min_length=1, max_length=200)
    limit: StrictInt = Field(default=16, ge=1, le=50)

    @field_validator("q")
    @classmethod
    def sanitize_query(cls, v: str) -> str:
        cleaned = re.sub(r'[<>"\'\x00-\x1f]', "", v.strip())
        if not cleaned:
            raise ValueError("Query string contains only invalid or control characters.")
        return cleaned


class VideoIDValidator(BaseModel):
    id: StrictStr = Field(..., pattern=r"^[A-Za-z0-9_-]{11}$")


class LyricsQueryValidator(BaseModel):
    title: StrictStr = Field(..., min_length=1, max_length=200)
    artist: StrictStr = Field(..., min_length=1, max_length=200)
    duration: Optional[StrictFloat] = Field(default=None, ge=0, le=7200, allow_inf_nan=False)

    @field_validator("title", "artist")
    @classmethod
    def sanitize_text(cls, v: str) -> str:
        cleaned = re.sub(r'[<>"\'\x00-\x1f]', "", v.strip()).strip()
        if not cleaned:
            raise ValueError("Title and artist must contain valid characters.")
        return cleaned


EMAIL_PATTERN = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}"
    r"@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)


class UserCredentialsValidator(BaseModel):
    username: StrictStr = Field(..., min_length=3, max_length=50, pattern=r"^[a-zA-Z0-9_-]+$")
    password: StrictStr = Field(..., min_length=8, max_length=128)
    name: Optional[StrictStr] = Field(default=None, max_length=100)
    email: Optional[StrictStr] = Field(default=None, max_length=254)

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


class LoginCredentialsValidator(BaseModel):
    username: StrictStr = Field(..., min_length=1, max_length=50)
    password: StrictStr = Field(..., min_length=1, max_length=128)

    @field_validator("username")
    @classmethod
    def normalize_username(cls, v: str) -> str:
        cleaned = v.strip().lower()
        if not cleaned or not _LOGIN_USERNAME_PATTERN.fullmatch(cleaned):
            raise ValueError("Invalid username format.")
        return cleaned

    @field_validator("password")
    @classmethod
    def validate_password_shape(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("Password must not be blank.")
        return v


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
    facet: StrictStr = Field(default="home", max_length=32)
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
    def validate_facet(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if cleaned not in RECOMMENDATION_FACET_SET:
            raise ValueError(f"facet must be one of: {', '.join(RECOMMENDATION_FACETS)}")
        return cleaned

    @field_validator("profile_id")
    @classmethod
    def validate_profile_id(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return None
        cleaned = value.strip()
        if not cleaned or not PROFILE_ID_PATTERN.fullmatch(cleaned):
            raise ValueError("profile_id must be 1..128 valid characters ([A-Za-z0-9_.:-]).")
        return cleaned


class FeedbackEventValidator(BaseModel):
    track_id: Optional[StrictStr] = Field(default=None, max_length=64)
    artist: Optional[StrictStr] = Field(default=None, max_length=200)
    action: StrictStr
    position: Optional[StrictInt] = Field(default=None, ge=0, le=1000)
    facet: StrictStr = Field(default="home", max_length=32)
    listen_seconds: Optional[StrictFloat] = Field(default=None, ge=0, le=86400, allow_inf_nan=False)

    @field_validator("track_id", "artist")
    @classmethod
    def sanitize_fields(cls, v: Optional[str]) -> Optional[str]:
        if v is None:
            return None
        return _sanitize_text(v) or None

    @field_validator("action")
    @classmethod
    def validate_action(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if cleaned not in FEEDBACK_ACTIONS:
            raise ValueError(f"action must be one of: {', '.join(sorted(FEEDBACK_ACTIONS))}")
        return cleaned

    @field_validator("facet")
    @classmethod
    def validate_facet(cls, value: str) -> str:
        cleaned = value.strip().lower()
        if cleaned not in FEEDBACK_FACETS:
            raise ValueError(f"facet must be one of: {', '.join(sorted(FEEDBACK_FACETS))}")
        return cleaned


class FeedbackRequestValidator(BaseModel):
    profile_id: StrictStr = Field(..., min_length=1, max_length=128)
    events: List[FeedbackEventValidator] = Field(default_factory=list, max_length=50)

    @field_validator("profile_id")
    @classmethod
    def validate_profile_id(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned or not PROFILE_ID_PATTERN.fullmatch(cleaned):
            raise ValueError("profile_id must be 1..128 valid characters ([A-Za-z0-9_.:-]).")
        return cleaned
