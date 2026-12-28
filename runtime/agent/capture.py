"""Check the exact frame before allowing an agent to persist it as an artifact."""
import io
import runpy
import sys
from PIL import Image

observer = runpy.run_path('/usr/local/bin/interva-observe')
frame = observer['command']('scrot', '--format', 'png', '-')
image = Image.open(io.BytesIO(frame))
if image.size != (1280, 800) or observer['codes'](image):
    sys.exit(1)
sys.stdout.buffer.write(frame)
