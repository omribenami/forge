// Orders for a workbench on another computer: a stream of frames, each its length (uint32) and then the length of
// a JSON text, the text, and the arrays it refers to. News come back as one JSON text each.
const kinds = { f: Float32Array, u: Uint32Array, w: Uint16Array } as const;
type Kind = keyof typeof kinds;
type Ref = { $: Kind; at: number; n: number };
const pad = (n: number) => (n + 3) & ~3;

export function encode(order: unknown): Uint8Array<ArrayBuffer> {
  const blobs: { at: number; bytes: Uint8Array }[] = [];
  let size = 0;
  const text = new TextEncoder().encode(JSON.stringify(order, (_, v) => {
    const kind = (Object.keys(kinds) as Kind[]).find((k) => v instanceof kinds[k]);
    if (!kind) return v;
    const ref: Ref = { $: kind, at: size, n: v.length };
    blobs.push({ at: size, bytes: new Uint8Array(v.buffer, v.byteOffset, v.byteLength) });
    size = pad(size + v.byteLength);
    return ref;
  }));
  const start = 8 + pad(text.length), out = new Uint8Array(start + size), head = new DataView(out.buffer);
  head.setUint32(0, out.length - 4, true);
  head.setUint32(4, text.length, true);
  out.set(text, 8);
  for (const { at, bytes } of blobs) out.set(bytes, start + at);
  return out;
}

/** Takes the stream in pieces of any size and gives each order when it is complete. */
export function decoder(take: (order: unknown) => void): (piece: Uint8Array) => void {
  let parts: Uint8Array[] = [], have = 0, want = 4;
  const join = () => { const all = new Uint8Array(have); let n = 0; for (const p of parts) { all.set(p, n); n += p.length; } return all; };
  return (piece) => {
    parts.push(piece);
    have += piece.length;
    while (have >= want) {
      let all = join();
      const need = 4 + new DataView(all.buffer).getUint32(0, true);
      if (have < need) { parts = [all]; want = need; return; }
      const n = new DataView(all.buffer).getUint32(4, true), start = 8 + pad(n);
      const order = JSON.parse(new TextDecoder().decode(all.subarray(8, 8 + n)), (_, v) => {
        if (!v || typeof v !== 'object' || !(v.$ in kinds)) return v;
        const { $, at, n: count } = v as Ref, from = start + at;
        return new kinds[$](all.buffer.slice(from, from + count * kinds[$].BYTES_PER_ELEMENT));
      });
      all = all.slice(need);
      parts = all.length ? [all] : [];
      have = all.length;
      want = 4;
      take(order);
    }
  };
}
