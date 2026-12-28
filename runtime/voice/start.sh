#!/bin/sh
set -eu
umask 077
mkdir -p /tmp/interva/pulse
pulseaudio -nF /opt/interva/audio/pulse.pa --daemonize=yes --exit-idle-time=-1 --use-pid-file=no --disable-shm --log-target=stderr
exec /usr/local/bin/node /opt/interva/server.mjs
