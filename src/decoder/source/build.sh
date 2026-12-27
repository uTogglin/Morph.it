#!/bin/bash
# Builds ../decoder.mjs and ../decoder.wasm. Needs an activated Emscripten SDK (made with 7.0.5) and make.
# WORK is the folder to build in (default: a new temporary one).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=${WORK:-$(mktemp -d)}
[ -d "$work/ffmpeg" ] || git clone -q --depth 1 -b n8.0 https://github.com/FFmpeg/FFmpeg.git "$work/ffmpeg"
cd "$work/ffmpeg"
emconfigure ./configure --cc=emcc --cxx=em++ --ar=emar --ranlib=emranlib --nm=emnm --enable-cross-compile --target-os=none \
  --arch=wasm32 --disable-everything --disable-autodetect --disable-programs --disable-doc --disable-network --disable-pthreads \
  --disable-avdevice --disable-avformat --disable-avfilter --disable-swscale --disable-swresample --disable-debug --disable-runtime-cpudetect \
  --disable-stripping --enable-decoder=h264,hevc --optflags=-O3 --extra-cflags="-msimd128"
emmake make -j"$(nproc)" libavcodec/libavcodec.a libavutil/libavutil.a
emcc "$here/decoder.c" -I. libavcodec/libavcodec.a libavutil/libavutil.a -O3 -msimd128 \
  -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createDecoder -sENVIRONMENT=web,worker \
  -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=32MB -sMAXIMUM_MEMORY=2GB -sSTACK_SIZE=1MB -sFILESYSTEM=0 \
  -sEXPORTED_FUNCTIONS=_malloc,_free -sEXPORTED_RUNTIME_METHODS=HEAPU8,stringToNewUTF8 \
  -o "$here/../decoder.mjs"
