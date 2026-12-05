const VISION = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.22-rc.20250304";
const RUNTIME = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.22.0/dist/";
const AGE_MODEL = "https://huggingface.co/Sam-Apostel/mivolo-v2-age-onnx/resolve/8eb4cd8/mivolo_v2_age.onnx";
const FACE_MODEL = "https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite";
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
  const [{ FilesetResolver, FaceDetector }, ort] = await Promise.all([
    import(`${VISION}/vision_bundle.mjs`),
    import(`${RUNTIME}ort.wasm.min.mjs`),
  ]);
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.wasmPaths = RUNTIME;
  const vision = await FilesetResolver.forVisionTasks(`${VISION}/wasm`);
  const detector = await FaceDetector.createFromOptions(vision, {
    baseOptions: { modelAssetPath: FACE_MODEL },
    runningMode: "IMAGE",
    minDetectionConfidence: 0.65,
  });
  let ageSession;
  try {
    ageSession = await ort.InferenceSession.create(AGE_MODEL, { executionProviders: ["wasm"] });
  } catch (error) {
    detector.close();
    throw error;
  }

  const crop = document.createElement("canvas");
  crop.width = SIZE;
  crop.height = SIZE;
  const context = crop.getContext("2d", { alpha: false, willReadFrequently: true });

  return {
    async predict(frame) {
      const start = performance.now();
      const { detections } = detector.detect(frame);
      const box = detections.reduce((largest, { boundingBox }) => {
        if (!largest || boundingBox.width * boundingBox.height > largest.width * largest.height) {
          return boundingBox;
        }
        return largest;
      }, null);
      const elapsedMs = () => Math.round(performance.now() - start);
      if (!box) return { age: null, face: null, elapsedMs: elapsedMs() };

      const x = Math.max(0, box.originX);
      const y = Math.max(0, box.originY);
      const width = Math.min(frame.width, box.originX + box.width) - x;
      const height = Math.min(frame.height, box.originY + box.height) - y;
      if (Math.min(width, height) < 32) return { age: null, face: null, elapsedMs: elapsedMs() };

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
