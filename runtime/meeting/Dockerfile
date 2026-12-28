# Private, built by am on the destination Docker host. Never published by CI.
ARG BASE=ghcr.io/chainlinn/interva-runtime:dev
FROM ${BASE}
USER root
WORKDIR /tmp
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    wget locales desktop-file-utils libnss3 libgl1-mesa-dri libgl1 libegl1 libxcb-xinerama0 \
    libxkbcommon-x11-0 libxcb-cursor0 libxss1 libxrender1 libxtst6 libxdamage1 libxrandr2 \
    libxcomposite1 libasound2t64 libpulse0 libgtk-3-0t64 libsm6 libice6 libdrm2 libgbm1 \
    libatspi2.0-0t64 at-spi2-core libnotify4 libxkbcommon0 libxcb-icccm4 libxcb-image0 \
    libxcb-keysyms1 libxcb-render-util0 libxcb-shape0 libxcb-xfixes0 libgcrypt20 libudev1 \
    libsystemd0 xdg-utils libcurl4t64 libunwind8 libsecret-1-0 libayatana-appindicator3-1 \
    python3 python3-pil python3-zxing-cpp tesseract-ocr tesseract-ocr-chi-sim \
    && localedef -f UTF-8 -i zh_CN zh_CN.UTF-8 && rm -rf /var/lib/apt/lists/*
RUN wget -q --https-only --timeout=35 --tries=3 -O /tmp/wemeet.deb \
    https://updatecdn.meeting.qq.com/cos/72e0e0023e1d1e6d4123fba28821aea1/TencentMeeting_0300000000_3.26.10.401_x86_64_default.publish.officialwebsite.deb \
    && echo '70f37b029209c0ef91be9813eebf6650c6cb9a00f7c718490158773e2fe6acaf  /tmp/wemeet.deb' | sha256sum -c - \
    && dpkg-deb -x /tmp/wemeet.deb / && rm /tmp/wemeet.deb \
    && test -x /opt/wemeet/bin/wemeetapp && install -d -m 1777 /tmp/.X11-unix
LABEL io.interva.client="wemeet" io.interva.client.version="3.26.10.401"
ENV LANG=zh_CN.UTF-8 QT_QPA_PLATFORM=xcb QT_AUTO_SCREEN_SCALE_FACTOR=0 OMP_THREAD_LIMIT=1
COPY --chmod=0755 start.sh /usr/local/bin/interva-meeting
COPY --chmod=0755 observe.py /usr/local/bin/interva-observe
WORKDIR /home/meeting
USER 10001:10001
CMD ["/usr/local/bin/interva-meeting"]
