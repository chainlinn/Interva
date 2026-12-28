# Run on the TTS host over HC. Only these two loopback endpoints are reachable.
import base64
import json
import re
import sys
import uuid
from urllib import parse, request


class LocalOnly(request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


client = request.build_opener(request.ProxyHandler({}), LocalOnly())
base = "http://127.0.0.1:8808"
query = json.load(sys.stdin)
if not query:
    with client.open(base + "/health", timeout=5) as response:
        data = json.load(response)
    if not data.get("ready"):
        raise SystemExit(1)
    print("ready")
else:
    fields = {field: query[field] for field in ("text", "style", "steps", "cfg") if field in query}
    if query.get("reference"):
        reference = base64.b64decode(query["reference"], validate=True)
        if len(reference) > 8 * 1024 * 1024:
            raise SystemExit(1)
        boundary = uuid.uuid4().hex
        parts = [
            (f'--{boundary}\r\nContent-Disposition: form-data; name="{key}"\r\n\r\n{value}\r\n').encode()
            for key, value in fields.items()
        ]
        parts.extend(
            [
                (
                    f'--{boundary}\r\nContent-Disposition: form-data; name="reference"; filename="reference.wav"\r\n'
                    "Content-Type: audio/wav\r\n\r\n"
                ).encode(),
                reference,
                f"\r\n--{boundary}--\r\n".encode(),
            ]
        )
        req = request.Request(
            base + "/generate",
            b"".join(parts),
            {"Content-Type": "multipart/form-data; boundary=" + boundary},
        )
    else:
        req = request.Request(base + "/generate", parse.urlencode(fields).encode())
    with client.open(req, timeout=95) as response:
        report = json.load(response)
        path = report["path"]
    if not re.fullmatch(r"/audio/[0-9a-f]{32}\.wav", path):
        raise SystemExit(1)
    with client.open(base + path, timeout=15) as clip:
        # Framing is local to HC. The relay returns a plain WAV plus a timing header.
        elapsed = report.get("elapsed")
        if isinstance(elapsed, (float, int)) and 0 <= elapsed <= 120:
            sys.stdout.buffer.write(b"IVT1" + round(elapsed * 1000).to_bytes(4, "big"))
        sys.stdout.buffer.write(clip.read(12_000_001))
