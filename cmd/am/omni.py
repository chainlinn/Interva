# Run on the TTS host over HC. Only these two loopback endpoints are reachable.
import json
import re
import sys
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
    body = parse.urlencode({"text": query["text"], "style": query.get("style", "")}).encode()
    with client.open(base + "/generate", body, timeout=95) as response:
        path = json.load(response)["path"]
    if not re.fullmatch(r"/audio/[0-9a-f]{32}\.wav", path):
        raise SystemExit(1)
    with client.open(base + path, timeout=15) as clip:
        sys.stdout.buffer.write(clip.read(12_000_001))
