#!/bin/bash
# Builds ../av1.mjs and ../av1.wasm. Needs an activated Emscripten SDK (made with 7.0.5), CMake, Ninja and python3.
# WORK is the folder to build in (default: a new temporary one).
set -euo pipefail
here=$(cd "$(dirname "$0")" && (pwd -W 2>/dev/null || pwd))
work=${WORK:-$(mktemp -d)}
[ -d "$work/svt-av1" ] || git clone -q -c core.autocrlf=false https://gitlab.com/AOMediaCodec/SVT-AV1.git "$work/svt-av1"
cd "$work/svt-av1"
git checkout -q "$(cat "$here/SVT_AV1_COMMIT")"
git apply "$here/svt-av1-wasm.patch"
python3 "$here/gen_fallbacks.py" . "$here/asm_symbols_x86.txt" x86

flags="-msimd128 -msse4.1 -I$here/include"
emcmake cmake -G Ninja -S . -B build-web -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DBUILD_APPS=OFF \
  -DBUILD_TESTING=OFF -DSVT_AV1_LTO=OFF -DCMAKE_C_FLAGS="$flags" -DCMAKE_CXX_FLAGS="$flags"
cmake --build build-web --target SvtAv1Enc
exports=_enc_open,_enc_plane,_enc_stride,_enc_headers,_enc_headers_ptr,_enc_encode,_enc_flush,_enc_payload,_enc_out_pts,_enc_out_dts,_enc_out_keyframe,_enc_out_ssim,_enc_close,_enc_import_rgba,_enc_import_p16,_scale_plane,_malloc,_free
emcc "$here/pare_svtav1.c" -I Source/API Bin/Release/libSvtAv1Enc.a -O3 -msimd128 \
  -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createAv1 -sENVIRONMENT=web,worker \
  -sALLOW_MEMORY_GROWTH -sINITIAL_MEMORY=64MB -sMAXIMUM_MEMORY=4GB -sSTACK_SIZE=4MB \
  -sERROR_ON_UNDEFINED_SYMBOLS=0 -sWARN_ON_UNDEFINED_SYMBOLS=0 \
  -sEXPORTED_FUNCTIONS=$exports -sEXPORTED_RUNTIME_METHODS=HEAPU8,stringToNewUTF8 \
  -o "$here/../av1.mjs"
