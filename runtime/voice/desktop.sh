#!/bin/sh
set -eu
openbox --sm-disable &
# Only the meeting client needs an ALSA directory view. The server and PulseAudio
# continue to see the container's unmodified /proc.
export LD_PRELOAD=/opt/interva/audio/alsa-view.so
exec /opt/wemeet/wemeetapp.sh
