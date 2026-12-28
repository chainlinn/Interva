# Operator-local speech layer. No model weights enter the public image or the Git repository.
ARG BASE
FROM debian:13-slim AS alsa-view
RUN apt-get update -qq && apt-get install -y --no-install-recommends gcc libc6-dev && rm -rf /var/lib/apt/lists/*
COPY alsa-view.c /src/alsa-view.c
RUN gcc -Wall -Wextra -Werror -O2 -fPIC -shared -Wl,-z,relro,-z,now /src/alsa-view.c -ldl -o /alsa-view.so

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
COPY --from=alsa-view /alsa-view.so ./alsa-view.so
RUN mkdir -p asound/card0/pcm0c/sub0 asound/card0/pcm0p/sub0 \
    && echo Interva > asound/card0/id \
    && printf '%s\n' ' 0 [Interva       ]: Virtual - Interva' '                      Interva PulseAudio endpoints' > asound/cards \
    && echo '00-00: Interva : Interva : playback 1 : capture 1' > asound/pcm
COPY --chmod=0755 desktop.sh /usr/local/bin/interva-meeting
COPY pulse.pa audio.py preferences.py ./
COPY --chmod=0755 start.sh /usr/local/bin/interva-voice
ENV INTERVA_VOICE=1 PULSE_SERVER=unix:/tmp/interva/pulse/native \
    PULSE_SINK=interva_speaker PULSE_SOURCE=interva_mic
LABEL io.interva.voice="xasr-v1"
WORKDIR /home/meeting
USER 10001:10001
HEALTHCHECK --interval=12s --timeout=5s --start-period=30s --retries=3 CMD xdpyinfo >/dev/null && xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id' && interva-ctl ping >/dev/null && pactl info >/dev/null && test -S /tmp/interva/voice.sock
CMD ["/usr/local/bin/interva-voice"]
