"""One TLS mail operation per process. JSON over stdin/stdout, no raw diagnostics."""

import imaplib
import json
import re
import smtplib
import ssl
import sys
from contextlib import suppress
from email import policy
from email.errors import MessageError
from email.headerregistry import Address
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import formatdate, parsedate_to_datetime
from html.parser import HTMLParser


MAX_MAIL = 1024 * 1024
TIMEOUT = 12
ID = re.compile(r"<([^<>\s@]+@[^<>\s@]+)>", re.ASCII)


class MailError(Exception):
    pass


def address(value):
    if (
        not isinstance(value, str)
        or not value.isascii()
        or len(value) > 254
        or not re.fullmatch(r"[^\s,;<>@\x00-\x1f]+@[\w.-]+", value)
    ):
        raise ValueError()
    if Address(addr_spec=value).addr_spec != value:
        raise ValueError()
    return value


def message_id(value):
    if not value.startswith("<"):
        value = "<" + value + ">"
    if not ID.fullmatch(value) or not value.isascii() or len(value) > 512:
        raise ValueError()
    address(value[1:-1])
    return value


def build_message(config, item):
    sender = address(config["from"])
    name = config.get("sender_name") or ""
    subject, body = item["subject"], item["body"]
    if (
        not subject.strip()
        or not body.strip()
        or re.search(r"[\r\n\x00]", name + subject)
        or len(subject) > 512
        or len(name) > 128
        or len(body.encode()) > MAX_MAIL
    ):
        raise ValueError()
    msg = EmailMessage(policy=policy.SMTP)
    msg["From"] = Address(name, addr_spec=sender)
    msg["To"] = address(item["to"])
    msg["Subject"] = subject
    msg["Date"] = formatdate(usegmt=True)
    msg["Message-ID"] = message_id(item["messageId"])
    if item.get("inReplyTo"):
        parent = message_id(item["inReplyTo"])
        msg["In-Reply-To"] = parent
        refs = [message_id(ref) for ref in item.get("references", []) if ref != parent]
        msg["References"] = " ".join([*dict.fromkeys(refs[-12:]), parent])
    msg.set_content(body, charset="utf-8", cte="base64")
    return msg.as_bytes()


def smtp_status(code):
    if 400 <= code < 500:
        return "retry"
    if 500 <= code < 600:
        return "failed"
    return "unknown"


def send(config, item):
    smtp = None
    submitting = False
    try:
        data = build_message(config, item)
        context = ssl.create_default_context()
        host, port = config["host"], config["port"]
        if port == 465:
            smtp = smtplib.SMTP_SSL(host, port, context=context, timeout=TIMEOUT)
        else:
            smtp = smtplib.SMTP(host, port, timeout=TIMEOUT)
            smtp.starttls(context=context)
        smtp.login(config["username"], config["password"])
        code, _ = smtp.mail(config["from"])
        if code != 250:
            return smtp_status(code)
        code, _ = smtp.rcpt(item["to"])
        if code not in (250, 251, 252):
            return smtp_status(code)
        # Once DATA starts, a disconnect can mean the final 250 was lost.
        submitting = True
        code, _ = smtp.data(data)
        return "accepted" if code == 250 else smtp_status(code)
    except smtplib.SMTPResponseException as exc:
        return smtp_status(exc.smtp_code)
    except (ssl.SSLCertVerificationError, smtplib.SMTPNotSupportedError):
        return "failed"
    except OSError:
        return "unknown" if submitting else "retry"
    except Exception:
        return "unknown" if submitting else "failed"
    finally:
        if smtp is not None:
            with suppress(Exception):
                smtp.close()


class ReplyHTML(HTMLParser):
    """Extract visible text above common webmail quote containers."""

    def __init__(self):
        super().__init__()
        self.parts = []
        self.hidden = None
        self.quoted = False

    def handle_starttag(self, tag, attrs):
        if self.hidden or self.quoted:
            return
        if tag in ("head", "script", "style", "template"):
            self.hidden = tag
        markers = " ".join(v or "" for k, v in attrs if k in ("id", "class")).lower()
        if tag == "blockquote" or any(
            k in markers
            for k in (
                "gmail_quote",
                "gmail_attr",
                "yahoo_quoted",
                "divrplyfwdmsg",
                "moz-cite-prefix",
                "qqmail_quote",
            )
        ):
            self.quoted = True
        if tag in ("br", "p", "div", "li", "tr", "hr"):
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag == self.hidden:
            self.hidden = None
        if tag in ("p", "div", "li", "tr"):
            self.handle_data("\n")

    def handle_data(self, data):
        if not self.hidden and not self.quoted:
            self.parts.append(data)


QUOTE = re.compile(
    r"^(?:[>＞]|[-_]{5,}|[-_ ]*(?:original message|forwarded message|原始邮件|原邮件|转发邮件)"
    r"|(?:发件人|寄件者|from|sent|发送时间)\s*[:：]|on\s+.{0,500}wrote\s*[:：]"
    r"|.{0,500}(?:写道|寫道|wrote)\s*[:：]\s*$|--\s*$|sent from my |发自我的)",
    re.I,
)


def reply_text(msg):
    part = msg.get_body(preferencelist=("plain", "html"))
    if part is None or part.get_filename() or part.get_content_type() not in ("text/plain", "text/html"):
        return ""
    charset = part.get_content_charset() or "utf-8"
    if charset.lower() in ("gb2312", "gbk"):
        charset = "gb18030"
    raw = part.get_payload(decode=True)
    text = raw.decode(charset, errors="strict")
    if part.get_content_type() == "text/html":
        parser = ReplyHTML()
        parser.feed(text)
        parser.close()
        text = "".join(parser.parts)
    source = text.replace("\xa0", " ").replace("\x00", "").splitlines()
    lines = []
    for index, line in enumerate(source):
        line = line.strip()
        # Some clients wrap the date and author onto separate lines.
        if line.lower().startswith(("on ", "在 ")):
            header = " ".join(source[index : index + 3])[:600]
            if re.search(r"(?:wrote|写道|寫道)\s*[:：]", header, re.I):
                break
        if QUOTE.match(line):
            break
        if line or (lines and lines[-1]):
            lines.append(line)
    result = "\n".join(lines).strip()
    return result if len(result) <= 16000 else ""


AUTOMATED = re.compile(
    r"^(?:(?:re|答复|回复)\s*[:：]\s*)*(?:自动回复|自动答复|自動回覆|外出回复|休假回复|退信"
    r"|auto(?:matic)?[ -]?(?:reply|response)|out of (?:the )?office|undeliverable"
    r"|delivery status notification|mail delivery failed|returned mail|read receipt)",
    re.I,
)


def thread_ids(msg, header):
    # The structured Message-ID parser may silently discard a second ID.
    values = [v for k, v in msg.raw_items() if k.lower() == header.lower()]
    if not values:
        return []
    if len(values) != 1 or len(values[0]) > 8192:
        raise ValueError()
    text = re.sub(r"\r?\n[ \t]+", " ", values[0]).strip()
    if header != "References":
        return [message_id(text)]
    tokens = ID.findall(text) or text.split()
    if len(tokens) > 64:
        raise ValueError()
    return list(dict.fromkeys(message_id(token) for token in tokens))


def parse_reply(raw, own, received_at):
    msg = BytesParser(policy=policy.default).parsebytes(raw)
    subject = str(msg.get("Subject", "")).strip()
    if (
        len(subject) > 1024
        or AUTOMATED.match(subject)
        or msg.get_content_type() in ("multipart/report", "message/delivery-status")
        or any(str(v).split(";")[0].strip().lower() != "no" for v in msg.get_all("Auto-Submitted", []))
        or str(msg.get("Precedence", "")).lower().strip() in ("bulk", "list", "junk", "auto_reply")
        or str(msg.get("Return-Path", "")).strip() == "<>"
        or any(
            h in msg
            for h in (
                "List-Id",
                "List-Unsubscribe",
                "X-Autoreply",
                "X-Autorespond",
                "X-Auto-Reply",
                "X-Auto-Response-Suppress",
                "X-Loop",
            )
        )
    ):
        return None
    if len(msg.get_all("From", [])) != 1 or len(msg["From"].addresses) != 1 or msg["From"].defects:
        return None
    sender = address(msg["From"].addresses[0].addr_spec)
    if sender.lower() == own.lower() or re.match(
        r"^(?:mailer-daemon|postmaster|no-?reply|do-?not-?reply)@", sender, re.I
    ):
        return None
    recipients = msg.get_all("To", []) + msg.get_all("Cc", [])
    if recipients and not any(
        a.addr_spec.lower() == own.lower() for h in recipients for a in h.addresses
    ):
        return None
    try:
        ids = thread_ids(msg, "Message-ID")
        parents = thread_ids(msg, "In-Reply-To")
        refs = thread_ids(msg, "References")
    except ValueError:
        return None
    if not ids or not (parents or refs) or ids[0] in parents + refs:
        return None
    text = reply_text(msg)
    if not text:
        return None
    return {
        "id": ids[0],
        "from": sender,
        "subject": subject,
        "text": text,
        "receivedAt": received_at,
        "inReplyTo": parents[0] if parents else "",
        "references": refs,
    }


def checked(response):
    status, data = response
    if status != "OK":
        raise MailError("mail_fetch_failed")
    return data


def fetch_one(box, uid, own):
    data = checked(box.uid("FETCH", str(uid), f"(UID INTERNALDATE BODY.PEEK[]<0.{MAX_MAIL + 1}>)"))
    for row in data:
        if not isinstance(row, tuple):
            continue  # Expunged between SEARCH and FETCH.
        meta, raw = row
        if len(raw) > MAX_MAIL:
            return None
        match = re.search(rb'INTERNALDATE "([^"]+)"', meta, re.I)
        if not match or not re.search(rb"\bUID " + str(uid).encode() + rb"\b", meta, re.I):
            raise MailError("mail_fetch_failed")
        stamp = parsedate_to_datetime(match[1].decode("ascii"))
        if stamp.tzinfo is None:
            raise MailError("mail_fetch_failed")
        try:
            return parse_reply(raw, own, int(stamp.timestamp() * 1000))
        except (MessageError, ValueError, TypeError, LookupError, AttributeError, RecursionError):
            return None  # Malformed MIME must not stall the inbox.
    return None


def fetch(config, item):
    cursor, limit = item["cursor"], item["limit"]
    match = re.fullmatch(r"([1-9][0-9]{0,9}):([0-9]{1,10})", cursor)
    if (cursor and not match) or not 1 <= limit <= 50:
        raise MailError("invalid_mail_cursor")
    box = imaplib.IMAP4_SSL(
        config["host"], config["port"], ssl_context=ssl.create_default_context(), timeout=TIMEOUT
    )
    try:
        box.login(config["username"], config["password"])
        checked(box.select("INBOX", readonly=True))
        epoch = int(box.response("UIDVALIDITY")[1][0])
        end = int(box.response("UIDNEXT")[1][0]) - 1
        if epoch < 1 or end < 0:
            raise MailError("mail_fetch_failed")
        # Establish this watermark before the first invitation. Never replay an old inbox.
        if not cursor:
            return {"messages": [], "cursor": f"{epoch}:{end}"}
        highest = end
        last = int(match[2])
        if int(match[1]) != epoch or last > end:
            raise MailError("mail_cursor_reset")
        messages, seen = [], set()
        if last < end:
            end = min(end, last + 4096)
            data = checked(box.uid("SEARCH", None, "UID", f"{last + 1}:{end}"))
            uids = sorted({int(v) for v in data[0].split() if last < int(v) <= end})
            for uid in uids[:limit]:
                reply = fetch_one(box, uid, config["from"])
                if reply and reply["id"] not in seen:
                    messages.append(reply)
                    seen.add(reply["id"])
            if len(uids) > limit:
                end = uids[limit - 1]
        result = {"messages": messages, "cursor": f"{epoch}:{end}"}
        if end < highest:
            result["more"] = True
        return result
    finally:
        with suppress(Exception):
            box.logout()


def dispatch(request):
    op = request.get("op")
    try:
        config, item = request["config"], request["input"]
        if (
            not all(
                isinstance(config.get(k), str) and config[k] for k in ("host", "username", "password")
            )
            or not isinstance(config.get("port"), int)
            or not 1 <= config["port"] <= 65535
        ):
            raise MailError("invalid_mail_config")
        address(config["from"])
        if op == "send":
            return {"status": send(config, item)}
        if op == "fetch":
            return fetch(config, item)
    except MailError as exc:
        if op == "fetch":
            return {"error": str(exc)}
    except Exception:
        pass
    return {"status": "failed"} if op == "send" else {"error": "mail_fetch_failed"}


if __name__ == "__main__":
    try:
        response = dispatch(json.load(sys.stdin.buffer))
        sys.stdout.buffer.write(json.dumps(response, ensure_ascii=False).encode("utf-8"))
    except Exception:
        sys.stdout.buffer.write(b'{"error":"mail_bridge_failed"}')
