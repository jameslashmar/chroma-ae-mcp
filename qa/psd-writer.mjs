// A minimal, dependency-free writer for a layered PSD: 8-bit RGB, one raster layer per entry (each as large as the
// canvas, one flat colour, uncompressed), plus the merged image. Section lengths and padding follow Adobe's file format
// specification (Photoshop and After Effects are strict about them). The smoke test writes one to import it as a comp.
//
//   header (26)                       "8BPS", version 1, 6 reserved, channels 3, height, width, depth 8, mode 3 (RGB)
//   colour mode data                  length 0
//   image resources                   length 0
//   layer and mask information        length, then
//     layer info                      length (even), layer count (int16), the layer records, the channel image data
//     global layer mask info          length 0
//   image data                        compression 0 (raw), then the R, G and B planes of the merged image
//
// A layer record: rectangle (top, left, bottom, right), channel count (4), per channel its id (-1 transparency, 0 R, 1 G, 2 B) and data
// length (2 + w * h), "8BIM" "norm", opacity, clipping, flags, filler, extra data length, then in the extra data the
// layer mask length (0), the blending ranges length (0) and the Pascal-string name padded to a multiple of 4.
// Each layer has a transparency channel (id -1, fully opaque): without one the bottom layer is read as a Photoshop
// "Background" layer and renamed so.

/** @param {{ width: number, height: number, layers: Array<{ name: string, rgb: [number, number, number] }> }} spec  layers bottom to top */
export function writePsd(spec) {
  const { width, height, layers } = spec;
  if (!(width >= 1 && height >= 1) || !layers.length) throw new Error("a PSD needs a size and at least one layer");
  const w = width;
  const h = height;
  const parts = [];
  const u16 = (n) => {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(n);
    return b;
  };
  const i16 = (n) => {
    const b = Buffer.alloc(2);
    b.writeInt16BE(n);
    return b;
  };
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const i32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n);
    return b;
  };

  // Header
  parts.push(Buffer.from("8BPS", "latin1"), u16(1), Buffer.alloc(6), u16(3), u32(h), u32(w), u16(8), u16(3));
  // Colour mode data, image resources: empty
  parts.push(u32(0), u32(0));

  // Layer records and their channel data
  const records = [];
  const channelData = [];
  for (const layer of layers) {
    const name = Buffer.from(layer.name, "latin1");
    if (name.length > 255) throw new Error("layer name too long");
    // Pascal string, the whole (length byte + text) padded to a multiple of 4
    const pascalLen = Math.ceil((1 + name.length) / 4) * 4;
    const pascal = Buffer.alloc(pascalLen);
    pascal.writeUInt8(name.length, 0);
    name.copy(pascal, 1);
    const extra = Buffer.concat([u32(0), u32(0), pascal]);
    const chanLen = 2 + w * h;
    records.push(
      Buffer.concat([
        i32(0), i32(0), i32(h), i32(w),
        u16(4),
        i16(-1), u32(chanLen), i16(0), u32(chanLen), i16(1), u32(chanLen), i16(2), u32(chanLen),
        Buffer.from("8BIM", "latin1"), Buffer.from("norm", "latin1"),
        Buffer.from([255, 0, 0, 0]),
        u32(extra.length),
        extra,
      ])
    );
    channelData.push(u16(0), Buffer.alloc(w * h, 255)); // transparency
    for (let c = 0; c < 3; c++) channelData.push(u16(0), Buffer.alloc(w * h, layer.rgb[c]));
  }
  let layerInfo = Buffer.concat([i16(layers.length), ...records, ...channelData]);
  if (layerInfo.length % 2) layerInfo = Buffer.concat([layerInfo, Buffer.alloc(1)]);
  const layerAndMask = Buffer.concat([u32(layerInfo.length), layerInfo, u32(0)]);
  parts.push(u32(layerAndMask.length), layerAndMask);

  // Merged image: the top layer's colour, raw, planar
  const top = layers[layers.length - 1].rgb;
  parts.push(u16(0), Buffer.alloc(w * h, top[0]), Buffer.alloc(w * h, top[1]), Buffer.alloc(w * h, top[2]));
  return Buffer.concat(parts);
}
