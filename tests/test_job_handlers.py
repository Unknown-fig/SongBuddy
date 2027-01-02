"""Unit tests for the built-in background job handlers."""

from __future__ import annotations

import base64
import io
import smtplib
import ssl

import pytest
import requests

import job_handlers
from job_queue import JobPermanentError


# ---------------------------------------------------------------------------
# playlist.import
# ---------------------------------------------------------------------------


def test_playlist_import_handler_calls_importer(monkeypatch):
    import importer

    calls = []

    def fake_import(url):
        calls.append(url)
        return {
            "source": "spotify",
            "title": "Queue Mix",
            "total_tracks": 1,
            "tracks": [{"id": "t1", "title": "Track One"}],
        }

    monkeypatch.setattr(importer, "import_playlist_by_url", fake_import)
    result = job_handlers.handle_playlist_import(
        {"url": "  https://open.spotify.com/playlist/abc123  "}, {}
    )
    assert calls == ["https://open.spotify.com/playlist/abc123"]
    assert result["source"] == "spotify"
    assert result["total_tracks"] == 1


@pytest.mark.parametrize(
    "payload",
    [
        {},
        {"url": None},
        {"url": ""},
        {"url": "   "},
        {"url": 123},
        {"url": "https://example.com/playlist/abc"},
        {"url": "http://127.0.0.1/playlist"},
        {"url": "javascript:alert(1)"},
        {"url": "https://open.spotify.com/" + "a" * 2100},
    ],
)
def test_playlist_import_handler_rejects_invalid_urls(monkeypatch, payload):
    import importer

    monkeypatch.setattr(
        importer,
        "import_playlist_by_url",
        lambda url: pytest.fail("importer must not be called for invalid URLs"),
    )
    with pytest.raises(JobPermanentError):
        job_handlers.handle_playlist_import(payload, {})


def test_playlist_import_handler_error_classification(monkeypatch):
    import importer

    def bad_url(url):
        raise ValueError("Unsupported playlist URL.")

    monkeypatch.setattr(importer, "import_playlist_by_url", bad_url)
    with pytest.raises(JobPermanentError, match="Unsupported playlist URL"):
        job_handlers.handle_playlist_import(
            {"url": "https://open.spotify.com/playlist/abc"}, {}
        )

    def network_error(url):
        raise RuntimeError("network temporarily unavailable")

    monkeypatch.setattr(importer, "import_playlist_by_url", network_error)
    with pytest.raises(RuntimeError, match="network temporarily unavailable"):
        job_handlers.handle_playlist_import(
            {"url": "https://open.spotify.com/playlist/abc"}, {}
        )

    monkeypatch.setattr(importer, "import_playlist_by_url", lambda url: ["not", "a", "dict"])
    with pytest.raises(RuntimeError, match="invalid result"):
        job_handlers.handle_playlist_import(
            {"url": "https://open.spotify.com/playlist/abc"}, {}
        )


# ---------------------------------------------------------------------------
# email.send
# ---------------------------------------------------------------------------


class FakeSMTP:
    instances = []
    response_error = None
    refused = None
    auth_error = None
    connection_error = None

    def __init__(self, host, port, timeout=None, context=None):
        if self.__class__.connection_error is not None:
            raise self.__class__.connection_error
        self.host = host
        self.port = port
        self.timeout = timeout
        self.context = context
        self.calls = []
        self.sent = []
        self.quit_called = False
        self.__class__.instances.append(self)

    def ehlo(self):
        self.calls.append("ehlo")

    def starttls(self, context=None):
        self.calls.append(("starttls", context))

    def login(self, username, password):
        self.calls.append(("login", username, password))
        if self.__class__.auth_error is not None:
            raise self.__class__.auth_error

    def send_message(self, message):
        self.calls.append("send_message")
        if self.__class__.response_error is not None:
            raise self.__class__.response_error
        if self.__class__.refused is not None:
            return self.__class__.refused
        self.sent.append(message)
        return {}

    def quit(self):
        self.quit_called = True


class FakeSMTPSSL(FakeSMTP):
    instances = []


@pytest.fixture
def smtp_env(monkeypatch):
    monkeypatch.setenv("SMTP_HOST", "smtp.example.test")
    monkeypatch.setenv("SMTP_PORT", "587")
    monkeypatch.setenv("SMTP_USERNAME", "mailer@example.test")
    monkeypatch.setenv("SMTP_PASSWORD", "smtp-password")
    monkeypatch.setenv("SMTP_FROM", "SongBuddy <mailer@example.test>")
    monkeypatch.setenv("SMTP_USE_TLS", "true")
    monkeypatch.setenv("SMTP_USE_SSL", "false")
    FakeSMTP.instances = []
    FakeSMTP.response_error = None
    FakeSMTP.refused = None
    FakeSMTP.auth_error = None
    FakeSMTP.connection_error = None
    FakeSMTPSSL.instances = []
    monkeypatch.setattr(smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(smtplib, "SMTP_SSL", FakeSMTPSSL)


def test_email_send_handler_sends_multipart_message(smtp_env):
    result = job_handlers.handle_email_send(
        {
            "to": [
                "Alice <alice@example.test>",
                "bob@example.test",
                "alice@example.test",
            ],
            "subject": "Your playlist is ready",
            "body": "Plain text body",
            "html": "<p>HTML body</p>",
            "reply_to": "support@example.test",
        },
        {},
    )

    assert result["sent"] is True
    assert result["recipients"] == ["Alice <alice@example.test>", "bob@example.test"]
    assert result["subject"] == "Your playlist is ready"
    assert result["message_id"].startswith("<") and result["message_id"].endswith(">")

    assert len(FakeSMTP.instances) == 1
    smtp = FakeSMTP.instances[0]
    assert (smtp.host, smtp.port, smtp.timeout) == ("smtp.example.test", 587, 20)
    assert smtp.calls[0] == "ehlo"
    assert smtp.calls[1][0] == "starttls" and isinstance(smtp.calls[1][1], ssl.SSLContext)
    assert smtp.calls[2] == "ehlo"
    assert smtp.calls[3] == ("login", "mailer@example.test", "smtp-password")
    assert smtp.calls[4] == "send_message"
    assert smtp.quit_called is True
    assert len(smtp.sent) == 1

    message = smtp.sent[0]
    assert message["From"] == "SongBuddy <mailer@example.test>"
    assert message["To"] == "Alice <alice@example.test>, bob@example.test"
    assert message["Subject"] == "Your playlist is ready"
    assert message["Reply-To"] == "support@example.test"
    assert message["Message-ID"] == result["message_id"]
    content_types = [part.get_content_type() for part in message.walk()]
    assert "text/plain" in content_types
    assert "text/html" in content_types
    plain_part = next(part for part in message.walk() if part.get_content_type() == "text/plain")
    html_part = next(part for part in message.walk() if part.get_content_type() == "text/html")
    assert plain_part.get_payload(decode=True).decode("utf-8").rstrip("\n") == "Plain text body"
    assert html_part.get_payload(decode=True).decode("utf-8").rstrip("\n") == "<p>HTML body</p>"


def test_email_send_handler_uses_implicit_ssl_and_html_only(smtp_env, monkeypatch):
    monkeypatch.setenv("SMTP_PORT", "465")
    monkeypatch.setenv("SMTP_USE_TLS", "false")
    monkeypatch.setenv("SMTP_USE_SSL", "true")
    monkeypatch.delenv("SMTP_USERNAME", raising=False)
    monkeypatch.delenv("SMTP_PASSWORD", raising=False)
    monkeypatch.setenv("SMTP_FROM", "mailer@example.test")
    monkeypatch.setattr(smtplib, "SMTP_SSL", FakeSMTPSSL)

    result = job_handlers.handle_email_send(
        {
            "to": "carol@example.test, dave@example.test",
            "subject": "HTML only",
            "html": "<strong>Hello</strong>",
        },
        {},
    )

    assert result["sent"] is True
    assert result["recipients"] == ["carol@example.test", "dave@example.test"]
    assert len(FakeSMTP.instances) == 0
    assert len(FakeSMTPSSL.instances) == 1
    smtp = FakeSMTPSSL.instances[0]
    assert (smtp.host, smtp.port) == ("smtp.example.test", 465)
    assert isinstance(smtp.context, ssl.SSLContext)
    assert smtp.calls == ["send_message"]
    assert smtp.quit_called is True
    message = smtp.sent[0]
    assert message.get_content_type() == "text/html"
    assert "<strong>Hello</strong>" in message.get_payload(decode=True).decode("utf-8")


def test_email_send_handler_validates_payload_before_sending(smtp_env):
    valid = {"to": "alice@example.test", "subject": "Hello", "body": "Body text"}
    invalid_payloads = [
        {},
        {**valid, "to": None},
        {**valid, "to": ""},
        {**valid, "to": []},
        {**valid, "to": "not-an-email"},
        {**valid, "to": "alice@example.test\r\nBcc: evil@example.test"},
        {**valid, "to": [f"user{i}@example.test" for i in range(21)]},
        {k: v for k, v in valid.items() if k != "subject"},
        {**valid, "subject": "   "},
        {**valid, "subject": "Hello\nBcc: evil@example.test"},
        {**valid, "subject": 42},
        {k: v for k, v in valid.items() if k != "body"},
        {**valid, "body": ""},
        {**valid, "body": 123},
        {**valid, "body": "x" * (job_handlers.EMAIL_MAX_BODY_LENGTH + 1)},
        {**valid, "html": 123},
        {**valid, "html": "", "body": ""},
        {**valid, "reply_to": "not-an-email"},
        {**valid, "reply_to": "reply@example.test\r\nX: y"},
    ]
    for payload in invalid_payloads:
        with pytest.raises(JobPermanentError):
            job_handlers.handle_email_send(payload, {})
    assert FakeSMTP.instances == []


def test_email_send_handler_requires_smtp_configuration(monkeypatch):
    for name in (
        "SMTP_HOST",
        "SMTP_PORT",
        "SMTP_USERNAME",
        "SMTP_PASSWORD",
        "SMTP_FROM",
        "SMTP_USE_TLS",
        "SMTP_USE_SSL",
    ):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(
        smtplib, "SMTP", lambda *args, **kwargs: pytest.fail("SMTP must not be contacted")
    )
    payload = {"to": "alice@example.test", "subject": "Hello", "body": "Body text"}
    with pytest.raises(RuntimeError, match="SMTP is not configured"):
        job_handlers.handle_email_send(payload, {})

    monkeypatch.setenv("SMTP_HOST", "smtp.example.test")
    monkeypatch.setenv("SMTP_FROM", "mailer@example.test")
    monkeypatch.setenv("SMTP_PORT", "not-a-port")
    with pytest.raises(RuntimeError, match="SMTP_PORT"):
        job_handlers.handle_email_send(payload, {})


def test_email_send_handler_classifies_smtp_errors(smtp_env):
    payload = {"to": "alice@example.test", "subject": "Hello", "body": "Body text"}

    FakeSMTP.auth_error = smtplib.SMTPAuthenticationError(535, b"bad credentials")
    with pytest.raises(JobPermanentError, match="authentication failed"):
        job_handlers.handle_email_send(payload, {})
    assert FakeSMTP.instances[-1].quit_called is True
    FakeSMTP.auth_error = None

    FakeSMTP.refused = {"alice@example.test": (550, b"mailbox unavailable")}
    with pytest.raises(JobPermanentError, match="refused one or more recipients"):
        job_handlers.handle_email_send(payload, {})
    FakeSMTP.refused = None

    FakeSMTP.response_error = smtplib.SMTPResponseException(554, b"rejected")
    with pytest.raises(JobPermanentError, match="rejected the message"):
        job_handlers.handle_email_send(payload, {})
    FakeSMTP.response_error = None

    FakeSMTP.response_error = smtplib.SMTPResponseException(421, b"try later")
    with pytest.raises(RuntimeError, match="SMTP delivery failed"):
        job_handlers.handle_email_send(payload, {})
    FakeSMTP.response_error = None

    FakeSMTP.connection_error = OSError("connection refused")
    with pytest.raises(RuntimeError, match="connection refused"):
        job_handlers.handle_email_send(payload, {})
    FakeSMTP.connection_error = None


def test_email_send_handler_rejects_invalid_smtp_from(smtp_env, monkeypatch):
    monkeypatch.setenv("SMTP_FROM", "not-an-email")
    payload = {"to": "alice@example.test", "subject": "Hello", "body": "Body text"}
    with pytest.raises(JobPermanentError, match="valid email address"):
        job_handlers.handle_email_send(payload, {})


# ---------------------------------------------------------------------------
# pdf.parse
# ---------------------------------------------------------------------------


def _build_pdf(pages):
    """Builds a tiny valid PDF with Helvetica text, one content stream per page."""
    page_count = len(pages)
    kids = " ".join(f"{3 + index} 0 R" for index in range(page_count))
    font_obj_num = 3 + page_count
    contents_start = font_obj_num + 1
    objects = [
        (1, "<< /Type /Catalog /Pages 2 0 R >>"),
        (2, f"<< /Type /Pages /Kids [{kids}] /Count {page_count} >>"),
    ]
    for index in range(page_count):
        objects.append((
            3 + index,
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
            f"/Resources << /Font << /F1 {font_obj_num} 0 R >> >> "
            f"/Contents {contents_start + index} 0 R >>",
        ))
    objects.append((font_obj_num, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"))
    for index, text in enumerate(pages):
        escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        stream = f"BT /F1 12 Tf 72 720 Td ({escaped}) Tj ET".encode("latin-1")
        objects.append((
            contents_start + index,
            b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n"
            + stream + b"\nendstream",
        ))
    objects.sort(key=lambda item: item[0])

    output = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = {}
    for number, body in objects:
        offsets[number] = len(output)
        output += f"{number} 0 obj\n".encode("ascii")
        output += body if isinstance(body, bytes) else body.encode("latin-1")
        output += b"\nendobj\n"
    xref_offset = len(output)
    size = max(offsets) + 1
    output += f"xref\n0 {size}\n".encode("ascii")
    output += b"0000000000 65535 f \n"
    for number in range(1, size):
        output += f"{offsets[number]:010d} 00000 n \n".encode("ascii")
    output += (
        f"trailer\n<< /Size {size} /Root 1 0 R >>\n"
        f"startxref\n{xref_offset}\n%%EOF\n"
    ).encode("ascii")
    return bytes(output)


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _encrypted_blank_pdf(password: str) -> bytes:
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.encrypt(password)
    buffer = io.BytesIO()
    writer.write(buffer)
    return buffer.getvalue()


def test_pdf_parse_handler_extracts_text():
    encoded = _b64(_build_pdf(["Hello Queue", "Second Page"]))
    result = job_handlers.handle_pdf_parse({"pdf_base64": encoded}, {})
    assert result == {
        "pages": 2,
        "extracted_pages": 2,
        "text": "Hello Queue\n\nSecond Page",
        "truncated": False,
    }
    # Whitespace inside base64 input is ignored.
    wrapped = "\n".join(encoded[i:i + 40] for i in range(0, len(encoded), 40))
    assert job_handlers.handle_pdf_parse({"pdf_base64": wrapped}, {})["text"] == result["text"]


def test_pdf_parse_handler_honors_page_and_character_limits():
    pdf = _build_pdf(["Hello Queue", "Second Page"])
    encoded = _b64(pdf)

    limited_pages = job_handlers.handle_pdf_parse(
        {"pdf_base64": encoded, "max_pages": 1}, {}
    )
    assert limited_pages == {
        "pages": 2,
        "extracted_pages": 1,
        "text": "Hello Queue",
        "truncated": True,
    }

    limited_chars = job_handlers.handle_pdf_parse(
        {"pdf_base64": encoded, "max_chars": 5}, {}
    )
    assert limited_chars == {
        "pages": 2,
        "extracted_pages": 1,
        "text": "Hello",
        "truncated": True,
    }

    exact_chars = job_handlers.handle_pdf_parse(
        {"pdf_base64": encoded, "max_chars": len("Hello Queue")}, {}
    )
    assert exact_chars["text"] == "Hello Queue"
    assert exact_chars["truncated"] is True


def test_pdf_parse_handler_rejects_invalid_documents_and_payloads(monkeypatch):
    invalid_payloads = [
        {},
        {"pdf_base64": None},
        {"pdf_base64": ""},
        {"pdf_base64": 123},
        {"pdf_base64": "!!!not-base64!!!"},
        {"pdf_base64": _b64(b"this is not a pdf")},
        {"pdf_base64": _b64(b"")},
        {"pdf_base64": _b64(_build_pdf(["x"])), "max_pages": 0},
        {"pdf_base64": _b64(_build_pdf(["x"])), "max_pages": True},
        {"pdf_base64": _b64(_build_pdf(["x"])), "max_chars": 0},
        {"pdf_base64": _b64(_build_pdf(["x"])), "max_chars": "10"},
        {"pdf_base64": _b64(_build_pdf(["x"])), "password": 123},
    ]
    for payload in invalid_payloads:
        with pytest.raises(JobPermanentError):
            job_handlers.handle_pdf_parse(payload, {})

    monkeypatch.setattr(job_handlers, "PDF_MAX_BYTES", 10)
    with pytest.raises(JobPermanentError, match="exceeds maximum size"):
        job_handlers.handle_pdf_parse({"pdf_base64": _b64(b"x" * 20)}, {})


def test_pdf_parse_handler_handles_encrypted_pdfs():
    png_payload = _b64(_encrypted_blank_pdf("secret-pw"))
    with pytest.raises(JobPermanentError, match="password is required"):
        job_handlers.handle_pdf_parse({"pdf_base64": png_payload}, {})
    with pytest.raises(JobPermanentError, match="password is incorrect"):
        job_handlers.handle_pdf_parse({"pdf_base64": png_payload, "password": "wrong"}, {})
    result = job_handlers.handle_pdf_parse(
        {"pdf_base64": png_payload, "password": "secret-pw"}, {}
    )
    assert result["pages"] == 1
    assert result["extracted_pages"] == 1
    assert result["text"] == ""
    assert result["truncated"] is False


# ---------------------------------------------------------------------------
# ai.generate
# ---------------------------------------------------------------------------


class FakeAIResponse:
    def __init__(self, status_code=200, payload=None, json_error=None, text=""):
        self.status_code = status_code
        self._payload = payload
        self._json_error = json_error
        self.text = text

    def json(self):
        if self._json_error is not None:
            raise self._json_error
        return self._payload


@pytest.fixture
def ai_env(monkeypatch):
    monkeypatch.setenv("AI_API_KEY", "test-ai-key")
    monkeypatch.setenv("AI_API_BASE_URL", "https://llm.example.test/v1/")
    monkeypatch.setenv("AI_MODEL", "configured-model")
    monkeypatch.setenv("AI_TIMEOUT_SECONDS", "12")


def test_ai_generate_handler_builds_request_and_returns_result(ai_env, monkeypatch):
    calls = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append({"url": url, "headers": headers, "json": json, "timeout": timeout})
        return FakeAIResponse(
            status_code=200,
            payload={
                "model": "configured-model-2026",
                "choices": [{"message": {"content": "{\"ok\":true}"}, "finish_reason": "stop"}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
            },
        )

    monkeypatch.setattr(job_handlers.requests, "post", fake_post)
    result = job_handlers.handle_ai_generate(
        {
            "system": "You are a helpful music assistant.",
            "prompt": "Say hello",
            "max_tokens": 128,
            "temperature": 0.4,
            "json_mode": True,
        },
        {},
    )

    assert result == {
        "text": "{\"ok\":true}",
        "model": "configured-model-2026",
        "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        "finish_reason": "stop",
    }
    assert calls == [
        {
            "url": "https://llm.example.test/v1/chat/completions",
            "headers": {
                "Authorization": "Bearer test-ai-key",
                "Content-Type": "application/json",
            },
            "json": {
                "model": "configured-model",
                "messages": [
                    {"role": "system", "content": "You are a helpful music assistant."},
                    {"role": "user", "content": "Say hello"},
                ],
                "max_tokens": 128,
                "temperature": 0.4,
                "response_format": {"type": "json_object"},
            },
            "timeout": 12.0,
        }
    ]


def test_ai_generate_handler_accepts_messages_and_override_model(ai_env, monkeypatch):
    captured = {}

    def fake_post(url, headers=None, json=None, timeout=None):
        captured.update({"url": url, "json": json})
        return FakeAIResponse(
            status_code=200,
            payload={
                "choices": [{"text": "Legacy completion", "finish_reason": "stop"}],
            },
        )

    monkeypatch.setattr(job_handlers.requests, "post", fake_post)
    result = job_handlers.handle_ai_generate(
        {
            "messages": [
                {"role": "system", "content": "Be brief."},
                {"role": "assistant", "content": "Hi!"},
                {"role": "user", "content": "Continue."},
            ],
            "model": "override-model",
        },
        {},
    )
    assert result["text"] == "Legacy completion"
    assert result["model"] == "override-model"
    assert captured["json"]["model"] == "override-model"
    assert captured["json"]["messages"][0] == {"role": "system", "content": "Be brief."}
    assert "max_tokens" not in captured["json"]
    assert "temperature" not in captured["json"]
    assert "response_format" not in captured["json"]


def test_ai_generate_handler_validates_payload_before_network(ai_env, monkeypatch):
    monkeypatch.setattr(
        job_handlers.requests, "post", lambda *a, **k: pytest.fail("provider must not be called")
    )
    invalid_payloads = [
        {},
        {"prompt": ""},
        {"prompt": 123},
        {"prompt": "x" * (job_handlers.AI_MAX_PROMPT_CHARS + 1)},
        {"prompt": "ok", "system": 123},
        {"prompt": "ok", "max_tokens": 0},
        {"prompt": "ok", "max_tokens": True},
        {"prompt": "ok", "max_tokens": "64"},
        {"prompt": "ok", "max_tokens": job_handlers.AI_MAX_TOKENS_LIMIT + 1},
        {"prompt": "ok", "temperature": -0.1},
        {"prompt": "ok", "temperature": 2.1},
        {"prompt": "ok", "temperature": True},
        {"prompt": "ok", "json_mode": "yes"},
        {"prompt": "ok", "model": ""},
        {"prompt": "ok", "model": "m" * 121},
        {"prompt": "ok", "model": 123},
        {"messages": []},
        {"messages": "not-a-list"},
        {"messages": [{"role": "tool", "content": "x"}]},
        {"messages": [{"role": "user", "content": "   "}]},
        {"messages": [{"role": "user", "content": 123}]},
        {"messages": [{"role": "user", "content": "x"}] * (job_handlers.AI_MAX_MESSAGES + 1)},
        {"messages": ["not-an-object"]},
        {"messages": [{"role": "user", "content": "x" * (job_handlers.AI_MAX_MESSAGE_CHARS + 1)}]},
    ]
    for payload in invalid_payloads:
        with pytest.raises(JobPermanentError):
            job_handlers.handle_ai_generate(payload, {})


def test_ai_generate_handler_requires_configuration(monkeypatch):
    monkeypatch.delenv("AI_API_KEY", raising=False)
    monkeypatch.delenv("AI_API_BASE_URL", raising=False)
    monkeypatch.delenv("AI_MODEL", raising=False)
    monkeypatch.delenv("AI_TIMEOUT_SECONDS", raising=False)
    monkeypatch.setattr(
        job_handlers.requests, "post", lambda *a, **k: pytest.fail("provider must not be called")
    )
    with pytest.raises(RuntimeError, match="AI_API_KEY is not configured"):
        job_handlers.handle_ai_generate({"prompt": "hello"}, {})

    monkeypatch.setenv("AI_API_KEY", "key")
    monkeypatch.setenv("AI_API_BASE_URL", "ftp://invalid.example")
    with pytest.raises(RuntimeError, match="http\\(s\\) URL"):
        job_handlers.handle_ai_generate({"prompt": "hello"}, {})

    monkeypatch.setenv("AI_API_BASE_URL", "https://llm.example.test/v1")
    monkeypatch.setenv("AI_TIMEOUT_SECONDS", "0")
    with pytest.raises(RuntimeError, match="AI_TIMEOUT_SECONDS"):
        job_handlers.handle_ai_generate({"prompt": "hello"}, {})


@pytest.mark.parametrize(
    "status,payload,json_error,text,expected_exc,message_fragment",
    [
        (
            400,
            {"error": {"message": "bad request detail"}},
            None,
            "",
            JobPermanentError,
            "HTTP 400): bad request detail",
        ),
        (401, {"error": "invalid api key"}, None, "", JobPermanentError, "HTTP 401"),
        (404, None, None, "not found body", JobPermanentError, "not found body"),
        (408, {"error": "timeout"}, None, "", RuntimeError, "HTTP 408"),
        (409, {"error": "conflict"}, None, "", RuntimeError, "HTTP 409"),
        (425, {"error": "too early"}, None, "", RuntimeError, "HTTP 425"),
        (429, {"error": "rate limited"}, None, "", RuntimeError, "HTTP 429"),
        (500, {"error": "server error"}, None, "", RuntimeError, "HTTP 500"),
        (200, {"choices": []}, None, "", RuntimeError, "no choices"),
        (200, {"choices": [{"message": {"content": "   "}}]}, None, "", RuntimeError, "empty response"),
        (200, None, ValueError("bad json"), "", RuntimeError, "invalid JSON"),
    ],
)
def test_ai_generate_handler_classifies_provider_responses(
    ai_env, monkeypatch, status, payload, json_error, text, expected_exc, message_fragment
):
    monkeypatch.setattr(
        job_handlers.requests,
        "post",
        lambda *a, **k: FakeAIResponse(
            status_code=status, payload=payload, json_error=json_error, text=text
        ),
    )
    with pytest.raises(expected_exc) as exc_info:
        job_handlers.handle_ai_generate({"prompt": "hello"}, {})
    assert message_fragment in str(exc_info.value)


def test_ai_generate_handler_wraps_request_exceptions(ai_env, monkeypatch):
    def offline(*args, **kwargs):
        raise requests.ConnectionError("network offline")

    monkeypatch.setattr(job_handlers.requests, "post", offline)
    with pytest.raises(RuntimeError, match="AI provider request failed"):
        job_handlers.handle_ai_generate({"prompt": "hello"}, {})


def test_builtin_handlers_registry():
    handlers = job_handlers.get_builtin_handlers()
    assert set(handlers) == {"playlist.import", "email.send", "pdf.parse", "ai.generate"}
    assert all(callable(handler) for handler in handlers.values())
    assert handlers["playlist.import"] is job_handlers.handle_playlist_import
    assert handlers["email.send"] is job_handlers.handle_email_send
    assert handlers["pdf.parse"] is job_handlers.handle_pdf_parse
    assert handlers["ai.generate"] is job_handlers.handle_ai_generate
