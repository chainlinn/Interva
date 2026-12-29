# Built on the operator's Docker host. This layer stays private like its parent.
ARG BASE
FROM node:24-trixie-slim AS deps
WORKDIR /opt/interva
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund --omit=dev \
    && cp node_modules/@tencentcloud/tmeet/dist/tmeet-Linux-x86_64 /usr/local/bin/tmeet \
    && chmod 755 /usr/local/bin/tmeet && rm -rf node_modules/@tencentcloud/tmeet node_modules/.bin/tmeet

FROM ${BASE}
USER root
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends poppler-utils tesseract-ocr-eng ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /usr/local/bin/tmeet /usr/local/bin/tmeet
COPY --from=deps /opt/interva/node_modules /opt/interva/node_modules
COPY *.mjs AGENTS.md capture.py meeting.py interview_desktop.py mail_bridge.py /opt/interva/
COPY --chmod=0755 ctl.sh /usr/local/bin/interva-ctl
ENV NODE_NO_WARNINGS=1 TMEET_CLI_CONFIG_DIR=/home/meeting/.tmeet TMEET_CLI_DATA_DIR=/home/meeting/.tmeet/data
LABEL io.interva.agent="pi-v1"
USER 10001:10001
HEALTHCHECK --interval=12s --timeout=4s --start-period=12s --retries=3 CMD xdpyinfo >/dev/null && xprop -root _NET_SUPPORTING_WM_CHECK | grep -q 'window id' && interva-ctl ping >/dev/null
CMD ["/usr/local/bin/node", "/opt/interva/server.mjs"]
