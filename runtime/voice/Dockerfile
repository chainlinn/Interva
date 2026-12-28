# Operator-local speech layer. No model weights enter the public image or the Git repository.
ARG BASE
FROM ${BASE}
USER root
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        python3-venv python3-numpy pulseaudio pulseaudio-utils libasound2-plugins bzip2 wget \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/interva/audio
COPY requirements.txt ./
RUN python3 -m venv --system-site-packages venv \
    && venv/bin/pip install --disable-pip-version-check --no-cache-dir --require-hashes --only-binary=:all: -r requirements.txt
COPY models.sh ./
RUN sh models.sh
COPY pulse.pa audio.py ./
COPY --chmod=0755 start.sh /usr/local/bin/interva-voice
ENV INTERVA_VOICE=1 PULSE_SERVER=unix:/tmp/interva/pulse/native \
    PULSE_SINK=interva_speaker PULSE_SOURCE=interva_mic
LABEL io.interva.voice="xasr-v1"
WORKDIR /home/meeting
USER 10001:10001
HEALTHCHECK --interval=12s --timeout=5s --start-period=30s --retries=3 CMD xdpyinfo >/dev/null && xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id' && interva-ctl ping >/dev/null && pactl info >/dev/null && test -S /tmp/interva/voice.sock
CMD ["/usr/local/bin/interva-voice"]
