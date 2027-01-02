"""Built-in background job handlers for SongBuddy.

Handlers receive ``(payload, context)`` and return a JSON-serializable result
(ideally a dict). Raise ``JobPermanentError`` for failures that cannot succeed
on retry (invalid payload, bad credentials, malformed documents). Any other
exception is treated as transient and retried with exponential backoff.
"""

from __future__ import annotations

import base64
import binascii
import email.utils
import io
import logging
import os
import re
import smtplib
import ssl
from email.message import EmailMessage
from typing import Any, Dict, List, Optional

import requests

from job_queue import JobPermanentError

logger = logging.getLogger("songbuddy.job_handlers")

EMAIL_MAX_RECIPIENTS = 20
EMAIL_MAX_SUBJECT_LENGTH = 500
EMAIL_MAX_BODY_LENGTH = 200_000
EMAIL_ADDRESS_PATTERN = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@"
    r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?"
    r"(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$"
)
PDF_MAX_BYTES = 10 * 1024 * 1024
PDF_MAX_PAGES_HARD_LIMIT = 500
PDF_MAX_CHARS_HARD_LIMIT = 500_000
PDF_DEFAULT_MAX_CHARS = 100_000
AI_MAX_MESSAGES = 50
AI_MAX_MESSAGE_CHARS = 100_000
AI_MAX_TOTAL_CHARS = 200_000
AI_MAX_PROMPT_CHARS = 20_000
AI_MAX_TOKENS_LIMIT = 8192
AI_DEFAULT_BASE_URL = "https://api.openai.com/v1"
AI_DEFAULT_MODEL = "gpt-4o-mini"


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _env_truthy(value: Optional[str], default: bool) -> bool:
    raw = (value or "").strip().lower()
    if not raw:
        return default
    return raw in ("1", "true", "yes", "on")


# ---------------------------------------------------------------------------
# playlist.import
# ---------------------------------------------------------------------------


def handle_playlist_import(payload: Dict[str, Any], context: Dict[str, Any]) -> Dict[str, Any]:
    from importer import import_playlist_by_url, is_safe_import_url

    url = payload.get("url")
    if not isinstance(url, str) or not url.strip():
        raise JobPermanentError("Missing playlist URL parameter.")
    normalized = url.strip()
    if len(normalized) > 2048 or not is_safe_import_url(normalized):
        raise JobPermanentError("Unsupported playlist URL.")
    try:
        imported = import_playlist_by_url(normalized)
    except ValueError as exc:
        raise JobPermanentError(str(exc) or "Unsupported playlist URL.") from exc
    if not isinstance(imported, dict):
        raise RuntimeError("Playlist importer returned an invalid result.")
    return imported


# ---------------------------------------------------------------------------
# email.send
# ---------------------------------------------------------------------------


def _validate_header_text(value: Any, field: str, max_length: int, required: bool = True) -> str:
    if value is None and not required:
        return ""
    if not isinstance(value, str):
        raise JobPermanentError(f"{field} must be a string.")
    if any(ch in value for ch in ("\r", "\n", "\x00")):
        raise JobPermanentError(f"{field} must not contain line breaks.")
    stripped = value.strip()
    if required and not stripped:
        raise JobPermanentError(f"{field} is required.")
    if len(stripped) > max_length:
        raise JobPermanentError(f"{field} exceeds maximum length.")
    return stripped


def _normalize_email_address(value: Any, field: str) -> str:
    text = _validate_header_text(value, field, 320)
    display_name, address = email.utils.parseaddr(text)
    if not address or len(address) > 254 or not EMAIL_ADDRESS_PATTERN.fullmatch(address):
        raise JobPermanentError(f"{field} is not a valid email address.")
    if display_name:
        if any(ch in display_name for ch in ("\r", "\n", "\x00")):
            raise JobPermanentError(f"{field} must not contain line breaks.")
        return email.utils.formataddr((display_name, address))
    return address


def _normalize_recipients(raw_to: Any) -> List[str]:
    if isinstance(raw_to, str):
        candidates: List[Any] = [part for part in raw_to.split(",")] if "," in raw_to else [raw_to]
    elif isinstance(raw_to, list):
        candidates = raw_to
    else:
        raise JobPermanentError("to must be an email address or a list of addresses.")
    if not candidates:
        raise JobPermanentError("to is required.")
    if len(candidates) > EMAIL_MAX_RECIPIENTS:
        raise JobPermanentError("Too many recipients.")
    recipients: List[str] = []
    seen_addresses = set()
    for candidate in candidates:
        normalized = _normalize_email_address(candidate, "to")
        address = (email.utils.parseaddr(normalized)[1] or normalized).lower()
        if address not in seen_addresses:
            seen_addresses.add(address)
            recipients.append(normalized)
    if not recipients:
        raise JobPermanentError("to is required.")
    return recipients


def _smtp_settings() -> Dict[str, Any]:
    host = (os.getenv("SMTP_HOST") or "").strip()
    from_header = (os.getenv("SMTP_FROM") or "").strip()
    username = (os.getenv("SMTP_USERNAME") or "").strip()
    password = os.getenv("SMTP_PASSWORD") or ""
    if not host or not (from_header or username):
        raise RuntimeError("SMTP is not configured (set SMTP_HOST and SMTP_FROM).")
    raw_port = (os.getenv("SMTP_PORT") or "587").strip()
    try:
        port = int(raw_port)
    except ValueError as exc:
        raise RuntimeError("SMTP_PORT is not a valid port number.") from exc
    if not 1 <= port <= 65535:
        raise RuntimeError("SMTP_PORT is out of range.")
    return {
        "host": host,
        "port": port,
        "from": from_header or username,
        "username": username,
        "password": password,
        "use_tls": _env_truthy(os.getenv("SMTP_USE_TLS"), True),
        "use_ssl": _env_truthy(os.getenv("SMTP_USE_SSL"), False),
    }


def handle_email_send(payload: Dict[str, Any], context: Dict[str, Any]) -> Dict[str, Any]:
    recipients = _normalize_recipients(payload.get("to"))
    subject = _validate_header_text(payload.get("subject"), "subject", EMAIL_MAX_SUBJECT_LENGTH)
    body = payload.get("body")
    html = payload.get("html")
    if body is None and html is None:
        raise JobPermanentError("body is required.")
    if body is not None:
        if not isinstance(body, str):
            raise JobPermanentError("body must be a string.")
        if len(body) > EMAIL_MAX_BODY_LENGTH:
            raise JobPermanentError("body exceeds maximum length.")
    if html is not None:
        if not isinstance(html, str):
            raise JobPermanentError("html must be a string.")
        if len(html) > EMAIL_MAX_BODY_LENGTH:
            raise JobPermanentError("html exceeds maximum length.")
    if not (body or "").strip() and not (html or "").strip():
        raise JobPermanentError("Email body must not be empty.")
    reply_to = None
    if payload.get("reply_to") is not None:
        reply_to = _normalize_email_address(payload.get("reply_to"), "reply_to")

    settings = _smtp_settings()
    from_addr = email.utils.parseaddr(settings["from"])[1] or settings["from"]
    sender = _normalize_email_address(settings["from"], "SMTP_FROM")
    if not from_addr:
        raise RuntimeError("SMTP_FROM is not a valid email address.")

    message = EmailMessage()
    message["From"] = sender
    message["To"] = ", ".join(recipients)
    message["Subject"] = subject
    message["Date"] = email.utils.formatdate(localtime=False)
    message["Message-ID"] = email.utils.make_msgid(domain=from_addr.split("@")[-1])
    if reply_to:
        message["Reply-To"] = reply_to
    if body:
        message.set_content(body)
    if html:
        if body:
            message.add_alternative(html, subtype="html")
        else:
            message.set_content(html, subtype="html")

    client = None
    try:
        if settings["use_ssl"]:
            client = smtplib.SMTP_SSL(
                settings["host"],
                settings["port"],
                timeout=20,
                context=ssl.create_default_context(),
            )
        else:
            client = smtplib.SMTP(settings["host"], settings["port"], timeout=20)
            if settings["use_tls"]:
                client.ehlo()
                client.starttls(context=ssl.create_default_context())
                client.ehlo()
        if settings["username"]:
            client.login(settings["username"], settings["password"])
        refused = client.send_message(message)
        if refused:
            raise smtplib.SMTPRecipientsRefused(refused)
    except JobPermanentError:
        raise
    except smtplib.SMTPAuthenticationError as exc:
        raise JobPermanentError(f"SMTP authentication failed (code {exc.smtp_code}).") from exc
    except smtplib.SMTPRecipientsRefused as exc:
        raise JobPermanentError("SMTP server refused one or more recipients.") from exc
    except smtplib.SMTPResponseException as exc:
        if 500 <= int(exc.smtp_code or 0) < 600:
            raise JobPermanentError(f"SMTP server rejected the message (code {exc.smtp_code}).") from exc
        raise RuntimeError(f"SMTP delivery failed (code {exc.smtp_code}).") from exc
    except (smtplib.SMTPException, OSError) as exc:
        raise RuntimeError(f"SMTP delivery failed: {exc}") from exc
    finally:
        if client is not None:
            try:
                client.quit()
            except Exception:
                pass

    return {
        "sent": True,
        "recipients": recipients,
        "subject": subject,
        "message_id": str(message["Message-ID"]),
    }


# ---------------------------------------------------------------------------
# pdf.parse
# ---------------------------------------------------------------------------


def handle_pdf_parse(payload: Dict[str, Any], context: Dict[str, Any]) -> Dict[str, Any]:
    raw_b64 = payload.get("pdf_base64")
    if not isinstance(raw_b64, str) or not raw_b64.strip():
        raise JobPermanentError("pdf_base64 is required.")
    compact = "".join(raw_b64.split())
    try:
        raw_bytes = base64.b64decode(compact, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise JobPermanentError("pdf_base64 is not valid base64.") from exc
    if not raw_bytes:
        raise JobPermanentError("PDF payload is empty.")
    if len(raw_bytes) > PDF_MAX_BYTES:
        raise JobPermanentError("PDF payload exceeds maximum size.")

    max_pages_raw = payload.get("max_pages")
    if max_pages_raw is not None:
        if not _is_int(max_pages_raw) or not 1 <= max_pages_raw <= PDF_MAX_PAGES_HARD_LIMIT:
            raise JobPermanentError(f"max_pages must be an integer between 1 and {PDF_MAX_PAGES_HARD_LIMIT}.")
        max_pages = int(max_pages_raw)
    else:
        max_pages = PDF_MAX_PAGES_HARD_LIMIT

    max_chars_raw = payload.get("max_chars", PDF_DEFAULT_MAX_CHARS)
    if not _is_int(max_chars_raw) or not 1 <= max_chars_raw <= PDF_MAX_CHARS_HARD_LIMIT:
        raise JobPermanentError(f"max_chars must be an integer between 1 and {PDF_MAX_CHARS_HARD_LIMIT}.")
    max_chars = int(max_chars_raw)

    password = payload.get("password")
    if password is not None:
        if not isinstance(password, str) or len(password) > 256:
            raise JobPermanentError("password must be a string of at most 256 characters.")
    elif not isinstance(password, str):
        password = None

    try:
        from pypdf import PdfReader
    except ImportError as exc:
        raise JobPermanentError("PDF parsing is unavailable (pypdf is not installed).") from exc

    try:
        reader = PdfReader(io.BytesIO(raw_bytes))
        if reader.is_encrypted:
            if not password:
                raise JobPermanentError("PDF is encrypted; a password is required.")
            try:
                decrypted = reader.decrypt(password)
            except Exception as exc:
                raise JobPermanentError("PDF password is incorrect.") from exc
            if not decrypted:
                raise JobPermanentError("PDF password is incorrect.")
        total_pages = len(reader.pages)
        page_limit = min(total_pages, max_pages)
        chunks: List[str] = []
        extracted_pages = 0
        char_count = 0
        truncated = False
        for index in range(page_limit):
            try:
                page_text = reader.pages[index].extract_text() or ""
            except Exception as exc:
                raise JobPermanentError(f"Failed to parse PDF page {index + 1}: {exc}") from exc
            chunk = page_text.strip()
            if chunk:
                separator = "\n\n" if chunks else ""
                remaining = max_chars - char_count
                if remaining <= 0:
                    truncated = True
                    break
                addition = separator + chunk
                if len(addition) > remaining:
                    chunks.append(addition[:remaining])
                    char_count = max_chars
                    truncated = True
                    extracted_pages += 1
                    break
                chunks.append(addition)
                char_count += len(addition)
            extracted_pages += 1
        if page_limit < total_pages:
            truncated = True
    except JobPermanentError:
        raise
    except Exception as exc:
        raise JobPermanentError(f"Invalid PDF document: {exc}") from exc

    return {
        "pages": total_pages,
        "extracted_pages": extracted_pages,
        "text": "".join(chunks),
        "truncated": truncated,
    }


# ---------------------------------------------------------------------------
# ai.generate
# ---------------------------------------------------------------------------


def _build_ai_messages(payload: Dict[str, Any]) -> List[Dict[str, str]]:
    messages_raw = payload.get("messages")
    if messages_raw is not None:
        if not isinstance(messages_raw, list) or not 1 <= len(messages_raw) <= AI_MAX_MESSAGES:
            raise JobPermanentError(f"messages must be a list of 1 to {AI_MAX_MESSAGES} messages.")
        normalized: List[Dict[str, str]] = []
        total_chars = 0
        for index, item in enumerate(messages_raw):
            if not isinstance(item, dict):
                raise JobPermanentError(f"messages[{index}] must be an object.")
            role = item.get("role")
            content = item.get("content")
            if role not in ("system", "user", "assistant"):
                raise JobPermanentError(f"messages[{index}].role must be system, user, or assistant.")
            if not isinstance(content, str) or not content.strip():
                raise JobPermanentError(f"messages[{index}].content must be a non-empty string.")
            if len(content) > AI_MAX_MESSAGE_CHARS:
                raise JobPermanentError(f"messages[{index}].content exceeds maximum length.")
            total_chars += len(content)
            normalized.append({"role": role, "content": content})
        if total_chars > AI_MAX_TOTAL_CHARS:
            raise JobPermanentError("Combined message content exceeds maximum length.")
        return normalized

    prompt = payload.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        raise JobPermanentError("prompt must be a non-empty string.")
    if len(prompt) > AI_MAX_PROMPT_CHARS:
        raise JobPermanentError("prompt exceeds maximum length.")
    normalized = []
    system = payload.get("system")
    if system is not None:
        if not isinstance(system, str) or len(system) > AI_MAX_PROMPT_CHARS:
            raise JobPermanentError("system must be a string within the maximum length.")
        if system.strip():
            normalized.append({"role": "system", "content": system})
    normalized.append({"role": "user", "content": prompt})
    return normalized


def _extract_provider_error(response: Any) -> str:
    try:
        data = response.json()
    except Exception:
        data = None
    if isinstance(data, dict):
        error = data.get("error")
        if isinstance(error, dict):
            message = error.get("message")
            if isinstance(message, str) and message.strip():
                return message.strip()[:300]
        elif isinstance(error, str) and error.strip():
            return error.strip()[:300]
        message = data.get("message")
        if isinstance(message, str) and message.strip():
            return message.strip()[:300]
    text = getattr(response, "text", "") or ""
    return str(text).strip()[:300]


def handle_ai_generate(payload: Dict[str, Any], context: Dict[str, Any]) -> Dict[str, Any]:
    messages = _build_ai_messages(payload)

    max_tokens = payload.get("max_tokens")
    if max_tokens is not None:
        if not _is_int(max_tokens) or not 1 <= max_tokens <= AI_MAX_TOKENS_LIMIT:
            raise JobPermanentError(f"max_tokens must be an integer between 1 and {AI_MAX_TOKENS_LIMIT}.")

    temperature = payload.get("temperature")
    if temperature is not None:
        if not _is_number(temperature) or not 0 <= float(temperature) <= 2:
            raise JobPermanentError("temperature must be a number between 0 and 2.")

    json_mode = payload.get("json_mode", False)
    if not isinstance(json_mode, bool):
        raise JobPermanentError("json_mode must be a boolean.")

    model = payload.get("model")
    if model is not None:
        if not isinstance(model, str) or not model.strip() or len(model.strip()) > 120:
            raise JobPermanentError("model must be a non-empty string of at most 120 characters.")
        model = model.strip()
    else:
        model = (os.getenv("AI_MODEL") or AI_DEFAULT_MODEL).strip() or AI_DEFAULT_MODEL

    api_key = (os.getenv("AI_API_KEY") or "").strip()
    if not api_key:
        raise RuntimeError("AI_API_KEY is not configured.")
    base_url = (os.getenv("AI_API_BASE_URL") or AI_DEFAULT_BASE_URL).strip().rstrip("/")
    if not base_url.startswith(("http://", "https://")):
        raise RuntimeError("AI_API_BASE_URL must be an http(s) URL.")

    raw_timeout = (os.getenv("AI_TIMEOUT_SECONDS") or "30").strip()
    try:
        timeout = float(raw_timeout)
    except ValueError as exc:
        raise RuntimeError("AI_TIMEOUT_SECONDS is not a valid number.") from exc
    if not 1 <= timeout <= 120:
        raise RuntimeError("AI_TIMEOUT_SECONDS must be between 1 and 120.")

    request_payload: Dict[str, Any] = {"model": model, "messages": messages}
    if max_tokens is not None:
        request_payload["max_tokens"] = int(max_tokens)
    if temperature is not None:
        request_payload["temperature"] = float(temperature)
    if json_mode:
        request_payload["response_format"] = {"type": "json_object"}

    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }
    try:
        response = requests.post(
            f"{base_url}/chat/completions",
            headers=headers,
            json=request_payload,
            timeout=timeout,
        )
    except requests.RequestException as exc:
        raise RuntimeError(f"AI provider request failed: {exc}") from exc

    status = int(getattr(response, "status_code", 0) or 0)
    if 400 <= status < 500 and status not in (408, 409, 425, 429):
        detail = _extract_provider_error(response)
        suffix = f": {detail}" if detail else ""
        raise JobPermanentError(f"AI provider rejected the request (HTTP {status}){suffix}.")
    if status < 200 or status >= 300:
        raise RuntimeError(f"AI provider temporarily unavailable (HTTP {status}).")

    try:
        data = response.json()
    except ValueError as exc:
        raise RuntimeError("AI provider returned invalid JSON.") from exc
    if not isinstance(data, dict):
        raise RuntimeError("AI provider returned an invalid response.")
    choices = data.get("choices")
    if not isinstance(choices, list) or not choices or not isinstance(choices[0], dict):
        raise RuntimeError("AI provider response contained no choices.")
    choice = choices[0]
    message = choice.get("message") if isinstance(choice.get("message"), dict) else {}
    content = message.get("content")
    if content is None:
        content = choice.get("text")
    if not isinstance(content, str) or not content.strip():
        raise RuntimeError("AI provider returned an empty response.")
    usage = data.get("usage") if isinstance(data.get("usage"), dict) else {}
    return {
        "text": content,
        "model": data.get("model") if isinstance(data.get("model"), str) else model,
        "usage": usage,
        "finish_reason": choice.get("finish_reason"),
    }


def get_builtin_handlers() -> Dict[str, Any]:
    """Returns a fresh mapping of built-in job type names to handler callables."""
    return {
        "playlist.import": handle_playlist_import,
        "email.send": handle_email_send,
        "pdf.parse": handle_pdf_parse,
        "ai.generate": handle_ai_generate,
    }
