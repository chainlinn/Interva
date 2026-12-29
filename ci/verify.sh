#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=${1:-dev}
[[ $version == dev || $version =~ ^v[0-9]+[.][0-9]+[.][0-9]+$ ]] || exit 2
[[ -z $(gofmt -l cmd runtime) ]] || { echo 'Run gofmt on cmd' >&2; exit 1; }
go vet ./...
# Verify the private voice adapter with a synthetic card tree, without any meeting software.
cc -Wall -Wextra -Werror -O2 -fPIC -shared runtime/voice/alsa-view.c -ldl -o /tmp/interva-alsa-view.so
cc -Wall -Wextra -Werror ci/test-alsa-view.c -o /tmp/interva-alsa-test
sh -n runtime/voice/desktop.sh
go test ./...
mkdir -p dist
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -buildvcs=false -trimpath \
    -ldflags "-s -w -X main.version=$version" -o dist/am-linux-amd64 ./cmd/am
./dist/am-linux-amd64 version --json | jq -e --arg v "$version" '.ok and .version == $v'
./dist/am-linux-amd64 doctor --json | jq -e '.ok and .docker.os == "linux" and .docker.arch == "amd64"'
(cd dist && sha256sum am-linux-amd64 > SHA256SUMS)

image="interva-runtime:$version"
docker build --platform linux/amd64 --tag "$image" \
    --label "org.opencontainers.image.source=https://github.com/${GITHUB_REPOSITORY:-chainlinn/Interva}" \
    --label "org.opencontainers.image.revision=$(git rev-parse HEAD)" \
    --label "org.opencontainers.image.version=$version" runtime
cid=$(docker run -d --network none --shm-size 512m --security-opt=no-new-privileges --cap-drop ALL "$image")
cleanup() {
    if [[ $? != 0 ]]; then docker logs "$cid" >&2 || true; fi
    docker rm -f "$cid" >/dev/null
}
trap cleanup EXIT
for i in {1..30}; do
    state=$(docker inspect -f '{{.State.Health.Status}}' "$cid")
    [[ $state != healthy ]] || break
    [[ $state == starting ]] || exit 1
    sleep 1
done
[[ $state == healthy ]]
[[ $(docker exec "$cid" id -u) == 10001 ]]
docker exec "$cid" sh -c 'scrot --format png - | cat' | python3 -c '
import struct, sys
png = sys.stdin.buffer.read()
assert png[:8] == b"\x89PNG\r\n\x1a\n" and struct.unpack(">II", png[16:24]) == (1280, 800)
print("Virtual screen OK (1280x800)")'

docker run --rm --network none --cap-drop ALL --security-opt=no-new-privileges \
    --mount type=bind,src=/tmp/interva-alsa-view.so,dst=/tmp/alsa-view.so,readonly \
    --mount type=bind,src=/tmp/interva-alsa-test,dst=/tmp/alsa-test,readonly \
    --entrypoint /bin/sh --user 0 "$image" -ec '
    mkdir -p /opt/interva/audio/asound/card0/pcm0c
    LD_PRELOAD=/tmp/alsa-view.so /tmp/alsa-test
'

# Only synthetic fixtures and distribution packages. The vendor recipe never runs in CI.
docker run --rm --user 0 --entrypoint /bin/sh \
    --mount "type=bind,src=$PWD/runtime/meeting,dst=/tests,readonly" \
    --mount "type=bind,src=$PWD/runtime/agent,dst=/agent-tests,readonly" \
    --mount "type=bind,src=$PWD/runtime/voice,dst=/voice,readonly" "$image" -ec '
    export DEBIAN_FRONTEND=noninteractive OMP_THREAD_LIMIT=1
    apt-get update -qq
    apt-get install -qq --no-install-recommends python3-pil python3-zxing-cpp tesseract-ocr tesseract-ocr-chi-sim
    python3 -B /tests/test_observe.py
    python3 -B /agent-tests/test_meeting.py
    python3 -B /agent-tests/test_mail.py
    python3 -B /agent-tests/test_interview_desktop.py
    apt-get install -qq --no-install-recommends python3-numpy
    python3 -B /voice/test_audio.py
    sh -n /voice/models.sh
    sh -n /voice/start.sh
'

# Exercise Pi with a local synthetic provider. No vendor desktop or account in CI.
agent_test="interva-agent-test:$version"
docker build --target deps --build-arg BASE="$image" --tag "$agent_test" runtime/agent
docker run --rm --network none --user node --cap-drop ALL --security-opt=no-new-privileges \
    --mount "type=bind,src=$PWD/runtime/agent,dst=/opt/interva/tests,readonly" \
    "$agent_test" /bin/sh -ec 'node --test /opt/interva/tests/*.test.mjs'

# Run the PDF fallback with real distribution packages. No candidate files or
# vendor clients are included in the build context, and the test has no network.
pdf_test="interva-pdf-test:$version"
docker build --build-arg BASE="$agent_test" --tag "$pdf_test" - <<'DOCKER'
ARG BASE
FROM ${BASE}
USER root
RUN apt-get update -qq && apt-get install -qqy --no-install-recommends python3-pil \
    fonts-dejavu-core poppler-utils tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng
USER node
DOCKER
docker run --rm --network none --cap-drop ALL --security-opt=no-new-privileges \
    --mount "type=bind,src=$PWD/runtime/agent,dst=/opt/interva/tests,readonly" \
    "$pdf_test" node /opt/interva/tests/pdf.integration.mjs
