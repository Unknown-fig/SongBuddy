import pytest
from pydantic import ValidationError
from validators import (
    FEEDBACK_FACETS,
    FeedbackEventValidator,
    FeedbackRequestValidator,
    InputValidationError,
    LoginCredentialsValidator,
    LyricsQueryValidator,
    RecommendationProfileValidator,
    SearchQueryValidator,
    UserCredentialsValidator,
    VideoIDValidator,
    parse_json_enum,
    parse_json_int,
    parse_json_str,
    parse_query_bool,
    parse_query_enum,
    parse_query_float,
    parse_query_int,
)


def test_search_query_validator():
    # Valid query
    v = SearchQueryValidator(q="The Weeknd", limit=10)
    assert v.q == "The Weeknd"
    assert v.limit == 10

    # Sanitization of dangerous characters
    v_clean = SearchQueryValidator(q="<script>alert('XSS')</script>")
    assert "<" not in v_clean.q
    assert ">" not in v_clean.q

    # Empty query should fail
    with pytest.raises(ValidationError):
        SearchQueryValidator(q="")

    # Only sanitized-away characters should fail
    with pytest.raises(ValidationError):
        SearchQueryValidator(q="<>\x00\x01")

    # Strict numeric types and bounds
    for bad_limit in (True, "10", 10.0, 0, -1, 51, None):
        with pytest.raises(ValidationError):
            SearchQueryValidator(q="test", limit=bad_limit)

    with pytest.raises(ValidationError):
        SearchQueryValidator(q=123)


def test_video_id_validator():
    # Valid YouTube 11-char ID
    v = VideoIDValidator(id="4NRXx6U8ABQ")
    assert v.id == "4NRXx6U8ABQ"

    # Too short
    with pytest.raises(ValidationError):
        VideoIDValidator(id="short_id")

    # Invalid characters
    with pytest.raises(ValidationError):
        VideoIDValidator(id="4NRXx6U8AB!")

    # Strict string type
    with pytest.raises(ValidationError):
        VideoIDValidator(id=12345678901)


def test_lyrics_query_validator():
    v = LyricsQueryValidator(title="Blinding Lights", artist="The Weeknd", duration=200.0)
    assert v.title == "Blinding Lights"
    assert v.artist == "The Weeknd"
    assert v.duration == 200.0

    # Integer durations are accepted for the float field.
    assert LyricsQueryValidator(title="A", artist="B", duration=0).duration == 0.0
    assert LyricsQueryValidator(title="A", artist="B").duration is None

    for bad_duration in (True, "200", float("nan"), float("inf"), float("-inf"), -1, 7201):
        with pytest.raises(ValidationError):
            LyricsQueryValidator(title="A", artist="B", duration=bad_duration)

    for bad_title, bad_artist in (
        ("", "B"),
        ("   ", "B"),
        ("<>", "B"),
        ("A", ""),
        ("A", "<>"),
    ):
        with pytest.raises(ValidationError):
            LyricsQueryValidator(title=bad_title, artist=bad_artist)


def test_user_credentials_validator():
    # Strong password
    v = UserCredentialsValidator(username="new_user_1", password="ValidPassword123!")
    assert v.username == "new_user_1"

    # Weak password - missing number
    with pytest.raises(ValidationError):
        UserCredentialsValidator(username="user1", password="NoNumberPassword")

    # Too short username
    with pytest.raises(ValidationError):
        UserCredentialsValidator(username="ab", password="ValidPassword123!")

    # Strict string types (no coercion from numbers/booleans)
    for bad_field in (
        {"username": 1234, "password": "ValidPassword123!"},
        {"username": "valid_user", "password": 12345678},
        {"username": "valid_user", "password": "ValidPassword123!", "name": 123},
        {"username": "valid_user", "password": "ValidPassword123!", "email": 123},
    ):
        with pytest.raises(ValidationError):
            UserCredentialsValidator(**bad_field)


def test_login_credentials_validator_shape_and_normalization():
    v = LoginCredentialsValidator(username="  User_Name-1 ", password="  Secret pass  ")
    assert v.username == "user_name-1"
    assert v.password == "  Secret pass  "

    for payload in (
        {},
        {"username": "user"},
        {"password": "secret"},
        {"username": "user", "password": ""},
        {"username": "user", "password": "   "},
        {"username": "   ", "password": "secret"},
        {"username": 123, "password": "secret"},
        {"username": "user", "password": 12345678},
        {"username": True, "password": "secret"},
        {"username": "bad user", "password": "secret"},
        {"username": "user@example.com", "password": "secret"},
        {"username": "u" * 51, "password": "secret"},
        {"username": "user", "password": "p" * 129},
    ):
        with pytest.raises(ValidationError):
            LoginCredentialsValidator(**payload)


def test_recommendation_profile_validator_defaults_and_strict_fields():
    defaults = RecommendationProfileValidator()
    assert defaults.history_ids == []
    assert defaults.liked_artists == []
    assert defaults.recent_tracks == []
    assert defaults.facet == "home"
    assert defaults.profile_id is None

    v = RecommendationProfileValidator(
        history_ids=["4NRXx6U8ABQ"],
        liked_artists=["The Weeknd"],
        recent_tracks=[{"id": "4NRXx6U8ABQ", "title": "Blinding Lights", "artist": "The Weeknd"}],
        facet="  DISCOVER ",
        profile_id="  p_valid.1:two  ",
    )
    assert v.facet == "discover"
    assert v.profile_id == "p_valid.1:two"

    invalid_payloads = (
        {"facet": "player"},
        {"facet": ""},
        {"facet": 123},
        {"facet": "unknown"},
        {"profile_id": ""},
        {"profile_id": "   "},
        {"profile_id": "bad id!"},
        {"profile_id": 123},
        {"history_ids": "not-a-list"},
        {"history_ids": [123]},
        {"history_ids": [""]},
        {"history_ids": ["x" * 65]},
        {"history_ids": ["x"] * 51},
        {"liked_artists": [123]},
        {"liked_artists": ["   "]},
        {"liked_artists": ["x" * 101]},
        {"liked_artists": ["x"] * 21},
        {"recent_tracks": ["not-an-object"]},
        {"recent_tracks": [{"id": 123}]},
        {"recent_tracks": [{"title": 123}]},
        {"recent_tracks": [{"artist": 123}]},
        {"recent_tracks": [{}] * 51},
    )
    for payload in invalid_payloads:
        with pytest.raises(ValidationError):
            RecommendationProfileValidator(**payload)


def test_feedback_validators_strict_fields():
    event = FeedbackEventValidator(
        action="  LIKE ",
        facet=" PLAYER ",
        track_id=" 4NRXx6U8ABQ ",
        artist=" The Weeknd ",
        position=0,
        listen_seconds=12.5,
    )
    assert event.action == "like"
    assert event.facet == "player"
    assert event.track_id == "4NRXx6U8ABQ"
    assert event.artist == "The Weeknd"
    assert event.position == 0
    assert event.listen_seconds == 12.5

    assert FeedbackEventValidator(action="click").model_dump() == {
        "track_id": None,
        "artist": None,
        "action": "click",
        "position": None,
        "facet": "home",
        "listen_seconds": None,
    }

    # All supported surfaces (including player) are valid facets.
    for facet in FEEDBACK_FACETS:
        assert FeedbackEventValidator(action="click", facet=facet).facet == facet

    invalid_events = (
        {},
        {"action": 123},
        {"action": ""},
        {"action": "teleport"},
        {"action": "click", "facet": "unknown"},
        {"action": "click", "facet": 123},
        {"action": "click", "track_id": 123},
        {"action": "click", "artist": 123},
        {"action": "click", "position": True},
        {"action": "click", "position": "1"},
        {"action": "click", "position": 1.0},
        {"action": "click", "position": -1},
        {"action": "click", "position": 1001},
        {"action": "play", "listen_seconds": True},
        {"action": "play", "listen_seconds": "10"},
        {"action": "play", "listen_seconds": float("nan")},
        {"action": "play", "listen_seconds": float("inf")},
        {"action": "play", "listen_seconds": -0.1},
        {"action": "play", "listen_seconds": 86400.1},
    )
    for payload in invalid_events:
        with pytest.raises(ValidationError):
            FeedbackEventValidator(**payload)

    request = FeedbackRequestValidator(
        profile_id=" p_api ",
        events=[{"action": "click", "track_id": "abc123", "facet": "home"}],
    )
    assert request.profile_id == "p_api"
    assert len(request.events) == 1

    # Omitted events defaults to an empty list for a valid profile id.
    default_request = FeedbackRequestValidator(profile_id="p_api")
    assert default_request.events == []

    invalid_requests = (
        {},
        {"events": []},
        {"profile_id": "p_api", "events": "not-a-list"},
        {"profile_id": "p_api", "events": ["not-an-object"]},
        {"profile_id": "p_api", "events": [{"action": "teleport"}]},
        {"profile_id": "p_api", "events": [{"action": "click"}] * 51},
        {"profile_id": "bad id!", "events": []},
        {"profile_id": 123, "events": []},
        {"profile_id": "", "events": []},
    )
    for payload in invalid_requests:
        with pytest.raises(ValidationError):
            FeedbackRequestValidator(**payload)


class TestQueryHelpers:
    def test_parse_query_int(self):
        assert parse_query_int({}, "limit", default=16) == 16
        assert parse_query_int({"limit": ["0"]}, "limit") == 0
        assert parse_query_int({"limit": ["10"]}, "limit", min_value=1, max_value=50) == 10
        assert parse_query_int({"limit": "7"}, "limit") == 7

        with pytest.raises(InputValidationError):
            parse_query_int({}, "limit")
        for raw in ("", "abc", "-1", "1.5", "+1", " 1", "1 ", "1e2", "9" * 33):
            with pytest.raises(InputValidationError):
                parse_query_int({"limit": [raw]}, "limit")
        with pytest.raises(InputValidationError):
            parse_query_int({"limit": ["0"]}, "limit", min_value=1)
        with pytest.raises(InputValidationError):
            parse_query_int({"limit": ["51"]}, "limit", max_value=50)
        with pytest.raises(InputValidationError):
            parse_query_int({"limit": []}, "limit")

    def test_parse_query_float(self):
        assert parse_query_float({}, "duration", default=None) is None
        assert parse_query_float({"duration": ["200"]}, "duration") == 200.0
        assert parse_query_float({"duration": ["-1.25"]}, "duration") == -1.25
        assert parse_query_float({"duration": ["+12.5"]}, "duration") == 12.5
        assert parse_query_float({"duration": ["0"]}, "duration", min_value=0, max_value=7200) == 0.0

        with pytest.raises(InputValidationError):
            parse_query_float({}, "duration")
        for raw in ("", "abc", "nan", "NaN", "inf", "-inf", "Infinity", "1e3", " 1", "1.", ".5", "1,5", "9" * 41):
            with pytest.raises(InputValidationError):
                parse_query_float({"duration": [raw]}, "duration")
        with pytest.raises(InputValidationError):
            parse_query_float({"duration": ["-0.1"]}, "duration", min_value=0)
        with pytest.raises(InputValidationError):
            parse_query_float({"duration": ["7200.1"]}, "duration", max_value=7200)

    def test_parse_query_bool(self):
        assert parse_query_bool({}, "flag", default=True) is True
        assert parse_query_bool({}, "flag", default=False) is False
        for raw in ("true", "TRUE", "1"):
            assert parse_query_bool({"flag": [raw]}, "flag") is True
        for raw in ("false", "FALSE", "0"):
            assert parse_query_bool({"flag": [raw]}, "flag") is False

        with pytest.raises(InputValidationError):
            parse_query_bool({}, "flag")
        for raw in ("", "yes", "no", "on", "off", "2", " true", "true "):
            with pytest.raises(InputValidationError):
                parse_query_bool({"flag": [raw]}, "flag")

    def test_parse_query_enum(self):
        assert parse_query_enum({}, "quality", allowed=("low", "high", "auto"), default="high") == "high"
        assert parse_query_enum({"quality": ["HIGH"]}, "quality", allowed=("low", "high", "auto")) == "high"
        assert parse_query_enum(
            {"quality": ["high"]},
            "quality",
            allowed=("low", "high"),
            case_insensitive=False,
        ) == "high"

        with pytest.raises(InputValidationError):
            parse_query_enum({}, "quality", allowed=("low", "high"))
        for raw in ("", "ultra", " high", "high ", "HIGH"):
            params = {"quality": [raw]}
            with pytest.raises(InputValidationError):
                if raw == "HIGH":
                    parse_query_enum(params, "quality", allowed=("low", "high"), case_insensitive=False)
                else:
                    parse_query_enum(params, "quality", allowed=("low", "high"))
        with pytest.raises(InputValidationError):
            parse_query_enum({"quality": [123]}, "quality", allowed=("low", "high"))


class TestJsonHelpers:
    def test_parse_json_int(self):
        assert parse_json_int({}, "offset", default=0) == 0
        assert parse_json_int({"offset": 0}, "offset") == 0
        assert parse_json_int({"offset": 15}, "offset", min_value=0, max_value=100) == 15
        assert parse_json_int({"offset": 15}, "offset", default=0, min_value=0, max_value=100) == 15

        with pytest.raises(InputValidationError):
            parse_json_int({}, "offset")
        for value in (True, False, 1.0, 1.5, "1", None, [1], {"n": 1}):
            with pytest.raises(InputValidationError):
                parse_json_int({"offset": value}, "offset")
        with pytest.raises(InputValidationError):
            parse_json_int({"offset": -1}, "offset", min_value=0)
        with pytest.raises(InputValidationError):
            parse_json_int({"offset": 101}, "offset", max_value=100)

    def test_parse_json_str(self):
        assert parse_json_str({"id": "  abc  "}, "id") == "abc"
        assert parse_json_str({"action": "  PLAY "}, "action", lowercase=True) == "play"
        assert parse_json_str({}, "track_id", default=None) is None
        assert parse_json_str({"id": "abc"}, "id", min_length=2, max_length=3) == "abc"
        assert parse_json_str({"id": " abc "}, "id", strip=False, max_length=5) == " abc "

        with pytest.raises(InputValidationError):
            parse_json_str({}, "id")
        for value in (None, 123, True, ["abc"], {"id": "abc"}, "", "   "):
            with pytest.raises(InputValidationError):
                parse_json_str({"id": value}, "id")
        with pytest.raises(InputValidationError):
            parse_json_str({"id": "a"}, "id", min_length=2)
        with pytest.raises(InputValidationError):
            parse_json_str({"id": "abcd"}, "id", max_length=3)

    def test_parse_json_enum(self):
        allowed = ("stream", "skip")
        assert parse_json_enum({}, "action", allowed=allowed, default="stream") == "stream"
        assert parse_json_enum({"action": " SKIP "}, "action", allowed=allowed) == "skip"
        assert parse_json_enum(
            {"action": "stream"},
            "action",
            allowed=allowed,
            case_insensitive=False,
        ) == "stream"

        with pytest.raises(InputValidationError):
            parse_json_enum({}, "action", allowed=allowed)
        for value in (None, 123, True, "", "   ", "unknown", "SKIP"):
            params = {"action": value}
            with pytest.raises(InputValidationError):
                if value == "SKIP":
                    parse_json_enum(params, "action", allowed=allowed, case_insensitive=False)
                else:
                    parse_json_enum(params, "action", allowed=allowed)
