import * as ortNamespace from 'onnxruntime-node';
import sharp from 'sharp';
import path from 'path';

const ort = ortNamespace.default || ortNamespace;

// Server-side eye-blink sensor for the BLINK liveness step.
//
// Why this exists: the old blink rule re-measured the burst with face-api's
// 68-landmark EAR on the server. On the target hardware (640x480 VGA webcams,
// face ~28% of frame height) those landmarks barely move when the eyes close —
// fully-closed frames read EAR 0.262–0.288 against the ~0.232 the ratio rule
// required — so the EAR rule is unmeasurable there no matter how the frames are
// timed. This module measures the same 3-frame burst with a dedicated
// eye-state sensor instead: MediaPipe's own blendshape model, run entirely in
// ONNX Runtime (no MediaPipe runtime, no WebGL). It was validated on the
// user's real VGA frames (v3 capture set, 2026-12-01): open/reopen frames
// read max-eye <= 0.372, closed frames read min-eye >= 0.657.
//
// Pipeline (a faithful port of the Python reference in
// workspace/eye-classifier-test/route_a_blendshape_v2.py, which used the
// `uniface` package for the detector/ROI steps):
//   BlazeFace detect (128x128 letterbox, [-1,1] NCHW, SSD anchors, weighted NMS)
//   -> MediaPipe ROI (square, 1.5x detector box, rotated so the eye line is
//      horizontal) -> bilinear warp to 256x256
//   -> face_landmarks_detector.onnx (478 pts, landmarks in CROP pixels)
//   -> 146-landmark subset -> face_blendshapes.onnx -> 52 ARKit scores;
//      eyeBlinkLeft = index 9, eyeBlinkRight = index 10.
//
// Model files in server_models/blendshape/ and their original sources:
//   blazeface.onnx                <- uniface model cache (~/.uniface/models/blazeface.onnx),
//                                    the weights uniface's BlazeFace() downloads/verifies
//   face_landmarks_detector.onnx  <- workspace/eye-classifier-test/face_landmarks_detector.onnx
//                                    (MediaPipe Face Landmarker V2 mesh, 478 pts)
//   face_blendshapes.onnx         <- workspace/eye-classifier-test/face_blendshapes.onnx
//                                    (MediaPipe face blendshapes model, 1.88 MB conversion)

const MODEL_DIR = path.join(process.cwd(), 'server_models', 'blendshape');

const globalBsState = globalThis.__blendshapeState || (globalThis.__blendshapeState = {
  blazeSession: null,
  landmarkSession: null,
  blendshapeSession: null,
  loadingPromise: null,
});

async function getBlendshapeSessions() {
  if (globalBsState.blazeSession && globalBsState.landmarkSession && globalBsState.blendshapeSession) {
    return globalBsState;
  }
  if (globalBsState.loadingPromise) return globalBsState.loadingPromise;

  globalBsState.loadingPromise = (async () => {
    try {
      console.log('[BLENDSHAPE] Loading ONNX models (BlazeFace + landmarks + blendshapes) once...');
      const [blaze, landmarks, blendshapes] = await Promise.all([
        ort.InferenceSession.create(path.join(MODEL_DIR, 'blazeface.onnx')),
        ort.InferenceSession.create(path.join(MODEL_DIR, 'face_landmarks_detector.onnx')),
        ort.InferenceSession.create(path.join(MODEL_DIR, 'face_blendshapes.onnx')),
      ]);
      globalBsState.blazeSession = blaze;
      globalBsState.landmarkSession = landmarks;
      globalBsState.blendshapeSession = blendshapes;
      console.log('[BLENDSHAPE] All blendshape models ready!');
      return globalBsState;
    } catch (e) {
      // Do not cache a failed load: a later attempt may succeed once the
      // models are in place. The caller fails closed either way.
      globalBsState.loadingPromise = null;
      throw e;
    }
  })();

  return globalBsState.loadingPromise;
}

// ---------------------------------------------------------------------------
// BlazeFace anchors + decoding (port of uniface/detection/blazeface.py)
// ---------------------------------------------------------------------------

const BLAZE_INPUT_SIZE = 128;
const BLAZE_CONFIDENCE = 0.5; // uniface BlazeFace default
const BLAZE_NMS_IOU = 0.3; // uniface BlazeFace default
const NUM_KEYPOINTS = 6;

// SsdAnchorsCalculator config for face_detection_short_range (strides 8,16,16,16):
// layers sharing a stride stack their anchors per cell -> 896 anchors at 128px.
function generateFaceAnchors(inputSize) {
  const strides = [8, 16, 16, 16];
  const anchors = [];
  let idx = 0;
  while (idx < strides.length) {
    let last = idx;
    while (last < strides.length && strides[last] === strides[idx]) last += 1;
    const repeats = 2 * (last - idx);
    const cells = inputSize / strides[idx];
    for (let y = 0; y < cells; y++) {
      for (let x = 0; x < cells; x++) {
        for (let r = 0; r < repeats; r++) anchors.push([(x + 0.5) / cells, (y + 0.5) / cells]);
      }
    }
    idx = last;
  }
  if (anchors.length !== 896) throw new Error(`BlazeFace anchors: expected 896, generated ${anchors.length}`);
  return anchors;
}

const FACE_ANCHORS = generateFaceAnchors(BLAZE_INPUT_SIZE);

// MediaPipe's *weighted* NMS: overlapping candidates are score-averaged into
// the winner (boxes and keypoints alike), not discarded.
function weightedNms(detections, iouThreshold) {
  let remaining = detections.slice().sort((a, b) => b[0] - a[0]);
  const output = [];
  while (remaining.length) {
    const top = remaining[0];
    const tx1 = top[1] - top[3] / 2;
    const ty1 = top[2] - top[4] / 2;
    const tx2 = top[1] + top[3] / 2;
    const ty2 = top[2] + top[4] / 2;
    const merge = [];
    const rest = [];
    remaining.forEach((row, i) => {
      const x1 = row[1] - row[3] / 2;
      const y1 = row[2] - row[4] / 2;
      const x2 = row[1] + row[3] / 2;
      const y2 = row[2] + row[4] / 2;
      const inter =
        Math.max(0, Math.min(x2, tx2) - Math.max(x1, tx1)) * Math.max(0, Math.min(y2, ty2) - Math.max(y1, ty1));
      const union = (x2 - x1) * (y2 - y1) + (tx2 - tx1) * (ty2 - ty1) - inter;
      const iou = inter / Math.max(union, 1e-9);
      if (iou > iouThreshold || i === 0) merge.push(row);
      else rest.push(row);
    });
    const totalWeight = merge.reduce((s, r) => s + r[0], 0);
    const blended = top.slice();
    if (totalWeight > 0) {
      for (let j = 1; j < blended.length; j++) {
        blended[j] = merge.reduce((s, r) => s + r[j] * r[0], 0) / totalWeight;
      }
    }
    output.push(blended);
    remaining = rest;
  }
  return output;
}

// ---------------------------------------------------------------------------
// Affine warp with OpenCV warpAffine semantics (bilinear, zero border).
// The matrix passed in is the INVERSE map: dst (x,y) samples src at
// (a*x + b*y + c, d*x + e*y + f). Source is a Uint8 RGB buffer.
// ---------------------------------------------------------------------------

function invertAffine(m) {
  const det = m[0] * m[4] - m[1] * m[3];
  const invDet = 1.0 / det;
  return [
    m[4] * invDet,
    -m[1] * invDet,
    (m[1] * m[5] - m[4] * m[2]) * invDet,
    -m[3] * invDet,
    m[0] * invDet,
    (m[3] * m[2] - m[0] * m[5]) * invDet,
  ];
}

function sampleBilinear(src, w, h, x, y, c) {
  if (x < 0 || y < 0 || x >= w || y >= h) return 0;
  return src[(y * w + x) * 3 + c];
}

function warpAffineBilinear(src, srcW, srcH, inv, dstW, dstH) {
  const dst = new Uint8Array(dstW * dstH * 3);
  for (let y = 0; y < dstH; y++) {
    for (let x = 0; x < dstW; x++) {
      const sx = inv[0] * x + inv[1] * y + inv[2];
      const sy = inv[3] * x + inv[4] * y + inv[5];
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const o = (y * dstW + x) * 3;
      for (let c = 0; c < 3; c++) {
        const v =
          sampleBilinear(src, srcW, srcH, x0, y0, c) * (1 - fx) * (1 - fy) +
          sampleBilinear(src, srcW, srcH, x0 + 1, y0, c) * fx * (1 - fy) +
          sampleBilinear(src, srcW, srcH, x0, y0 + 1, c) * (1 - fx) * fy +
          sampleBilinear(src, srcW, srcH, x0 + 1, y0 + 1, c) * fx * fy;
        dst[o + c] = Math.round(v);
      }
    }
  }
  return dst;
}

// ---------------------------------------------------------------------------
// Pipeline stages
// ---------------------------------------------------------------------------

// BlazeFace on an RGB uint8 image. Returns { bbox: [x1,y1,x2,y2], keypoints:
// [[x,y] x6] } in image pixels for the highest-scoring face (uniface's
// detect() order: weighted-NMS output, best first), or null when no face
// clears the 0.5 confidence threshold.
async function detectFace(rgb, width, height) {
  const { blazeSession } = await getBlendshapeSessions();
  const size = BLAZE_INPUT_SIZE;

  // Aspect-preserving letterbox onto a square canvas, centered (uniface detect()).
  const scale = size / Math.max(height, width);
  const padX = (size - width * scale) / 2.0;
  const padY = (size - height * scale) / 2.0;
  const canvas = warpAffineBilinear(rgb, width, height, invertAffine([scale, 0, padX, 0, scale, padY]), size, size);

  // RGB normalized to [-1, 1], NCHW. (The Python pipeline's canvas is BGR and
  // its preprocess flips channels; the net input is identical.)
  const input = new Float32Array(3 * size * size);
  for (let i = 0; i < size * size; i++) {
    for (let c = 0; c < 3; c++) input[c * size * size + i] = (canvas[i * 3 + c] - 127.5) / 127.5;
  }
  const outputs = await blazeSession.run({
    [blazeSession.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, size, size]),
  });
  const regName = blazeSession.outputNames.includes('regressors') ? 'regressors' : blazeSession.outputNames[0];
  const scoreName = blazeSession.outputNames.includes('scores') ? 'scores' : blazeSession.outputNames[1];
  const regressors = outputs[regName].data;
  const logits = outputs[scoreName].data;

  const rows = [];
  for (let i = 0; i < 896; i++) {
    // MediaPipe's score_clipping_thresh (100) applied before the sigmoid.
    const raw = Math.min(100, Math.max(-100, logits[i]));
    const score = 1.0 / (1.0 + Math.exp(-raw));
    if (score < BLAZE_CONFIDENCE) continue;
    const r = i * 16;
    const anchor = FACE_ANCHORS[i];
    const row = new Array(5 + 2 * NUM_KEYPOINTS);
    row[0] = score;
    row[1] = regressors[r] / size + anchor[0];
    row[2] = regressors[r + 1] / size + anchor[1];
    row[3] = regressors[r + 2] / size;
    row[4] = regressors[r + 3] / size;
    for (let k = 0; k < NUM_KEYPOINTS; k++) {
      row[5 + 2 * k] = regressors[r + 4 + 2 * k] / size + anchor[0];
      row[6 + 2 * k] = regressors[r + 5 + 2 * k] / size + anchor[1];
    }
    rows.push(row);
  }
  if (!rows.length) return null;

  const top = weightedNms(rows, BLAZE_NMS_IOU)[0];

  // Undo the letterbox (uniface postprocess).
  const cx = (top[1] * size - padX) / scale;
  const cy = (top[2] * size - padY) / scale;
  const halfW = (top[3] * size) / scale / 2.0;
  const halfH = (top[4] * size) / scale / 2.0;
  const keypoints = [];
  for (let k = 0; k < NUM_KEYPOINTS; k++) {
    keypoints.push([(top[5 + 2 * k] * size - padX) / scale, (top[6 + 2 * k] * size - padY) / scale]);
  }
  return { bbox: [cx - halfW, cy - halfH, cx + halfW, cy + halfH], keypoints };
}

// MediaPipe ROI from a detector box (uniface roi_from_box, margin 0.25):
// a square with side 1.5x the box's long side, centered on the box, rotated
// so the eye line (keypoints 0 -> 1) is horizontal.
function roiFromBox(bbox, keypoints) {
  const [x1, y1, x2, y2] = bbox;
  const side = 1.5 * Math.max(x2 - x1, y2 - y1);
  const dx = keypoints[1][0] - keypoints[0][0];
  const dy = keypoints[1][1] - keypoints[0][1];
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
  return { cx: (x1 + x2) / 2.0, cy: (y1 + y2) / 2.0, side, angle };
}

// MediaPipe ROI warp (uniface warp_roi): a single bilinear resampling
// straight to the model size, zero-padded outside the image.
function warpRoi(rgb, width, height, roi, size) {
  const scale = size / roi.side;
  const angleRad = (roi.angle * Math.PI) / 180;
  const alpha = scale * Math.cos(angleRad);
  const beta = scale * Math.sin(angleRad);
  // cv2.getRotationMatrix2D((cx, cy), angle, scale), then recentered on the crop.
  const m = [
    alpha,
    beta,
    (1 - alpha) * roi.cx - beta * roi.cy + size / 2.0 - roi.cx,
    -beta,
    alpha,
    beta * roi.cx + (1 - alpha) * roi.cy + size / 2.0 - roi.cy,
  ];
  return warpAffineBilinear(rgb, width, height, invertAffine(m), size, size);
}

// The 146 landmarks (of the 478-point mesh, in CROP pixels) that MediaPipe's
// blendshape model consumes, in order.
const BS_IDX = [
  0, 1, 4, 5, 6, 7, 8, 10, 13, 14, 17, 21, 33, 37, 39, 40, 46, 52, 53, 54, 55, 58, 61, 63, 65, 66, 67, 70, 78, 80, 81,
  82, 84, 87, 88, 91, 93, 95, 103, 105, 107, 109, 127, 132, 133, 136, 144, 145, 146, 148, 149, 150, 152, 153, 154,
  155, 157, 158, 159, 160, 161, 162, 163, 168, 172, 173, 176, 178, 181, 185, 191, 195, 197, 234, 246, 249, 251, 263,
  267, 269, 270, 276, 282, 283, 284, 285, 288, 291, 293, 295, 296, 297, 300, 308, 310, 311, 312, 314, 317, 318, 321,
  323, 324, 332, 334, 336, 338, 356, 361, 362, 365, 373, 374, 375, 377, 378, 379, 380, 381, 382, 384, 385, 386, 387,
  388, 389, 390, 397, 398, 400, 402, 405, 409, 415, 454, 466, 468, 469, 470, 471, 472, 473, 474, 475, 476, 477,
];
const EYE_BLINK_LEFT = 9;
const EYE_BLINK_RIGHT = 10;
const LANDMARK_INPUT_SIZE = 256;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// Score one frame (JPEG/PNG buffer, as decoded from the burst payload) for
// eye closure. Returns { eyeBlinkLeft, eyeBlinkRight } in [0, 1] (0 = eye
// fully open, 1 = fully closed), or null when no face is found in the frame.
// Throws when the models cannot be loaded or inference fails — callers must
// treat that as "verifier unavailable" and fail closed.
export async function getEyeBlinkScores(imageBuffer) {
  const { data, info } = await sharp(imageBuffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const width = info.width;
  const height = info.height;
  let rgb;
  if (info.channels === 3) {
    rgb = data;
  } else if (info.channels === 1) {
    rgb = new Uint8Array(width * height * 3);
    for (let i = 0; i < width * height; i++) {
      rgb[i * 3] = data[i];
      rgb[i * 3 + 1] = data[i];
      rgb[i * 3 + 2] = data[i];
    }
  } else {
    throw new Error(`blendshape-blink: unsupported channel count ${info.channels}`);
  }

  const face = await detectFace(rgb, width, height);
  if (!face) return null;
  const [x1, y1, x2, y2] = face.bbox;
  if (!(x2 > x1 && y2 > y1)) return null;

  const { landmarkSession, blendshapeSession } = await getBlendshapeSessions();
  const roi = roiFromBox(face.bbox, face.keypoints);
  const crop = warpRoi(rgb, width, height, roi, LANDMARK_INPUT_SIZE);

  // Landmark model input: NHWC float32 RGB in [0, 1] (the crop is already RGB).
  const lmInput = new Float32Array(LANDMARK_INPUT_SIZE * LANDMARK_INPUT_SIZE * 3);
  for (let i = 0; i < lmInput.length; i++) lmInput[i] = crop[i] / 255.0;
  const lmOutputs = await landmarkSession.run({
    [landmarkSession.inputNames[0]]: new ort.Tensor('float32', lmInput, [1, LANDMARK_INPUT_SIZE, LANDMARK_INPUT_SIZE, 3]),
  });
  const lmData = lmOutputs[landmarkSession.outputNames[0]].data; // 478 x (x, y, z), crop pixels

  const points = new Float32Array(146 * 2);
  for (let j = 0; j < 146; j++) {
    const src = BS_IDX[j] * 3;
    points[j * 2] = lmData[src];
    points[j * 2 + 1] = lmData[src + 1];
  }
  const bsOutputs = await blendshapeSession.run({
    [blendshapeSession.inputNames[0]]: new ort.Tensor('float32', points, [1, 146, 2]),
  });
  const bsData = bsOutputs[blendshapeSession.outputNames[0]].data; // 52 ARKit scores

  return { eyeBlinkLeft: bsData[EYE_BLINK_LEFT], eyeBlinkRight: bsData[EYE_BLINK_RIGHT] };
}
