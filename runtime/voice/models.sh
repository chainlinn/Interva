#!/bin/sh
set -eu
base=https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models
archive=sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03.tar.bz2
wget -q --https-only --tries=3 --timeout=40 -O model.tar.bz2 "$base/$archive"
echo '5d02c36d7b44e886b7c8f0d8e051f8713acab96c264bb6ef9e718be39a6a2224  model.tar.bz2' | sha256sum -c -
mkdir -p models
tar -xjf model.tar.bz2 --strip-components=1 --no-same-owner --no-same-permissions -C models --wildcards \
    '*/encoder-epoch-99-avg-1.int8.onnx' '*/decoder-epoch-99-avg-1.onnx' '*/joiner-epoch-99-avg-1.int8.onnx' '*/tokens.txt'
rm model.tar.bz2
wget -q --https-only --tries=3 --timeout=30 -O models/silero_vad.onnx "$base/silero_vad.onnx"
echo '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6  models/silero_vad.onnx' | sha256sum -c -
chmod 644 models/*
