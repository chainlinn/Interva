#!/bin/sh
set -eu
openbox --sm-disable &
exec /opt/wemeet/wemeetapp.sh
