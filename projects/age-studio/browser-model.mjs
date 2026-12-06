const RUNTIME = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
const AGE_MODEL = "https://huggingface.co/Sam-Apostel/mivolo-v2-age-onnx/resolve/8eb4cd8/mivolo_v2_age.onnx";
const FACE_MODEL = "https://huggingface.co/opencv/opencv_zoo/resolve/39a1451/models/face_detection_yunet/face_detection_yunet_2023mar.onnx";
const DETECTOR_SIZE = 640;
const SIZE = 384;
const PIXELS = SIZE * SIZE;
const MEAN = [0.485, 0.456, 0.406];
const STD = [0.229, 0.224, 0.225];
let modelPromise;

export function loadBrowserModel() {
  modelPromise ??= initialize().catch(error => {
    modelPromise = undefined;
    console.error("Age Studio model initialization failed", error);
    throw new Error("Could not load the models. Check your connection and start the camera again.");
  });
  return modelPromise;
}

async function initialize() {
  const ort = await import(`${RUNTIME}ort.wasm.min.mjs`);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = RUNTIME;
  const options = { executionProviders: ["wasm"] };
  const detector = await ort.InferenceSession.create(FACE_MODEL, options);
  let ageSession;
  try {
    ageSession = await ort.InferenceSession.create(AGE_MODEL, options);
  } catch (error) {
    await detector.release();
    throw error;
  }

  const detectorCanvas = document.createElement("canvas");
  detectorCanvas.width = DETECTOR_SIZE;
  detectorCanvas.height = DETECTOR_SIZE;
  const detectorContext = detectorCanvas.getContext("2d", { alpha: false, willReadFrequently: true });

  const crop = document.createElement("canvas");
  crop.width = SIZE;
  crop.height = SIZE;
  const context = crop.getContext("2d", { alpha: false, willReadFrequently: true });

  return {
    async predict(frame) {
      const start = performance.now();
      const elapsedMs = () => Math.round(performance.now() - start);
      const box = await detectLargestFace(frame, detectorContext, detector, ort.Tensor);
      if (!box) return { age: null, face: null, elapsedMs: elapsedMs() };
      const { x, y, width, height } = box;

      const scale = SIZE / Math.max(width, height);
      const scaledWidth = Math.round(width * scale);
      const scaledHeight = Math.round(height * scale);
      context.fillStyle = "#000";
      context.fillRect(0, 0, SIZE, SIZE);
      context.drawImage(frame, x, y, width, height,
        Math.floor((SIZE - scaledWidth) / 2), Math.floor((SIZE - scaledHeight) / 2),
        scaledWidth, scaledHeight);
      const rgba = context.getImageData(0, 0, SIZE, SIZE).data;
      const values = new Float32Array(6 * PIXELS);
      for (let channel = 0; channel < 3; channel++) {
        const offset = channel * PIXELS;
        for (let i = 0; i < PIXELS; i++) {
          values[offset + i] = (rgba[4 * i + channel] / 255 - MEAN[channel]) / STD[channel];
        }
        values.fill(-MEAN[channel] / STD[channel], offset + 3 * PIXELS, offset + 4 * PIXELS);
      }
      const input = new ort.Tensor("float32", values, [1, 6, SIZE, SIZE]);
      const { age } = await ageSession.run({ faces_bodies: input });
      return {
        age: age.data[0],
        face: [x / frame.width, y / frame.height, width / frame.width, height / frame.height],
        elapsedMs: elapsedMs(),
      };
    },
  };
}

async function detectLargestFace(frame, context, detector, Tensor) {
  const scale = DETECTOR_SIZE / Math.max(frame.width, frame.height);
  context.fillStyle = "#000";
  context.fillRect(0, 0, DETECTOR_SIZE, DETECTOR_SIZE);
  context.drawImage(frame, 0, 0, Math.round(frame.width * scale), Math.round(frame.height * scale));
  const rgba = context.getImageData(0, 0, DETECTOR_SIZE, DETECTOR_SIZE).data;
  const pixels = DETECTOR_SIZE * DETECTOR_SIZE;
  const bgr = new Float32Array(3 * pixels);
  for (let i = 0; i < pixels; i++) {
    bgr[i] = rgba[i * 4 + 2];
    bgr[pixels + i] = rgba[i * 4 + 1];
    bgr[2 * pixels + i] = rgba[i * 4];
  }
  const output = await detector.run({ input: new Tensor("float32", bgr, [1, 3, DETECTOR_SIZE, DETECTOR_SIZE]) });

  // Decode YuNet's three grids as in OpenCV FaceDetectorYN, then suppress duplicates.
  const candidates = [];
  for (const stride of [8, 16, 32]) {
    const cls = output[`cls_${stride}`].data;
    const obj = output[`obj_${stride}`].data;
    const bbox = output[`bbox_${stride}`].data;
    const columns = DETECTOR_SIZE / stride;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[i])) * Math.min(1, Math.max(0, obj[i])));
      if (score < 0.85) continue;
      const offset = i * 4;
      const width = Math.exp(bbox[offset + 2]) * stride / scale;
      const height = Math.exp(bbox[offset + 3]) * stride / scale;
      const left = (i % columns + bbox[offset]) * stride / scale - width / 2;
      const top = (Math.floor(i / columns) + bbox[offset + 1]) * stride / scale - height / 2;
      const x = Math.max(0, Math.floor(left));
      const y = Math.max(0, Math.floor(top));
      const clippedWidth = Math.min(frame.width, Math.round(left + width)) - x;
      const clippedHeight = Math.min(frame.height, Math.round(top + height)) - y;
      if (Math.min(clippedWidth, clippedHeight) >= 32) {
        candidates.push({ x, y, width: clippedWidth, height: clippedHeight, score });
      }
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  const faces = [];
  for (const box of candidates) {
    if (!faces.some(face => overlap(box, face) > 0.3)) faces.push(box);
  }
  return faces.reduce((largest, box) =>
    !largest || box.width * box.height > largest.width * largest.height ? box : largest, null);
}

function overlap(a, b) {
  const width = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const height = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const intersection = width * height;
  return intersection / (a.width * a.height + b.width * b.height - intersection);
}
