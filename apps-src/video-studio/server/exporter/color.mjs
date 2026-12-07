// HD delivery is BT.709 end to end: RGB composites convert with the BT.709 matrix and every
// encoded stream carries matching matrix, transfer and primaries tags.

export const BT709_COLOR_TAG_ARGS = Object.freeze([
  '-colorspace',
  'bt709',
  '-color_trc',
  'bt709',
  '-color_primaries',
  'bt709',
  '-color_range',
  'tv',
]);

// FFmpeg 7 encoders take transfer/primaries from frame properties, so tags are stamped in the graph.
export const BT709_FRAME_PARAMS = 'setparams=colorspace=bt709:color_trc=bt709:color_primaries=bt709:range=tv';

export const RGB_TO_BT709_YUV420P = `scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,${BT709_FRAME_PARAMS}`;
