FROM debian:13-slim

# Public display runtime only. Do not copy a logged-in profile or proprietary client.
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates dbus-daemon dbus-x11 fonts-noto-cjk openbox scrot tini x11-utils xauth xdotool xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 meeting \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin meeting \
    && install -d -m 0700 -o 10001 -g 10001 /workspace /home/meeting

LABEL io.interva.runtime="display-v1"

ENV HOME=/home/meeting DISPLAY=:101 XDG_RUNTIME_DIR=/tmp/interva \
    XAUTHORITY=/tmp/interva/Xauthority XDG_SESSION_TYPE=x11 LIBGL_ALWAYS_SOFTWARE=1
COPY --chmod=0755 entrypoint.sh /usr/local/bin/interva-session
WORKDIR /home/meeting
USER 10001:10001
HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 CMD xdpyinfo >/dev/null && xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id'
ENTRYPOINT ["/usr/bin/tini", "-g", "--", "/usr/local/bin/interva-session"]
CMD ["openbox", "--sm-disable"]
