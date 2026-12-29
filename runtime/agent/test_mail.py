"""Synthetic MIME and in-memory SMTP/IMAP doubles only."""

import smtplib
import unittest
from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from unittest.mock import Mock, patch

import mail_bridge as mail


ACCOUNT = {
    "from": "team@example.test",
    "sender_name": "面试组",
    "host": "mail.example.test",
    "port": 465,
    "username": "test",
    "password": "dummy",
}
ACTION = {
    "to": "lin@example.test",
    "subject": "面试时间",
    "body": "周一方便吗？",
    "messageId": "action@example.test",
    "inReplyTo": "<parent@example.test>",
}


def reply(text="周一可以。", **headers):
    msg = EmailMessage()
    for key, value in {
        "From": "林 <lin@example.test>",
        "To": ACCOUNT["from"],
        "Subject": "回复：时间",
        "Message-ID": "<answer@example.test>",
        "In-Reply-To": "<action@example.test>",
        "References": "<root@example.test> <action@example.test>",
        **headers,
    }.items():
        if value is not None:
            msg[key] = value
    msg.set_content(text)
    return msg


def parse(msg):
    return mail.parse_reply(msg.as_bytes(), ACCOUNT["from"], 1700000000000)


class MimeTests(unittest.TestCase):
    def test_plain_preferred_no_attachment_or_history(self):
        msg = reply("我确认。\n\n2026 年 5 月 1 日，面试组 写道：\n> 旧邮件")
        msg.add_alternative("<p>旧的 HTML 版本</p>", subtype="html")
        msg.add_attachment("附件内容", filename="notes.txt")
        self.assertEqual(
            parse(msg),
            {
                "id": "<answer@example.test>",
                "from": "lin@example.test",
                "subject": "回复：时间",
                "text": "我确认。",
                "receivedAt": 1700000000000,
                "inReplyTo": "<action@example.test>",
                "references": ["<root@example.test>", "<action@example.test>"],
            },
        )

    def test_html_only_and_references_only(self):
        msg = reply(**{"In-Reply-To": None})
        msg.set_content(
            "<head><style>hidden</style></head><div>周五&nbsp;下午<br>确认。</div>"
            '<div class="gmail_quote">历史时间</div><blockquote>旧邮件</blockquote>',
            subtype="html",
        )
        result = parse(msg)
        self.assertEqual(result["text"], "周五 下午\n确认。")
        self.assertEqual(result["inReplyTo"], "")

    def test_gbk_encoded_body_and_plain_separators(self):
        for marker in [
            "On Wed, Test wrote:",
            "-----Original Message-----",
            "发件人：面试组",
            "> 周三可以",
            "-- ",
        ]:
            msg = reply()
            msg.set_content("下周一\n" + marker + "\n确认", charset="gbk", cte="base64")
            self.assertEqual(parse(msg)["text"], "下周一")

    def test_wrapped_quote_and_unambiguous_thread(self):
        message = reply("确认。\nOn Wed, 1 Jan 2025, Team\n<team@example.test> wrote:\n周四？")
        self.assertEqual(parse(message)["text"], "确认。")
        raw = message.as_bytes()
        for bad in (b"<a@example.test> <b@example.test>", b"bad id", b"<action@example.test>"):
            self.assertIsNone(
                mail.parse_reply(raw.replace(b"<answer@example.test>", bad), ACCOUNT["from"], 1)
            )
        self.assertIsNone(parse(reply(To="someone-else@example.test")))
        self.assertIsNotNone(parse(reply(To="other@example.test", Cc=ACCOUNT["from"])))
        original = raw.replace(b"<answer@example.test>", b"answer@example.test")
        self.assertEqual(mail.parse_reply(original, ACCOUNT["from"], 1)["id"], "<answer@example.test>")

    def test_skip_bots_unthreaded_ambiguous_self_and_quoted_only(self):
        for headers in [
            {"Auto-Submitted": "auto-replied"},
            {"X-AutoReply": "yes"},
            {"Precedence": "bulk"},
            {"Return-Path": "<>"},
            {"List-ID": "test"},
            {"Subject": "自动回复：面试"},
            {"Subject": "Re: Out of Office"},
            {"From": "mailer-daemon@example.test"},
            {"From": ACCOUNT["from"]},
            {"From": "a@example.test, b@example.test"},
            {"Message-ID": None},
            {"In-Reply-To": None, "References": None},
        ]:
            with self.subTest(headers=headers):
                self.assertIsNone(parse(reply(**headers)))
        self.assertIsNone(parse(reply("> 仅有引用")))
        self.assertIsNotNone(parse(reply(**{"Auto-Submitted": "no"})))


class SendTests(unittest.TestCase):
    def setUp(self):
        self.smtp = Mock()
        self.smtp.mail.return_value = (250, b"ok")
        self.smtp.rcpt.return_value = (250, b"ok")
        self.smtp.data.return_value = (250, b"ok")
        for name in ("SMTP", "SMTP_SSL"):
            mock = patch.object(mail.smtplib, name, return_value=self.smtp)
            setattr(self, name, mock.start())
            self.addCleanup(mock.stop)
        context = patch.object(mail.ssl, "create_default_context", return_value=object())
        context.start()
        self.addCleanup(context.stop)

    def test_implicit_tls_one_envelope_and_stable_thread(self):
        self.smtp.close.side_effect = OSError()
        self.assertEqual(mail.send(ACCOUNT, ACTION), "accepted")
        self.SMTP_SSL.assert_called_once()
        self.SMTP.assert_not_called()
        self.smtp.rcpt.assert_called_once_with(ACTION["to"])
        msg = BytesParser(policy=policy.default).parsebytes(self.smtp.data.call_args[0][0])
        self.assertEqual(msg["Subject"], ACTION["subject"])
        self.assertEqual(msg["Message-ID"], "<action@example.test>")
        self.assertEqual(msg["References"], ACTION["inReplyTo"])
        self.assertEqual(msg["In-Reply-To"], ACTION["inReplyTo"])
        self.assertEqual(msg.get_content().strip(), ACTION["body"])

    def test_reply_keeps_original_thread_and_deduplicates_parent(self):
        root = "<0123456789abcdef+iv.root@example.test>"
        parent = ACTION["inReplyTo"]
        payload = mail.build_message(ACCOUNT, {**ACTION, "references": [root, root, parent]})
        msg = BytesParser(policy=policy.default).parsebytes(payload)
        self.assertEqual(msg["References"].split(), [root, parent])
        self.assertEqual(msg["In-Reply-To"], parent)

    def test_starttls_before_login_never_fall_back(self):
        account = dict(ACCOUNT, port=587)
        self.assertEqual(mail.send(account, ACTION), "accepted")
        self.assertEqual([c[0] for c in self.smtp.method_calls][:2], ["starttls", "login"])
        self.smtp.reset_mock()
        self.smtp.starttls.side_effect = smtplib.SMTPNotSupportedError("test")
        self.assertEqual(mail.send(account, ACTION), "failed")
        self.smtp.login.assert_not_called()

    def test_failures_before_and_after_data(self):
        self.smtp.rcpt.return_value = (550, b"private")
        self.assertEqual(mail.send(ACCOUNT, ACTION), "failed")
        self.smtp.rcpt.side_effect = OSError()
        self.assertEqual(mail.send(ACCOUNT, ACTION), "retry")
        self.smtp.data.assert_not_called()
        self.smtp.rcpt.side_effect = None
        self.smtp.rcpt.return_value = (250, b"ok")
        self.smtp.data.side_effect = [
            (451, b"try later"),
            smtplib.SMTPDataError(554, b"private"),
            smtplib.SMTPServerDisconnected("private"),
        ]
        for outcome in ["retry", "failed", "unknown"]:
            self.assertEqual(mail.send(ACCOUNT, ACTION), outcome)

    def test_reject_injection_before_connecting(self):
        for patch_item in [
            {"to": "x@example.test, y@example.test"},
            {"messageId": "bad\r\nBcc: b@example.test"},
            {"inReplyTo": "<one@example.test> <two@example.test>"},
            {"subject": "x\nBcc: y"},
        ]:
            self.assertEqual(mail.send(ACCOUNT, {**ACTION, **patch_item}), "failed")
        self.SMTP_SSL.assert_not_called()
        self.SMTP.assert_not_called()


class FetchTests(unittest.TestCase):
    def setUp(self):
        self.box = Mock()
        self.box.select.return_value = ("OK", [b"12"])
        self.box.response.side_effect = lambda key: (key, [b"99" if key == "UIDVALIDITY" else b"13"])
        self.box.uid.side_effect = self.uid
        for target in [
            patch.object(mail.imaplib, "IMAP4_SSL", return_value=self.box),
            patch.object(mail.ssl, "create_default_context", return_value=object()),
        ]:
            target.start()
            self.addCleanup(target.stop)

    def uid(self, verb, *args):
        if verb == "SEARCH":
            return "OK", [b"9 10 11 12"]
        uid = args[0]
        self.assertIn("BODY.PEEK[]", args[1])
        meta = f'1 (UID {uid} INTERNALDATE "01-Jan-2026 08:00:00 +0800" BODY[]'.encode()
        msg = reply(**{"Auto-Submitted": "auto-replied"}) if uid == "9" else reply()
        return "OK", [(meta, msg.as_bytes()), b")"]

    def fetch(self, cursor, limit=3):
        return mail.dispatch(
            {
                "op": "fetch",
                "config": dict(ACCOUNT, port=993),
                "input": {"cursor": cursor, "limit": limit},
            }
        )

    def test_first_call_and_caught_up_never_fetch_history(self):
        for cursor in ["", "99:12"]:
            self.assertEqual(self.fetch(cursor), {"messages": [], "cursor": "99:12"})
        self.box.select.assert_called_with("INBOX", readonly=True)
        self.box.uid.assert_not_called()

    def test_cursor_advances_past_auto_and_duplicates_without_marking_read(self):
        page = self.fetch("99:8")
        self.assertEqual(page["cursor"], "99:11")
        self.assertEqual(len(page["messages"]), 1)
        self.assertEqual(page["messages"][0]["receivedAt"], 1767225600000)
        self.assertEqual(self.box.uid.call_args_list[0][0], ("SEARCH", None, "UID", "9:12"))
        self.assertEqual(self.fetch("99:8"), page)
        self.assertEqual(self.fetch("99:8", 1), {"cursor": "99:9", "messages": [], "more": True})
        self.assertEqual(self.fetch("99:11")["cursor"], "99:12")

    def test_bad_mime_and_size_limits_do_not_block_later_replies(self):
        valid = reply().as_bytes()
        payloads = [valid.replace(b"utf-8", b"no-such-charset"), b"x" * (mail.MAX_MAIL + 1), valid]
        self.box.uid.side_effect = [("OK", [b"10 11 12"])] + [
            ("OK", [(f'1 (UID {uid} INTERNALDATE "01-Jan-2026 08:00:00 +0800"'.encode(), payload)])
            for uid, payload in enumerate(payloads, 10)
        ]
        page = self.fetch("99:9")
        self.assertEqual(page["cursor"], "99:12")
        self.assertEqual([r["text"] for r in page["messages"]], ["周一可以。"])

    def test_reset_and_transport_errors_never_advance_cursor(self):
        self.assertEqual(self.fetch("other"), {"error": "invalid_mail_cursor"})
        self.assertEqual(self.fetch("98:1"), {"error": "mail_cursor_reset"})
        self.box.uid.side_effect = OSError("private")
        self.assertEqual(self.fetch("99:1"), {"error": "mail_fetch_failed"})
        self.box.logout.assert_called()


if __name__ == "__main__":
    unittest.main()
