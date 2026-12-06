import { useState, useRef, useEffect } from "react";
import Webcam from "react-webcam";
import { useRouter } from "next/router";
import * as faceapi from "@vladmandic/face-api";

const CHALLENGE_META = {
  blink: {
    label: "Blink",
    instruction: "Look straight at the camera and BLINK once",
    statusText: "Looking for a natural blink (open → closed → open)...",
  },
  left: {
    label: "Turn Left",
    instruction: "Face the camera, then TURN YOUR HEAD LEFT",
    statusText: "Face forward first, then turn toward your LEFT shoulder...",
  },
  right: {
    label: "Turn Right",
    instruction: "Face the camera, then TURN YOUR HEAD RIGHT",
    statusText: "Face forward first, then turn toward your RIGHT shoulder...",
  },
  smile: {
    label: "Smile",
    instruction: "Keep a neutral face, then SMILE",
    statusText: "Neutral face first, then smile...",
  },
};

const titleFor = (order, idx) =>
  `ANTI-SPOOF CHECK (${idx + 1}/${order.length}): ${CHALLENGE_META[order[idx]].instruction}`;

const dist = (p1, p2) => Math.hypot(p1.x - p2.x, p1.y - p2.y);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nextFrame = () => new Promise((r) => requestAnimationFrame(() => r()));
const median = (arr) => {
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const DETECT_WIDTH = 600;
// Blink used to be analysed at 380px while left/right/smile use 600px. SSD resizes its input to a fixed size
// internally, so 380 gave no speed gain - it only starved the landmark net of eye detail (EAR noise).
const BLINK_DETECT_WIDTH = 640;
const LUMA_SAMPLE = 24;
const MIN_FACE_LUMA = 80;

const NEUTRAL_YAW = [0.80, 1.24];
const BLINK_MAX_MS = 1400;
const NEUTRAL_MAX_AGE_MS = 3800;
const NEUTRAL_MIN_AGE_MS = 130;
const FACE_LOCK_HOLD_MS = 700;
const FACE_LOCK_MIN_SCORE = 0.45;
const FACE_LOCK_MIN_FRAC = 0.14;
const FACE_LOCK_MAX_FRAC = 0.70;
const FACE_LOCK_MAX_JITTER = 0.12;
const STEP_TRANSITION_BUFFER_MS = 500;
const DEFAULT_WINDOW_MS = 20000;
const SESSION_NETWORK_GRACE_MS = 1000;
const BLINK_OPEN_EAR = 0.22;
const BASELINE_WINDOW_MS = 3000;
const BASELINE_MIN_SAMPLES = 4;

// MediaPipe blink sensor (blink step ONLY — every other gesture still uses face-api as before).
// These are CLIENT trigger levels for the dedicated eyeBlink classifier, calibrated per eye from
// the user's own open-eye baseline measured at the start of the blink step. They do NOT replace
// or loosen any server rule: the server still verifies the submitted burst itself, with its own
// blendshape sensor (both-eyes bar 0.50), PAD 0.85, identity and continuity checks, unchanged.
const MP_CLOSED_DELTA = 0.3; // eye counts as closed at baseline + 0.30
const MP_REOPEN_DELTA = 0.12; // eye counts as re-opened at baseline + 0.12
const MP_CLOSED_MIN = 0.52; // absolute floor for the closed trigger
const MP_CLOSED_MAX = 0.78; // absolute cap for the closed trigger
const MP_MAX_EVENT_MS = 1400; // a blink event must complete within this; longer = eyes held shut, not a blink
const MP_CALIB_SAMPLES = 12; // open-eye samples used to calibrate the per-eye baseline
const MP_PEAK_DELTA = 0.4; // an event is only sent if its peak min-eye score reached the
// session's min-eye baseline + 0.40. RELATIVE, not a fixed number: the fixed 0.70 used
// before was calibrated on one session (baseline ~0.27, peaks 0.87/0.79) and would have
// discarded 8 of 9 genuine blinks in another (baseline 0.179/0.173, peaks 0.596–0.725);
// baseline + 0.40 fits both (gate ≈0.58 there, ≈0.67–0.70 in the benchmark session).
// This gate only decides when the client sends a burst — the server verifies it.

const LOCK_BORDER = {
  idle: "border-red-500",
  holding: "border-yellow-400",
  locked: "border-green-500",
};

function computeClientMetrics(landmarks, expressions) {
  const pts = landmarks.positions;
  const leftEAR = (dist(pts[37], pts[41]) + dist(pts[38], pts[40])) / (2.0 * dist(pts[36], pts[39]));
  const rightEAR = (dist(pts[43], pts[47]) + dist(pts[44], pts[46])) / (2.0 * dist(pts[42], pts[45]));
  const ear = (leftEAR + rightEAR) / 2.0;

  const noseTip = pts[30];
  const dLeft = dist(noseTip, pts[1]);
  const dRight = dist(noseTip, pts[15]);
  const yaw = dLeft / (dRight + 1e-6);

  const smile = dist(pts[48], pts[54]) / (dist(pts[3], pts[13]) + 1e-6);
  const happy = expressions?.happy || 0;

  return { ear, yaw, smile, happy };
}

export default function RegisterDoctor() {
  const router = useRouter();

  const [step, setStep] = useState(1);

  const [doctorId, setDoctorId] = useState("");
  const [doctorName, setDoctorName] = useState("");
  const [walletAddress, setWalletAddress] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");

  const [challengeOrder, setChallengeOrder] = useState([]);
  const [challengeIndex, setChallengeIndex] = useState(0);
  const [completedSteps, setCompletedSteps] = useState([]);
  const [statusBanner, setStatusBanner] = useState("");
  const [bottomStatus, setBottomStatus] = useState("");
  const [spoofWarning, setSpoofWarning] = useState("");
  const [liveTelemetry, setLiveTelemetry] = useState("");

  const [loading, setLoading] = useState(false);
  const [modelsLoaded, setModelsLoaded] = useState(false);
  const [error, setError] = useState("");
  const [isLive, setIsLive] = useState(false);
  const [sessionEnded, setSessionEnded] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [lockPhase, setLockPhase] = useState("idle");

  const webcamRef = useRef(null);
  const sessionIdRef = useRef(null);
  const challengeOrderRef = useRef([]);
  const challengeIdxRef = useRef(0);
  const sessionStartedRef = useRef(null);
  const serverWaitMsRef = useRef(0);
  const windowMsRef = useRef(DEFAULT_WINDOW_MS);
  const registrationTokenRef = useRef(null);
  const startingSessionRef = useRef(false);

  const [cameras, setCameras] = useState([]);
  const [cameraId, setCameraId] = useState("");
  const [faceLuma, setFaceLuma] = useState(null);
  const [mirrorFeed, setMirrorFeed] = useState(false);
  const [activeCameraLabel, setActiveCameraLabel] = useState("");
  const mirrorRef = useRef(false);

  // Some cameras/apps (DroidCam, phone front cameras) deliver a horizontally FLIPPED stream. The server's yaw
  // rules assume the normal (un-flipped) orientation, so on such a feed "left" and "right" swap. This flag
  // flips the frames back before detection AND before they are sent to the server.
  // The setting is remembered per REAL camera name (not the dropdown entry, which says "Default camera").
  // DroidCam is known to deliver a flipped image, so it starts ON; every other camera starts OFF.
  // You can still override it with the checkbox, and the choice is remembered.
  const mirrorKey = () => "liveness-mirror:" + (activeCameraLabel || cameraId || "default");

  useEffect(() => {
    let saved = null;
    try {
      saved = window.localStorage.getItem(mirrorKey());
    } catch (e) {}
    const value = saved === null ? /droidcam/i.test(activeCameraLabel) : saved === "1";
    mirrorRef.current = value;
    setMirrorFeed(value);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeCameraLabel, cameraId]);

  const handleMirrorToggle = (checked) => {
    mirrorRef.current = checked;
    setMirrorFeed(checked);
    try {
      window.localStorage.setItem(mirrorKey(), checked ? "1" : "0");
    } catch (e) {}
  };

  const handleUserMedia = async (stream) => {
    try {
      setActiveCameraLabel(stream?.getVideoTracks?.()[0]?.label || "");
    } catch (e) {}
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const validCameras = devices.filter(
        (d) => d.kind === "videoinput" && !/obs|manycam|splitcam|snap camera|xsplit|vcam/i.test(d.label)
      );
      setCameras(validCameras);
    } catch (e) {
      console.error("Camera enumeration failed:", e);
    }
  };

  const handleUserMediaError = (e) => {
    console.error("Camera error:", e);
    setError(
      "Could not access the camera. Allow camera access for this site (the permission icon in the address bar) and make sure a camera is connected, then click Try again."
    );
    setLockPhase("idle");
    setSessionEnded(true);
  };

  const resetSession = () => {
    sessionIdRef.current = null;
    challengeOrderRef.current = [];
    challengeIdxRef.current = 0;
    sessionStartedRef.current = null;
    serverWaitMsRef.current = 0;
    windowMsRef.current = DEFAULT_WINDOW_MS;
    startingSessionRef.current = false;
    setChallengeOrder([]);
    setChallengeIndex(0);
    setCompletedSteps([]);
    setStatusBanner("");
    setBottomStatus("");
    setSpoofWarning("");
    setLiveTelemetry("");
    setFaceLuma(null);
    setLockPhase("idle");
  };

  const handleTryAgain = () => {
    setError("");
    setSpoofWarning("");
    setSessionEnded(false);
    setAttempt((a) => a + 1);
  };

  const videoConstraints = cameraId
    ? { deviceId: { exact: cameraId }, width: { ideal: 1280 }, height: { ideal: 720 } }
    : { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } };

  useEffect(() => {
    const loadBrowserModels = async () => {
      const MODEL_URL = "/models";
      setStatusBanner("Loading AI models...");
      try {
        await Promise.all([
          faceapi.nets.ssdMobilenetv1.loadFromUri(MODEL_URL),
          faceapi.nets.faceLandmark68Net.loadFromUri(MODEL_URL),
          faceapi.nets.faceRecognitionNet.loadFromUri(MODEL_URL),
          faceapi.nets.faceExpressionNet.loadFromUri(MODEL_URL),
        ]);
        setModelsLoaded(true);
        setStatusBanner("");
        console.log("[Browser AI] Models loaded successfully | tfjs backend:", faceapi.tf?.getBackend?.());
      } catch (e) {
        setError("Error loading AI models from public/models.");
        console.error("Model loading error:", e);
      }
    };
    loadBrowserModels();
  }, []);

  const handleCheckIdentity = async (e) => {
    e.preventDefault();
    setLoading(true);
    setError("");

    try {
      const res = await fetch("/api/checkDoctor", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doctorId, doctorName }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      registrationTokenRef.current = null;
      setIsLive(false);
      setSessionEnded(false);
      setStep(2);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (step !== 2 || !modelsLoaded || isLive || sessionEnded) return;

    let cancelled = false;
    resetSession();

    const endSession = () => {
      setLockPhase("idle");
      setSessionEnded(true);
    };

    const userElapsedMs = () => {
      if (!sessionStartedRef.current) return 0;
      return Math.max(0, performance.now() - sessionStartedRef.current - serverWaitMsRef.current);
    };

    const startSession = async () => {
      setStatusBanner("Face locked. Starting secure liveness session...");
      const res = await fetch("/api/startLiveness", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doctorId, doctorName }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Could not start liveness session.");
      if (
        typeof data.sessionId !== "string" ||
        !Array.isArray(data.challenges) ||
        data.challenges.length === 0 ||
        !data.challenges.every((c) => CHALLENGE_META[c])
      ) {
        throw new Error("Unexpected response while starting the liveness session.");
      }

      sessionIdRef.current = data.sessionId;
      challengeOrderRef.current = data.challenges;
      challengeIdxRef.current = 0;
      windowMsRef.current = Number.isFinite(data.windowMs) && data.windowMs > 0 ? data.windowMs : DEFAULT_WINDOW_MS;
      serverWaitMsRef.current = 0;
      sessionStartedRef.current = performance.now();
      setChallengeOrder(data.challenges);
      setChallengeIndex(0);
      setCompletedSteps([]);
      setStatusBanner(titleFor(data.challenges, 0));
      setBottomStatus(CHALLENGE_META[data.challenges[0]].statusText);
    };

    const runDetectionLoop = async () => {
      setStatusBanner("Starting camera...");
      setBottomStatus("Allow camera access and choose your camera. The timer has not started.");

      const rawCanvas = document.createElement("canvas");
      const rawCtx = rawCanvas.getContext("2d");
      const detectCanvas = document.createElement("canvas");
      const detectCtx = detectCanvas.getContext("2d");
      // startCanvas holds the confirmed pre-movement neutral F0 frame
      const startCanvas = document.createElement("canvas");
      const startCtx = startCanvas.getContext("2d");
      // stagingCanvas holds the newest still frame and promotes to startCanvas on the NEXT still frame
      // so F0 is always captured BEFORE any head or mouth motion begins!
      const stagingCanvas = document.createElement("canvas");
      const stagingCtx = stagingCanvas.getContext("2d");
      const peakCanvas = document.createElement("canvas");
      const peakCtx = peakCanvas.getContext("2d");
      const lumaCanvas = document.createElement("canvas");
      lumaCanvas.width = LUMA_SAMPLE;
      lumaCanvas.height = LUMA_SAMPLE;
      const lumaCtx = lumaCanvas.getContext("2d", { willReadFrequently: true });

      const sampleFaceLuma = (b, scale) => {
        lumaCtx.drawImage(rawCanvas, b.x / scale, b.y / scale, b.width / scale, b.height / scale, 0, 0, LUMA_SAMPLE, LUMA_SAMPLE);
        const px = lumaCtx.getImageData(0, 0, LUMA_SAMPLE, LUMA_SAMPLE).data;
        let sum = 0;
        for (let i = 0; i < px.length; i += 4) sum += 0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2];
        return sum / (px.length / 4);
      };

      const trackerOptions = new faceapi.SsdMobilenetv1Options({ minConfidence: 0.25 });

      let startT = null;
      let stagingT = null;
      let blinkDip = null;
      let baselineEar = null;
      let blinkEarHist = [];
      let blinkDebug = "";
      let fpsWindow = [];
      let lastTelemetryAt = 0;
      let earLog = [];
      let detMs = 0;
      let gestureHold = 0;
      let prevYaw = null;
      let prevSmile = null;
      let prevEar = null;
      let lastChallengeId = null;
      let frameCount = 0;
      let networkFailures = 0;
      const MAX_NETWORK_FAILURES = 3;
      let lockSince = null;
      let missCount = 0;
      let notReadyCount = 0;
      let lastLockCenter = null;
      let transitionUntil = 0;

      // ---- MediaPipe blink sensor state (only used while challengeId === "blink") ----
      let mpLandmarker = null;
      let mpLoadState = "idle"; // idle | loading | ready | failed
      let mpBurst = null;
      let mpPhase = "calibrating"; // calibrating | waiting | closed
      let mpBaseSamples = [];
      let mpBaseL = null;
      let mpBaseR = null;
      let mpLastL = null;
      let mpLastR = null;
      let mpClosedT = 0;
      let mpPeakScore = 0;
      let mpOpenT = null;
      let mpPeakT = null;
      let mpOpenFrame = null; // canvas snapshot of the latest open-eye frame (becomes F0)
      let mpPeakFrame = null; // canvas snapshot of the deepest-closure frame (becomes F1)

      const speakInstruction = (text) => {
        if (typeof window !== "undefined" && "speechSynthesis" in window) {
          window.speechSynthesis.cancel();
          const u = new SpeechSynthesisUtterance(text);
          u.rate = 1.05;
          window.speechSynthesis.speak(u);
        }
      };

      const resetGestureState = () => {
        startT = null;
        stagingT = null;
        blinkDip = null;
        baselineEar = null;
        blinkEarHist = [];
        blinkDebug = "";
        gestureHold = 0;
        prevYaw = null;
        prevSmile = null;
        prevEar = null;
        // MediaPipe blink sensor: re-arm and recalibrate for the next attempt/step
        mpBurst = null;
        mpPhase = "calibrating";
        mpBaseSamples = [];
        mpBaseL = null;
        mpBaseR = null;
        mpOpenT = null;
        mpPeakT = null;
        mpPeakScore = 0;
        mpOpenFrame = null;
        mpPeakFrame = null;
      };

      // ---- MediaPipe blink sensor ----
      // Draws the current video frame (same mirror handling as rawCanvas) into a canvas we own.
      const mpDrawFrame = (ctx, canvas) => {
        const v = webcamRef.current?.video;
        if (!v || !v.videoWidth) return false;
        if (canvas.width !== v.videoWidth || canvas.height !== v.videoHeight) {
          canvas.width = v.videoWidth;
          canvas.height = v.videoHeight;
        }
        if (mirrorRef.current) {
          ctx.save();
          ctx.translate(v.videoWidth, 0);
          ctx.scale(-1, 1);
          ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight);
          ctx.restore();
        } else {
          ctx.drawImage(v, 0, 0, v.videoWidth, v.videoHeight);
        }
        return true;
      };

      let mpLastVideoTime = -1;
      const mpTick = () => {
        if (cancelled) return;
        requestAnimationFrame(mpTick);
        if (mpLoadState !== "ready" || !mpLandmarker) return;
        // The sensor only works during the blink step of a live session.
        if (!sessionIdRef.current || challengeOrderRef.current[challengeIdxRef.current] !== "blink") return;
        const v = webcamRef.current?.video;
        if (!v || v.readyState < 2 || !v.videoWidth) return;
        if (v.currentTime === mpLastVideoTime) return; // one inference per camera frame
        mpLastVideoTime = v.currentTime;

        let res;
        try {
          res = mpLandmarker.detectForVideo(v, performance.now());
        } catch (e) {
          return;
        }
        const cats = res?.faceBlendshapes?.[0]?.categories;
        if (!cats) return;
        const sL = cats.find((c) => c.categoryName === "eyeBlinkLeft")?.score;
        const sR = cats.find((c) => c.categoryName === "eyeBlinkRight")?.score;
        if (typeof sL !== "number" || typeof sR !== "number") return;
        mpLastL = sL;
        mpLastR = sR;
        if (mpBurst) return; // a completed burst is waiting for the main loop to submit it

        const now = performance.now();

        // Calibrate this user's open-eye baseline per eye (their open scores are NOT ~0;
        // the benchmark measured 0.295 / 0.244), then set trigger levels relative to it.
        if (mpPhase === "calibrating") {
          if (sL < 0.45 && sR < 0.45) mpBaseSamples.push({ l: sL, r: sR });
          if (mpBaseSamples.length >= MP_CALIB_SAMPLES) {
            mpBaseL = median(mpBaseSamples.map((s) => s.l));
            mpBaseR = median(mpBaseSamples.map((s) => s.r));
            mpPhase = "waiting";
            console.log(
              "[MediaPipe] Blink baseline calibrated | L " + mpBaseL.toFixed(3) + " R " + mpBaseR.toFixed(3)
            );
          }
          return;
        }

        // Snapshot THIS tick's frame BEFORE acting on the scores. v2 fix: v1 drew the
        // peak frame from the live video after inference had already returned, so the
        // "closed" frame sent to the server could be a later, already-reopening frame
        // (server EAR read ~0.28 on it — an open eye). The snapshot is taken from the
        // same camera frame the scores describe, and each frame gets its own canvas.
        const tickCanvas = document.createElement("canvas");
        if (!mpDrawFrame(tickCanvas.getContext("2d"), tickCanvas)) return;

        const closedL = Math.min(MP_CLOSED_MAX, Math.max(MP_CLOSED_MIN, mpBaseL + MP_CLOSED_DELTA));
        const closedR = Math.min(MP_CLOSED_MAX, Math.max(MP_CLOSED_MIN, mpBaseR + MP_CLOSED_DELTA));
        const openL = mpBaseL + MP_REOPEN_DELTA;
        const openR = mpBaseR + MP_REOPEN_DELTA;
        const bothOpen = sL <= openL && sR <= openR;
        const bothClosed = sL >= closedL && sR >= closedR; // a blink moves BOTH eyes; a wink never triggers

        if (mpPhase === "waiting") {
          if (bothOpen) {
            // Keep refreshing the open (F0) frame. There is deliberately NO age limit on it:
            // the user may take as long as they need to START the blink. Only the blink
            // event itself (below) is time-boxed.
            mpOpenFrame = tickCanvas;
            mpOpenT = now;
          } else if (bothClosed && mpOpenT !== null) {
            mpPhase = "closed";
            mpClosedT = now;
            mpPeakScore = Math.min(sL, sR);
            mpPeakFrame = tickCanvas;
            mpPeakT = Math.max(now, mpOpenT + 1);
          }
        } else if (mpPhase === "closed") {
          const score = Math.min(sL, sR);
          if (score > mpPeakScore) {
            mpPeakScore = score;
            mpPeakFrame = tickCanvas;
            mpPeakT = Math.max(now, mpOpenT + 1);
          }
          if (bothOpen) {
            const span = now - mpOpenT;
            // Only a DEEP closure is sent: the peak must clear the RELATIVE gate
            // (this session's min-eye baseline + MP_PEAK_DELTA), otherwise this was
            // a half-blink whose middle frame cannot show a real closure to the server.
            const mpPeakMin = Math.min(mpBaseL, mpBaseR) + MP_PEAK_DELTA;
            if (span >= 40 && span <= MP_MAX_EVENT_MS && mpPeakScore >= mpPeakMin) {
              mpBurst = [
                { canvas: mpOpenFrame, t: mpOpenT },
                { canvas: mpPeakFrame, t: mpPeakT },
                { canvas: tickCanvas, t: Math.max(now, mpPeakT + 1) },
              ];
              console.log(
                "[MediaPipe] Blink captured | span " + Math.round(span) + "ms | peak " + mpPeakScore.toFixed(2)
              );
            } else if (mpPeakScore < mpPeakMin) {
              console.log(
                "[MediaPipe] Blink discarded (peak " + mpPeakScore.toFixed(2) + " < " + mpPeakMin.toFixed(2) + " — not a full closure)"
              );
            }
            // Event finished (accepted above, or too slow/shallow): re-arm for the next blink.
            mpPhase = "waiting";
            mpOpenT = null;
            mpPeakT = null;
            mpOpenFrame = null;
            mpPeakFrame = null;
          } else if (now - mpClosedT > MP_MAX_EVENT_MS) {
            // Eyes held shut too long — that is not a blink. Discard and re-arm.
            mpPhase = "waiting";
            mpOpenT = null;
            mpPeakT = null;
            mpOpenFrame = null;
            mpPeakFrame = null;
          }
        }
      };

      const ensureMpLoaded = async () => {
        if (mpLoadState === "loading" || mpLoadState === "ready") return;
        mpLoadState = "loading";
        try {
          const vision = await import("@mediapipe/tasks-vision");
          const fileset = await vision.FilesetResolver.forVisionTasks("/mediapipe/wasm");
          mpLandmarker = await vision.FaceLandmarker.createFromOptions(fileset, {
            baseOptions: { modelAssetPath: "/models/face_landmarker.task", delegate: "CPU" },
            runningMode: "VIDEO",
            numFaces: 1,
            outputFaceBlendshapes: true,
          });
          mpLoadState = "ready";
          console.log("[MediaPipe] Face Landmarker ready (blink sensor).");
          requestAnimationFrame(mpTick);
        } catch (e) {
          // If the model/wasm files are missing, blink falls back to the original
          // face-api EAR detection below instead of breaking the whole flow.
          mpLoadState = "failed";
          console.error("[MediaPipe] Blink sensor failed to load — falling back to EAR detection:", e);
        }
      };

      // Preload the blink sensor during face-lock, so it is ready whenever blink's turn comes.
      ensureMpLoaded();

      while (!cancelled) {
        const video = webcamRef.current?.video;
        if (!video || video.readyState < 2 || !video.videoWidth) {
          await sleep(100);
          continue;
        }

        try {
          const hasSession = Boolean(sessionIdRef.current);
          const challengeId = hasSession ? challengeOrderRef.current[challengeIdxRef.current] : null;
          if (hasSession && !challengeId) {
            setSpoofWarning("The liveness session is out of sync with the server.");
            setBottomStatus("Click Try again to start a fresh session.");
            endSession();
            break;
          }
          const meta = challengeId ? CHALLENGE_META[challengeId] : null;
          if (challengeId && challengeId !== lastChallengeId) {
            resetGestureState();
            lastChallengeId = challengeId;
            speakInstruction(meta.instruction);
          }

          if (challengeId && userElapsedMs() > windowMsRef.current + SESSION_NETWORK_GRACE_MS) {
            setSpoofWarning(`Time is up — all gestures must be completed within ${Math.round(windowMsRef.current / 1000)} seconds.`);
            setBottomStatus("The liveness session ended. Click Try again to start a fresh session.");
            endSession();
            break;
          }

          if (challengeId && performance.now() < transitionUntil) {
            setLiveTelemetry(`Get ready — next: ${meta.label}`);
            await sleep(30);
            continue;
          }

          const vw = video.videoWidth;
          const vh = video.videoHeight;
          const targetWidth = challengeId === "blink" ? BLINK_DETECT_WIDTH : DETECT_WIDTH;
          const scale = Math.min(1, targetWidth / vw);
          const dw = Math.round(vw * scale);
          const dh = Math.round(vh * scale);
          if (rawCanvas.width !== vw || rawCanvas.height !== vh) {
            rawCanvas.width = startCanvas.width = stagingCanvas.width = peakCanvas.width = vw;
            rawCanvas.height = startCanvas.height = stagingCanvas.height = peakCanvas.height = vh;
          }
          if (detectCanvas.width !== dw || detectCanvas.height !== dh) {
            detectCanvas.width = dw;
            detectCanvas.height = dh;
          }

          if (mirrorRef.current) {
            rawCtx.save();
            rawCtx.translate(vw, 0);
            rawCtx.scale(-1, 1);
            rawCtx.drawImage(video, 0, 0, vw, vh);
            rawCtx.restore();
          } else {
            rawCtx.drawImage(video, 0, 0, vw, vh);
          }
          const now = performance.now();

          // Pass 1: Natural un-clipped frame (prevents bright room lighting from washing out facial features)
          detectCtx.filter = "none";
          detectCtx.drawImage(rawCanvas, 0, 0, dw, dh);

          const needExpr = challengeId === "smile";
          const runPass = async () => {
            const task = faceapi.detectSingleFace(detectCanvas, trackerOptions).withFaceLandmarks();
            return needExpr ? await task.withFaceExpressions() : await task;
          };

          const tDet0 = performance.now();
          let detection = await runPass();

          // Pass 2: Gentle contrast/brightness boost fallback if Pass 1 missed
          if (!detection && !cancelled) {
            detectCtx.filter = "contrast(1.2) brightness(1.15)";
            detectCtx.drawImage(rawCanvas, 0, 0, dw, dh);
            detectCtx.filter = "none";
            detection = await runPass();
          }

          detMs = performance.now() - tDet0;
          if (cancelled) break;

          // Grace debounce: ignore brief 1-5 frame dropouts so UI never toggles in milliseconds
          if (!detection) {
            missCount += 1;
            if (missCount >= 6) {
              if (!hasSession) {
                lockSince = null;
                lastLockCenter = null;
                setLockPhase("idle");
                setBottomStatus("No face found — center your face in front of the camera.");
              }
              setLiveTelemetry("Paused — center your face in front of the screen");
            }
            await nextFrame();
            continue;
          }
          missCount = 0;

          frameCount++;
          fpsWindow.push(now);
          while (fpsWindow.length && now - fpsWindow[0] > 2000) fpsWindow.shift();
          const metrics = computeClientMetrics(detection.landmarks, detection.expressions);
          earLog.push({ ear: metrics.ear, t: now });
          while (earLog.length && now - earLog[0].t > 3000) earLog.shift();
          const box = detection.detection.box;
          const faceFrac = box.width / dw;
          const center = { x: (box.x + box.width / 2) / dw, y: (box.y + box.height / 2) / dh };
          const jitter = lastLockCenter ? Math.hypot(center.x - lastLockCenter.x, center.y - lastLockCenter.y) : 0;
          lastLockCenter = center;

          const yawDelta = prevYaw !== null ? Math.abs(metrics.yaw - prevYaw) : 0;
          const smileDelta = prevSmile !== null ? Math.abs(metrics.smile - prevSmile) : 0;
          const earDelta = prevEar !== null ? Math.abs(metrics.ear - prevEar) : 0;
          prevYaw = metrics.yaw;
          prevSmile = metrics.smile;
          prevEar = metrics.ear;

          // ---- FACE LOCK ----
          if (!hasSession) {
            const luma = sampleFaceLuma(box, scale);
            const score = detection.detection.score;
            setFaceLuma(Math.round(luma));

            const ready =
              score >= FACE_LOCK_MIN_SCORE &&
              faceFrac >= FACE_LOCK_MIN_FRAC &&
              faceFrac <= FACE_LOCK_MAX_FRAC &&
              metrics.yaw >= NEUTRAL_YAW[0] &&
              metrics.yaw <= NEUTRAL_YAW[1] &&
              luma >= MIN_FACE_LUMA &&
              jitter <= FACE_LOCK_MAX_JITTER;
            setLiveTelemetry(
              `Face ${Math.round(score * 100)}% | Yaw ${metrics.yaw.toFixed(2)} | Light ${Math.round(luma)}/255 | Face width ${Math.round(faceFrac * 100)}%`
            );

            if (!ready) {
              notReadyCount += 1;
              if (notReadyCount >= 4) {
                lockSince = null;
                setLockPhase("idle");
                let hint = "Look straight at the screen and hold still.";
                if (luma < MIN_FACE_LUMA) hint = "Too dark — face a window or lamp so your face is evenly lit.";
                else if (faceFrac < FACE_LOCK_MIN_FRAC) hint = "Move closer to the camera.";
                else if (faceFrac > FACE_LOCK_MAX_FRAC) hint = "Move slightly back from the camera.";
                setBottomStatus(hint);
              }
              await nextFrame();
              continue;
            }
            notReadyCount = 0;

            // Pre-seed startCanvas & stagingCanvas during Face Lock so F0 is already crystal clear!
            if (jitter <= 0.02 && yawDelta <= 0.02) {
              startCtx.drawImage(rawCanvas, 0, 0);
              stagingCtx.drawImage(rawCanvas, 0, 0);
            }

            if (lockSince === null) lockSince = performance.now();
            if (performance.now() - lockSince < FACE_LOCK_HOLD_MS) {
              setLockPhase("holding");
              setBottomStatus("Face found — hold still for a moment...");
              await nextFrame();
              continue;
            }

            if (startingSessionRef.current) {
              await sleep(50);
              continue;
            }
            startingSessionRef.current = true;
            setLockPhase("locked");
            setBottomStatus("Face locked. Starting secure session...");
            try {
              await startSession();
            } catch (e) {
              setError(e.message);
              endSession();
              break;
            } finally {
              startingSessionRef.current = false;
            }
            if (cancelled) break;
            transitionUntil = performance.now() + STEP_TRANSITION_BUFFER_MS;
            continue;
          }

          if (frameCount % 10 === 1) setFaceLuma(Math.round(sampleFaceLuma(box, scale)));

          const secondsLeft = Math.max(0, Math.ceil((windowMsRef.current - userElapsedMs()) / 1000));
          if (now - lastTelemetryAt >= 120) {
            lastTelemetryAt = now;
            const fps = fpsWindow.length > 1 ? ((fpsWindow.length - 1) * 1000) / (now - fpsWindow[0]) : 0;
            const earVals = earLog.map((e) => e.ear);
            const earMin = earVals.length ? Math.min(...earVals) : 0;
            const earMax = earVals.length ? Math.max(...earVals) : 0;
            setLiveTelemetry(
              "Face Locked ✓ (" +
                Math.round(detection.detection.score * 100) +
                "%) | EAR: " +
                metrics.ear.toFixed(2) +
                " | Yaw: " +
                metrics.yaw.toFixed(2) +
                " | Smile: " +
                Math.round(metrics.happy * 100) +
                "% | " +
                fps.toFixed(0) +
                " fps (" +
                (faceapi.tf?.getBackend?.() || "?") +
                ", " +
                vw +
                "x" +
                vh +
                "->" +
                dw +
                "px) | face " +
                Math.round(faceFrac * 100) +
                "% | " +
                secondsLeft +
                "s left | EAR 3s " +
                earMin.toFixed(2) +
                "-" +
                earMax.toFixed(2) +
                " | det " +
                Math.round(detMs) +
                "ms" +
                (blinkDebug ? " | " + blinkDebug : "")
            );
          }

          let burst = null;
          if (challengeId === "blink" && mpLoadState !== "failed") {
            // Blink is sensed by MediaPipe (mpTick above), which runs at camera rate and
            // assembles the same 3-frame burst [open, closed, re-opened] this flow has
            // always sent. The face-api EAR branch below now runs ONLY as a fallback if
            // the MediaPipe model failed to load. Server verification is unchanged.
            ensureMpLoaded();
            if (mpBurst) {
              burst = mpBurst;
              mpBurst = null;
            } else {
              blinkDebug =
                mpLoadState !== "ready"
                  ? "loading blink sensor (MediaPipe)..."
                  : mpPhase === "calibrating"
                  ? "calibrating eye-blink baseline..."
                  : "MP blink L " +
                    (mpLastL === null ? "--" : mpLastL.toFixed(2)) +
                    " R " +
                    (mpLastR === null ? "--" : mpLastR.toFixed(2)) +
                    " | " +
                    mpPhase;
              await nextFrame();
              continue;
            }
          } else if (challengeId === "blink") {
            // Robust baseline = median of recent open-eye samples. (Before, ONE first sample seeded the
            // baseline and it only ever moved on "strictly still" frames, so a single noisy reading could
            // set a baseline the real eye could not reach again.)
            if (!blinkDip) {
              if (metrics.ear >= BLINK_OPEN_EAR) blinkEarHist.push({ ear: metrics.ear, t: now });
              blinkEarHist = blinkEarHist.filter((s) => now - s.t <= BASELINE_WINDOW_MS).slice(-10);
              if (blinkEarHist.length < BASELINE_MIN_SAMPLES) {
                blinkDebug = "calibrating open-eye baseline...";
                await nextFrame();
                continue;
              }
              baselineEar = median(blinkEarHist.map((s) => s.ear));
            }

            // Same definitions and numbers as before.
            const isOpen = metrics.ear >= BLINK_OPEN_EAR && metrics.ear >= baselineEar * 0.85;
            const frontal = metrics.yaw >= 0.82 && metrics.yaw <= 1.22;
            const isStillOpen =
              isOpen &&
              metrics.ear >= baselineEar * 0.90 &&
              earDelta <= 0.02 &&
              jitter <= 0.02 &&
              frontal;
            const closedThreshold = Math.min(0.285, baselineEar * 0.80);
            blinkDebug =
              "base " + baselineEar.toFixed(2) + " | closed<" + closedThreshold.toFixed(2) +
              " | F0 " + (startT === null ? "none" : Math.round(now - startT) + "ms") + (blinkDip ? " | DIP" : "");

            if (!blinkDip) {
              // Tier 1 (preferred): strictly still open-eye frame - unchanged.
              // Tier 2 (safety net, same pattern the left/right/smile branch already has for "startT hasn't
              // been initialised yet"): ONLY when there is no F0 yet / F0 is stale, accept an open (>=90% of
              // baseline), frontal, steady frame even if EAR noise broke the frame-to-frame earDelta rule.
              const fallbackOk =
                isOpen &&
                metrics.ear >= baselineEar * 0.90 &&
                frontal &&
                jitter <= 0.02 &&
                (startT === null || now - startT > 900);
              const usable = isStillOpen || fallbackOk;

              if (usable) {
                if (startT === null || now - startT > 900) {
                  startCtx.drawImage(rawCanvas, 0, 0);
                  startT = now;
                } else if (stagingT !== null && now - stagingT >= 80) {
                  // Promote the PREVIOUS open-eye frame to F0 so eyelid closing never blurs F0
                  startCtx.drawImage(stagingCanvas, 0, 0);
                  startT = stagingT;
                }
                stagingCtx.drawImage(rawCanvas, 0, 0);
                stagingT = now;
              } else if (metrics.ear < closedThreshold && startT !== null && now - startT <= 900) {
                // NOTE: the old code rewrote startT = now - 160 when F0 was old, i.e. it sent a timestamp that
                // did not match the image. Timestamps are now always the real capture time.
                blinkDip = { minEar: metrics.ear, t: now };
                peakCtx.drawImage(rawCanvas, 0, 0);
              }
            } else {
              if (metrics.ear < blinkDip.minEar) {
                blinkDip = { minEar: metrics.ear, t: now };
                peakCtx.drawImage(rawCanvas, 0, 0);
              }
              if (now - startT > BLINK_MAX_MS) {
                resetGestureState();
              } else if (isOpen && now - blinkDip.t >= 45 && jitter <= 0.025) {
                burst = [
                  { canvas: startCanvas, t: startT },
                  { canvas: peakCanvas, t: blinkDip.t },
                  { canvas: rawCanvas, t: now },
                ];
              }
            }
          } else {
            // Matches server neutral rules ([0.80, 1.25] for yaw, happy < 0.5 for smile)
            // so your natural 0.89-0.91 Yaw is ALWAYS accepted as neutral!
            const isNeutralPose =
              challengeId === "smile"
                ? metrics.happy < 0.25 && metrics.smile < 0.405 && metrics.yaw >= 0.82 && metrics.yaw <= 1.22
                : metrics.yaw >= 0.82 && metrics.yaw <= 1.22;

            const isStillNeutral =
              isNeutralPose &&
              jitter <= 0.018 &&
              (challengeId === "smile" ? smileDelta <= 0.01 : yawDelta <= 0.022);

            const isGesture =
              challengeId === "left"
                ? metrics.yaw > 1.38
                : challengeId === "right"
                ? metrics.yaw < 0.72
                : metrics.happy > 0.68 || metrics.smile > 0.42;

            blinkDebug =
              (challengeId === "smile"
                ? "smile " + metrics.smile.toFixed(3) + " happy " + metrics.happy.toFixed(2)
                : "yaw " + metrics.yaw.toFixed(2)) +
              " | neutral " + (isNeutralPose ? "Y" : "N") +
              " still " + (isStillNeutral ? "Y" : "N") +
              " jit " + jitter.toFixed(3) +
              " | F0 " + (startT === null ? "none" : Math.round(now - startT) + "ms") +
              (isGesture ? " | GESTURE" : "");

            if (isStillNeutral) {
              if (startT === null) {
                // Capture first still neutral frame immediately so user never gets stuck
                startCtx.drawImage(rawCanvas, 0, 0);
                startT = now;
              } else if (stagingT !== null && now - stagingT >= 90) {
                // Promote the PREVIOUS still frame to startCanvas (1-frame lookback)
                // so when the user begins turning/smiling, F0 is from BEFORE motion started!
                startCtx.drawImage(stagingCanvas, 0, 0);
                startT = stagingT;
              }
              stagingCtx.drawImage(rawCanvas, 0, 0);
              stagingT = now;
              gestureHold = 0;
            } else if (isNeutralPose && startT === null) {
              // Fallback if startT hasn't been initialized yet
              startCtx.drawImage(rawCanvas, 0, 0);
              startT = now;
            } else if (isGesture && startT !== null) {
              const age = now - startT;
              if (age > NEUTRAL_MAX_AGE_MS) {
                setBottomStatus("Face straight ahead briefly, then " + meta.label.toLowerCase());
                startT = null;
                stagingT = null;
                gestureHold = 0;
              } else if (age >= NEUTRAL_MIN_AGE_MS) {
                gestureHold += 1;
                const settled =
                  challengeId === "smile"
                    ? gestureHold >= 2 && jitter <= 0.018 && smileDelta <= 0.015
                    : gestureHold >= 2 || jitter <= 0.02;
                if (settled) {
                  burst = [
                    { canvas: startCanvas, t: startT },
                    { canvas: rawCanvas, t: now },
                  ];
                }
              }
            } else {
              gestureHold = 0;
            }
          }

          if (!burst) {
            await nextFrame();
            continue;
          }

          const frames = burst.map((f) => ({ image: f.canvas.toDataURL("image/jpeg", 0.98), t: f.t }));

          resetGestureState();
          setBottomStatus("Verifying " + meta.label.toUpperCase() + " & Anti-Spoofing on server...");

          let res;
          let data;
          let networkErr = null;
          const reqStart = performance.now();
          try {
            res = await fetch("/api/checkLiveness", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ sessionId: sessionIdRef.current, challenge: challengeId, frames }),
            });
            const body = await res.json().catch(() => null);
            data = body && typeof body === "object" ? body : { passed: false, reason: `Server returned ${res.status}` };
          } catch (e) {
            networkErr = e;
          }
          serverWaitMsRef.current += performance.now() - reqStart;

          if (networkErr) {
            networkFailures++;
            if (networkFailures >= MAX_NETWORK_FAILURES) {
              setSpoofWarning("Cannot reach the verification server. Check the server console, then click Try again.");
              setBottomStatus("Liveness check stopped.");
              endSession();
              break;
            }
            setSpoofWarning("Connection to server lost — retrying...");
            await sleep(1000 * networkFailures);
            continue;
          }
          networkFailures = 0;
          if (cancelled) break;

          if (data.restart) {
            setSpoofWarning(data.reason || "Liveness session ended.");
            setBottomStatus("Click Try again to start a fresh session when you are ready.");
            endSession();
            break;
          }

          if (!res.ok || !data.passed) {
            setSpoofWarning(data.reason || "Server error during liveness check");
            setBottomStatus("Face the screen steadily for a moment, then try again...");
            transitionUntil = performance.now() + 700;
            await sleep(700);
            continue;
          }

          setSpoofWarning("");
          setCompletedSteps(data.completed || []);

          if (data.allDone) {
            cancelled = true;
            setIsLive(true);
            setStatusBanner("✅ Liveness Verified! Matching Face Biometrics...");
            setBottomStatus("Verifying Face Identity with Reference Photo...");
            await verifyFinalFaceMatch(data.proof);
            break;
          }

          const nextIdx = challengeIdxRef.current + 1;
          challengeIdxRef.current = nextIdx;
          transitionUntil = performance.now() + STEP_TRANSITION_BUFFER_MS;
          setChallengeIndex(nextIdx);
          setStatusBanner(titleFor(challengeOrderRef.current, nextIdx));
          setBottomStatus(CHALLENGE_META[challengeOrderRef.current[nextIdx]].statusText);
        } catch (err) {
          console.error("[Liveness Loop Error]:", err);
          await sleep(300);
        }

        await nextFrame();
      }
    };

    runDetectionLoop();

    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, modelsLoaded, isLive, sessionEnded, attempt]);

  const verifyFinalFaceMatch = async (livenessProof) => {
    setLoading(true);
    setError("");
    try {
      const res = await fetch("/api/verifyFace", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ doctorId, livenessProof }),
      });

      const data = await res.json();

      if (data.metrics) {
        console.log("[Face Match] Backend AI Metrics:", data.metrics);
      }

      if (!res.ok || !data.verified) {
        throw new Error(data.error || "Face biometric verification failed.");
      }

      registrationTokenRef.current = data.registrationToken;
      setStatusBanner("🎉 IDENTITY CONFIRMED! Redirecting to Step 3...");
      setBottomStatus("Match Confidence: " + (data.metrics?.matchConfidence || "") + "%");
      setTimeout(() => setStep(3), 1500);
    } catch (err) {
      setError(err.message);
      setIsLive(false);
      setLockPhase("idle");
      setSessionEnded(true);
    } finally {
      setLoading(false);
    }
  };

  const handleCompleteRegistration = async (e) => {
    e.preventDefault();
    if (password.length < 8) {
      setError("Password must be at least 8 characters");
      return;
    }
    if (password !== confirmPassword) {
      setError("Passwords do not match");
      return;
    }
    if (!walletAddress) {
      setError("Please provide wallet address");
      return;
    }

    setLoading(true);
    setError("");

    try {
      const res = await fetch("/api/completeDoctorRegistration", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          doctorId,
          password,
          walletAddress,
          registrationToken: registrationTokenRef.current,
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error);

      registrationTokenRef.current = null;
      alert("Registration Successful!");
      router.push("/loginDoctor");
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  const currentChallengeId = challengeOrder[challengeIndex];

  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-gray-100 p-6">
      <div className="w-full max-w-lg bg-white p-8 rounded-lg shadow-2xl">
        <h1 className="text-2xl font-bold text-center text-teal-700 mb-6">
          {step === 1 && "Step 1: Identity Lookup"}
          {step === 2 && "Step 2: Anti-Spoofing Verification"}
          {step === 3 && "Step 3: Secure Registration"}
        </h1>

        {error && (
          <div className="bg-red-100 border-l-4 border-red-500 text-red-700 p-4 mb-4">
            <p className="font-bold">Error</p>
            <p>{error}</p>
          </div>
        )}

        {step === 1 && (
          <form onSubmit={handleCheckIdentity} className="space-y-4">
            <div>
              <label className="block text-gray-700 font-bold mb-2">Doctor ID</label>
              <input
                type="number"
                className="w-full p-3 border rounded shadow-sm focus:ring-2 focus:ring-teal-500"
                value={doctorId}
                onChange={(e) => setDoctorId(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="block text-gray-700 font-bold mb-2">Full Name</label>
              <input
                type="text"
                className="w-full p-3 border rounded shadow-sm focus:ring-2 focus:ring-teal-500"
                value={doctorName}
                onChange={(e) => setDoctorName(e.target.value)}
                required
              />
            </div>
            <button
              disabled={loading}
              className="w-full bg-teal-600 text-white py-3 rounded hover:bg-teal-700 font-bold transition duration-200"
            >
              {loading ? "Searching..." : "Next"}
            </button>
          </form>
        )}

        {step === 2 && (
          <div className="flex flex-col items-center w-full">
            <>
              {!modelsLoaded && (
                <p className="text-gray-500 font-semibold py-2">Initializing AI Engines...</p>
              )}
              <div className="w-full bg-blue-100 border-l-4 border-blue-600 text-blue-800 p-4 mb-3 text-center rounded">
                <p className="font-bold text-base">
                  {statusBanner || (currentChallengeId ? titleFor(challengeOrder, challengeIndex) : "")}
                </p>
                <div className="flex flex-wrap gap-2 justify-center mt-2">
                  {challengeOrder.map((id, idx) => {
                    const label = CHALLENGE_META[id].label;
                    const done = completedSteps.includes(id);
                    const active = challengeIndex === idx && !isLive;
                    return (
                      <span
                        key={id}
                        className={`px-2.5 py-1 rounded text-xs font-bold ${
                          done
                            ? "bg-green-600 text-white"
                            : active
                            ? "bg-blue-600 text-white animate-pulse"
                            : "bg-gray-200 text-gray-600"
                        }`}
                      >
                        {done ? `✓ ${label}` : `${idx + 1}. ${label}`}
                      </span>
                    );
                  })}
                </div>
              </div>

              {spoofWarning && (
                <div className="w-full bg-red-100 border border-red-400 text-red-700 px-3 py-2 rounded mb-3 text-center text-sm font-bold">
                  {spoofWarning}
                </div>
              )}

              {cameras.length > 1 && (
                <div className="w-full mb-3">
                  <label htmlFor="camera-select" className="block text-xs font-bold text-gray-600 mb-1">
                    Camera
                  </label>
                  <select
                    id="camera-select"
                    className="w-full p-2 border rounded text-sm"
                    value={cameraId}
                    onChange={(e) => setCameraId(e.target.value)}
                  >
                    <option value="">Default camera</option>
                    {cameras.map((c, i) => (
                      <option key={c.deviceId} value={c.deviceId}>
                        {c.label || `Camera ${i + 1}`}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <label className="w-full mb-3 flex items-center gap-2 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={mirrorFeed}
                  disabled={challengeOrder.length > 0 && !sessionEnded}
                  onChange={(e) => handleMirrorToggle(e.target.checked)}
                />
                <span>
                  Flip this camera&apos;s image so &quot;turn left&quot; means YOUR left
                  {activeCameraLabel ? " (camera: " + activeCameraLabel + ")" : ""}.
                  {mirrorFeed ? " Currently ON." : " Currently OFF."} Change it before a session starts, or after
                  clicking Try again.
                </span>
              </label>

              {faceLuma !== null && faceLuma < MIN_FACE_LUMA && (
                <div className="w-full bg-yellow-100 border border-yellow-400 text-yellow-800 px-3 py-2 rounded mb-3 text-center text-sm">
                  {"Face too dark (brightness " + faceLuma + "/255). Face a window or lamp, raise screen brightness, or switch to DroidCam."}
                </div>
              )}

              <div
                className={`relative border-4 ${LOCK_BORDER[isLive ? "locked" : lockPhase]} rounded-lg overflow-hidden mb-3 bg-black`}
              >
                <Webcam
                  key={`${cameraId || "default"}-${attempt}`}
                  audio={false}
                  ref={webcamRef}
                  screenshotFormat="image/jpeg"
                  width={400}
                  height={300}
                  videoConstraints={videoConstraints}
                  onUserMedia={handleUserMedia}
                  onUserMediaError={handleUserMediaError}
                />
                {!isLive && currentChallengeId && (
                  <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
                    <div className="bg-black bg-opacity-75 text-white px-4 py-1.5 rounded-full text-sm font-extrabold tracking-wide shadow-lg">
                      {currentChallengeId === "left" && "Turn slightly toward your LEFT shoulder"}
                      {currentChallengeId === "right" && "Turn slightly toward your RIGHT shoulder"}
                      {currentChallengeId === "smile" && "😊 Neutral first, then SMILE & hold"}
                      {currentChallengeId === "blink" && "👁️ Hold still & BLINK once"}
                    </div>
                  </div>
                )}
                {!isLive ? (
                  <div className="absolute top-2 right-2 bg-black bg-opacity-75 text-white px-3 py-1 rounded text-xs">
                    {challengeOrder.length
                      ? `🔴 Step ${challengeIndex + 1}/${challengeOrder.length}`
                      : "🔴 Aligning — timer not started"}
                  </div>
                ) : (
                  <div className="absolute top-2 right-2 bg-green-600 text-white px-3 py-1 rounded text-xs font-bold">
                    🟢 LIVE VERIFIED
                  </div>
                )}
              </div>

              {liveTelemetry && (
                <p className="text-xs font-mono text-gray-500 mb-2">{liveTelemetry}</p>
              )}

              <div
                className={`w-full py-3 px-4 rounded font-bold text-white text-center transition ${
                  isLive ? "bg-green-600" : "bg-yellow-500"
                }`}
              >
                {bottomStatus ||
                  (!modelsLoaded
                    ? "Loading AI models..."
                    : currentChallengeId
                    ? CHALLENGE_META[currentChallengeId].statusText
                    : "")}
              </div>

              {sessionEnded && !isLive && !loading && (
                <button
                  type="button"
                  onClick={handleTryAgain}
                  className="mt-3 w-full bg-teal-600 text-white py-3 rounded hover:bg-teal-700 font-bold transition duration-200"
                >
                  Try again
                </button>
              )}
            </>
          </div>
        )}

        {step === 3 && (
          <form onSubmit={handleCompleteRegistration} className="space-y-4">
            <div className="bg-green-50 p-4 rounded border border-green-200">
              <h3 className="text-green-800 font-bold">Verification Passed</h3>
              <p className="text-green-700 text-sm">Biometrics & Liveness match Dr. {doctorName}.</p>
            </div>

            <div>
              <label className="block text-gray-700 text-sm font-bold mb-2">Wallet Address</label>
              <input
                type="text"
                placeholder="0x..."
                className="w-full p-3 border rounded"
                value={walletAddress}
                onChange={(e) => setWalletAddress(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="block text-gray-700 text-sm font-bold mb-2">Set Password</label>
              <input
                type="password"
                minLength={8}
                className="w-full p-3 border rounded"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
              />
            </div>
            <div>
              <label className="block text-gray-700 text-sm font-bold mb-2">Confirm Password</label>
              <input
                type="password"
                minLength={8}
                className="w-full p-3 border rounded"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
            </div>
            <button
              disabled={loading}
              className="w-full bg-green-600 text-white py-3 rounded hover:bg-green-700 font-bold"
            >
              {loading ? "Registering..." : "Finalize Registration"}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}