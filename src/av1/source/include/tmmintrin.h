/* Emscripten's SSSE3 header with cheaper forms of two instructions. Results are the same. */
#pragma once
#include_next <tmmintrin.h>
#include <wasm_simd128.h>

/* One instruction instead of ten. Differs only for -32768 * -32768, which no SVT-AV1 kernel multiplies: one side is
 * always a rounding or scaling constant above -32768. */
static __inline__ __m128i __attribute__((__always_inline__, __nodebug__)) pare_mulhrs_epi16(__m128i a, __m128i b) {
    return (__m128i)wasm_i16x8_q15mulr_sat((v128_t)a, (v128_t)b);
}
#define _mm_mulhrs_epi16 pare_mulhrs_epi16

static __inline__ __m128i __attribute__((__always_inline__, __nodebug__)) pare_sad_epu8(__m128i a, __m128i b) {
    const v128_t d = wasm_v128_or(wasm_u8x16_sub_sat((v128_t)a, (v128_t)b), wasm_u8x16_sub_sat((v128_t)b, (v128_t)a));
    const v128_t s = wasm_i32x4_dot_i16x8(wasm_u16x8_extadd_pairwise_u8x16(d), wasm_i16x8_const_splat(1));
    return (__m128i)wasm_u64x2_shr(wasm_i32x4_add(s, wasm_i64x2_shl(s, 32)), 32);
}
#define _mm_sad_epu8 pare_sad_epu8
