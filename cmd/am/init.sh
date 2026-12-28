#!/bin/sh
# Invoked only by `am host init`. No changes to an already usable Docker host.
set -eu
if command -v docker >/dev/null && docker --host unix:///var/run/docker.sock version --format '{{.Server.Version}}' >/dev/null 2>&1; then
    echo unchanged
    exit 0
fi
if [ "$(id -u)" != 0 ]; then echo root_required; exit 1; fi
. /etc/os-release
if [ "$ID" != debian ] || [ "$(dpkg --print-architecture)" != amd64 ] || [ ! -d /run/systemd/system ]; then
    echo unsupported_host
    exit 1
fi
# Do not replace a configured third-party Docker installation or container runtime.
if ! systemctl cat docker.service >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get -o Acquire::Retries=2 -o APT::Update::Error-Mode=any update >&2
    set -- docker.io
    if apt-cache show docker-cli >/dev/null 2>&1; then set -- "$@" docker-cli; fi
    if apt-cache show docker-buildx >/dev/null 2>&1; then set -- "$@" docker-buildx; fi
    apt-get -y --no-remove --no-install-recommends -o Acquire::Retries=2 install "$@" >&2
fi
systemctl enable --now docker.service >&2
docker --host unix:///var/run/docker.sock version --format '{{.Server.Version}}' >&2
echo initialized
