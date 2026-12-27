// The few calls of FFmpeg's decoders that ../../own-decoder.ts needs. One decoder for each module instance.
#include <emscripten/emscripten.h>
#include <libavcodec/avcodec.h>
#include <libavutil/mem.h>
#include <string.h>

static AVCodecContext *ctx;
static AVPacket *packet;
static AVFrame *frame;

/** Starts a decoder ("h264" or "hevc"), with the configuration record of the file or none. 0 when it worked. */
EMSCRIPTEN_KEEPALIVE int dec_open(const char *name, const uint8_t *extra, int size) {
  const AVCodec *codec = avcodec_find_decoder_by_name(name);
  av_log_set_level(AV_LOG_QUIET);
  if (!codec || !(ctx = avcodec_alloc_context3(codec)) || !(packet = av_packet_alloc()) || !(frame = av_frame_alloc())) return -1;
  if (size) {
    if (!(ctx->extradata = av_mallocz(size + AV_INPUT_BUFFER_PADDING_SIZE))) return -1;
    memcpy(ctx->extradata, extra, size);
    ctx->extradata_size = size;
  }
  ctx->thread_count = 1;
  // Frames have to come in the order they are shown, also where the file doesn't say how far they are apart
  ctx->strict_std_compliance = FF_COMPLIANCE_STRICT;
  return avcodec_open2(ctx, codec, NULL);
}

/** Room for a packet of this size, for dec_send */
EMSCRIPTEN_KEEPALIVE uint8_t *dec_room(int size) {
  av_packet_unref(packet);
  return av_new_packet(packet, size) < 0 ? NULL : packet->data;
}

/** Decodes the packet put in dec_room. The number comes back with its frame. */
EMSCRIPTEN_KEEPALIVE int dec_send(int number) {
  packet->pts = packet->dts = number;
  return avcodec_send_packet(ctx, packet);
}

/** No more packets for now: the frames held back come out */
EMSCRIPTEN_KEEPALIVE int dec_drain(void) { return avcodec_send_packet(ctx, NULL); }
/** Ready for packets again, from a keyframe on */
EMSCRIPTEN_KEEPALIVE void dec_reset(void) { avcodec_flush_buffers(ctx); }

/** 1 with the next frame, 0 when there is none yet, below 0 for an error or a kind of frame that isn't 8-bit 4:2:0 */
EMSCRIPTEN_KEEPALIVE int dec_receive(void) {
  int result = avcodec_receive_frame(ctx, frame);
  if (result == AVERROR(EAGAIN) || result == AVERROR_EOF) return 0;
  if (result < 0) return result;
  return frame->format == AV_PIX_FMT_YUV420P || frame->format == AV_PIX_FMT_YUVJ420P ? 1 : -2;
}

EMSCRIPTEN_KEEPALIVE int dec_number(void) { return (int)frame->pts; }
EMSCRIPTEN_KEEPALIVE int dec_width(void) { return frame->width; }
EMSCRIPTEN_KEEPALIVE int dec_height(void) { return frame->height; }
EMSCRIPTEN_KEEPALIVE uint8_t *dec_plane(int plane) { return frame->data[plane]; }
EMSCRIPTEN_KEEPALIVE int dec_stride(int plane) { return frame->linesize[plane]; }

EMSCRIPTEN_KEEPALIVE void dec_close(void) {
  av_frame_free(&frame);
  av_packet_free(&packet);
  avcodec_free_context(&ctx);
}
