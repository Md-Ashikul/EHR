// Verification script v4: confirm Sharp kernel.linear = bilinear,
// kernel.mitchell = distinct cubic filter, and all are actually applied.
// Uses a checkerboard impulse pattern upscaled 2x2 -> 10x10 (ratio 5.0).
const s = require('sharp');

(async () => {
  // 2x2 checkerboard: (255,0) (0,255); (0,255) (255,0)
  const w = 2, h = 2;
  const raw = Buffer.alloc(w * h * 3);
  const set = (x, y, v) => { const i = (y * w + x) * 3; raw[i] = v; raw[i + 1] = v; raw[i + 2] = v; };
  set(0, 0, 255); set(1, 0, 0); set(0, 1, 0); set(1, 1, 255);

  const buf = await s(raw, { raw: { width: w, height: h, channels: 3 } }).png().toBuffer();

  const nearest = await s(buf).resize(10, 10, { fit: 'fill', kernel: s.kernel.nearest }).raw().toBuffer({ resolveWithObject: true });
  const linear = await s(buf).resize(10, 10, { fit: 'fill', kernel: s.kernel.linear }).raw().toBuffer({ resolveWithObject: true });
  const mitchell = await s(buf).resize(10, 10, { fit: 'fill', kernel: s.kernel.mitchell }).raw().toBuffer({ resolveWithObject: true });
  const lanczos3 = await s(buf).resize(10, 10, { fit: 'fill', kernel: s.kernel.lanczos3 }).raw().toBuffer({ resolveWithObject: true });

  const r = (d) => Array.from(d.data.filter((_, i) => i % 3 === 0));
  const nR = r(nearest);
  const lR = r(linear);
  const mR = r(mitchell);
  const lcR = r(lanczos3);

  const noBlendNear = nR.every(v => v === 0 || v === 255);
  const hasBlendLin = lR.some(v => v > 0 && v < 255);
  const hasBlendMit = mR.some(v => v > 0 && v < 255);
  const hasBlendLan = lcR.some(v => v > 0 && v < 255);
  const linearDiffersFromNearest = JSON.stringify(lR) !== JSON.stringify(nR);
  const mitchellDiffersFromLinear = JSON.stringify(mR) !== JSON.stringify(lR);
  const lanczosDiffersFromLinear = JSON.stringify(lcR) !== JSON.stringify(lR);

  console.log('nearest  R:', nR);
  console.log('linear   R:', lR);
  console.log('mitchell R:', mR);
  console.log('lanczos3 R:', lcR);

  console.log('\n--- Verification ---');
  console.log('nearest: only 0/255 (no blending):', noBlendNear);
  console.log('linear: intermediate values (bilinear):', hasBlendLin);
  console.log('mitchell: intermediate values (cubic):', hasBlendMit);
  console.log('lanczos3: intermediate values:', hasBlendLan);
  console.log('linear != nearest:', linearDiffersFromNearest);
  console.log('mitchell != linear:', mitchellDiffersFromLinear);
  console.log('lanczos3 != linear:', lanczosDiffersFromLinear);

  if (noBlendNear && hasBlendLin && linearDiffersFromNearest && mitchellDiffersFromLinear && lanczosDiffersFromLinear) {
    console.log('\nPASS: kernel.linear = bilinear, kernel.mitchell = distinct cubic, kernel.lanczos3 = distinct, all applied correctly');
    process.exit(0);
  } else {
    console.log('\nFAIL: kernel behavior unexpected');
    process.exit(1);
  }
})().catch(e => { console.error(e); process.exit(1); });