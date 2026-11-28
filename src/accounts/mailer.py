"""Outgoing account email (verification and password reset).

* ``SmtpMailer``  real delivery through any SMTP provider (Postmark, SES, Mailgun, Resend SMTP, ...).
* ``OutboxMailer`` development and tests only: writes each message as a file instead of sending it.
  The server launcher refuses it unless the app is bound to loopback, so it is never mistaken for delivery.

Configuration (environment, read by ``mailer_from_env``):
  CUSTOMERIQ_SMTP_HOST, CUSTOMERIQ_SMTP_PORT (587), CUSTOMERIQ_SMTP_USER, CUSTOMERIQ_SMTP_PASSWORD,
  CUSTOMERIQ_SMTP_SECURITY (starttls | ssl), CUSTOMERIQ_MAIL_FROM (e.g. "CustomerIQ <no-reply@example.com>")
  CUSTOMERIQ_MAIL_OUTBOX  directory for OutboxMailer (local development only)
"""
from __future__ import annotations

import json
import logging
import os
import smtplib
import ssl
import time
from email.message import EmailMessage
from email.utils import parseaddr
from pathlib import Path

log = logging.getLogger("customeriq.mail")


class SmtpMailer:
    kind = "smtp"

    def __init__(self, host: str, port: int, user: str, password: str, sender: str, security: str = "starttls") -> None:
        if security not in ("starttls", "ssl"):
            raise ValueError("CUSTOMERIQ_SMTP_SECURITY must be starttls or ssl")  # never plaintext credentials
        if "@" not in parseaddr(sender)[1]:
            raise ValueError("CUSTOMERIQ_MAIL_FROM must contain an email address")
        self.host, self.port, self.user, self.password = host, port, user, password
        self.sender, self.security = sender, security

    def send(self, to: str, subject: str, body: str) -> None:
        msg = EmailMessage()
        msg["From"], msg["To"], msg["Subject"] = self.sender, to, subject
        msg.set_content(body)
        context = ssl.create_default_context()
        try:
            if self.security == "ssl":
                server = smtplib.SMTP_SSL(self.host, self.port, timeout=20, context=context)
            else:
                server = smtplib.SMTP(self.host, self.port, timeout=20)
                server.starttls(context=context)
            with server:
                if self.user:
                    server.login(self.user, self.password)
                server.send_message(msg)
        except (OSError, smtplib.SMTPException) as exc:
            # Runs after the response; the user sees "check your inbox" either way, so log for the operator.
            log.error("Email to a user could not be sent: %s", type(exc).__name__)


class OutboxMailer:
    """Writes messages as JSON files (newest last by name). Development and automated tests only."""
    kind = "outbox"

    def __init__(self, folder: str | Path) -> None:
        self.folder = Path(folder)
        self.folder.mkdir(parents=True, exist_ok=True)

    def send(self, to: str, subject: str, body: str) -> None:
        name = f"{time.time_ns()}.json"
        (self.folder / name).write_text(json.dumps({"to": to, "subject": subject, "body": body}), encoding="utf-8")
        log.info("Development email written to the outbox (not delivered): %s", name)


def mailer_from_env() -> SmtpMailer | OutboxMailer | None:
    host = os.environ.get("CUSTOMERIQ_SMTP_HOST", "").strip()
    if host:
        port = int(os.environ.get("CUSTOMERIQ_SMTP_PORT", "587"))
        return SmtpMailer(host, port, os.environ.get("CUSTOMERIQ_SMTP_USER", ""),
                          os.environ.get("CUSTOMERIQ_SMTP_PASSWORD", ""),
                          os.environ.get("CUSTOMERIQ_MAIL_FROM", "").strip(),
                          os.environ.get("CUSTOMERIQ_SMTP_SECURITY", "starttls").strip().lower())
    outbox = os.environ.get("CUSTOMERIQ_MAIL_OUTBOX", "").strip()
    return OutboxMailer(outbox) if outbox else None
