"use strict";

const video = document.querySelector("#video");
const photo = document.querySelector("#photo");
const photoInput = document.querySelector("#photo-input");
const photoChoose = document.querySelector("#photo-choose");
const photoClear = document.querySelector("#photo-clear");
const stage = document.querySelector(".stage");
const videoWrap = document.querySelector("#video-wrap");
const empty = document.querySelector("#empty");
const faceBox = document.querySelector("#face-box");
const age = document.querySelector("#age");
const feedback = document.querySelector("#feedback");
const faceStatus = document.querySelector("#face-status");
const latency = document.querySelector("#latency");
const cameraState = document.querySelector("#camera-state");
const toggle = document.querySelector("#camera-toggle");
const buttonLabel = document.querySelector("#button-label");
const cameraSelect = document.querySelector("#camera-select");
const mirror = document.querySelector("#mirror");
const mediaDevices = navigator.mediaDevices;
const useBrowserInference = document.documentElement.dataset.inference === "browser";
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d", { alpha: false });
let session;
let photoRequest;
let stream;
let timer;
let cameraListRequest = 0;
const recentAges = [];

async function loadModel(signal) {
  if (!useBrowserInference) {
    await post("/api/load", signal);
    return null;
  }
  const { loadBrowserModel } = await import("./browser-model.mjs");
  return loadBrowserModel();
}

function fitPreview() {
  const width = photo.hidden ? video.videoWidth : photo.width;
  const height = photo.hidden ? video.videoHeight : photo.height;
  if (!width || !height) return;
  const scale = Math.min(stage.clientWidth / width, stage.clientHeight / height);
  videoWrap.style.width = `${width * scale}px`;
  videoWrap.style.height = `${height * scale}px`;
}

function updateMirror() {
  videoWrap.classList.toggle("mirrored", photo.hidden && mirror.checked);
}

async function refreshCameras() {
  if (!mediaDevices?.enumerateDevices) return;
  const request = ++cameraListRequest;
  let devices;
  try {
    devices = await mediaDevices.enumerateDevices();
  } catch {
    return;
  }
  if (request !== cameraListRequest) return;

  const cameras = devices.filter(device => device.kind === "videoinput");
  // Some browsers hide camera IDs again once a temporary permission expires.
  if (cameras.length && cameras.every(camera => !camera.deviceId)) return;

  const selected = cameraSelect.value;
  const options = cameras
    .filter(camera => camera.deviceId && camera.deviceId !== "default")
    .map((camera, index) => new Option(camera.label || `Camera ${index + 1}`, camera.deviceId));
  cameraSelect.replaceChildren(new Option("Default camera", ""), ...options);
  cameraSelect.value = options.some(option => option.value === selected) ? selected : "";
  cameraSelect.disabled = options.length === 0;
}

function resetInput(message = "Waiting for a camera or photo.") {
  session?.abort();
  session = undefined;
  photoRequest?.abort();
  photoRequest = undefined;
  clearTimeout(timer);
  stream?.getTracks().forEach(track => track.stop());
  stream = undefined;
  video.srcObject = null;
  video.hidden = true;
  photo.hidden = true;
  photo.width = 0;
  photoClear.hidden = true;
  mirror.disabled = false;
  updateMirror();
  videoWrap.hidden = true;
  empty.hidden = false;
  faceBox.hidden = true;
  age.textContent = "—";
  faceStatus.textContent = "—";
  latency.textContent = "—";
  recentAges.length = 0;
  cameraState.classList.remove("live");
  cameraState.textContent = "Camera off";
  buttonLabel.textContent = "Start camera";
  feedback.textContent = message;
}

async function post(path, signal, frame) {
  const response = await fetch(path, { method: "POST", body: frame, signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "The local server could not process the request.");
  return result;
}

function showPrediction(result, fromPhoto = false) {
  latency.textContent = `${result.elapsedMs} ms`;
  if (result.age === null || !Number.isFinite(result.age) || !result.face) {
    recentAges.length = 0;
    age.textContent = "—";
    faceStatus.textContent = fromPhoto ? "Not detected" : "Searching";
    faceBox.hidden = true;
    feedback.textContent = fromPhoto ? "No face found. Try a clearer, front-facing photo." : "Look toward the camera in good light.";
    return;
  }

  const [x, y, width, height] = result.face;
  const previous = recentAges.at(-1);
  if (previous && !sameFaceArea(previous.face, result.face)) recentAges.length = 0;
  recentAges.push({ age: result.age, face: result.face });
  if (recentAges.length > 5) recentAges.shift();
  const ordered = recentAges.map(sample => sample.age).sort((a, b) => a - b);
  const median = (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.floor(ordered.length / 2)]) / 2;
  age.textContent = String(Math.max(0, Math.round(median)));
  faceStatus.textContent = "Detected";
  feedback.textContent = fromPhoto ? "Estimate from your photo." : "Live estimate from your camera.";

  faceBox.style.left = `${x * 100}%`;
  faceBox.style.top = `${y * 100}%`;
  faceBox.style.width = `${width * 100}%`;
  faceBox.style.height = `${height * 100}%`;
  faceBox.hidden = false;
}

function sameFaceArea(first, second) {
  const [ax, ay, aw, ah] = first;
  const [bx, by, bw, bh] = second;
  const width = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
  const height = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
  return width * height / (aw * ah + bw * bh - width * height) >= 0.3;
}

async function scan(current, browserModel) {
  if (current.signal.aborted) return;
  try {
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) {
      drawFrame(context, video, video.videoWidth, video.videoHeight);
      const result = await predictFrame(canvas, browserModel, current.signal);
      if (current.signal.aborted) return;
      showPrediction(result);
    }
    timer = setTimeout(() => scan(current, browserModel), 450);
  } catch (error) {
    if (!current.signal.aborted) resetInput(error.message);
  }
}

function drawFrame(target, source, width, height) {
  const scale = Math.min(1, 640 / Math.max(width, height));
  target.canvas.width = Math.max(1, Math.round(width * scale));
  target.canvas.height = Math.max(1, Math.round(height * scale));
  target.drawImage(source, 0, 0, target.canvas.width, target.canvas.height);
}

async function predictFrame(source, browserModel, signal) {
  if (browserModel) return browserModel.predict(source);
  const frame = await new Promise(resolve => source.toBlob(resolve, "image/jpeg", 0.86));
  if (signal.aborted) return;
  if (!frame) throw new Error("The browser could not prepare the image.");
  return post("/api/predict", signal, frame);
}

async function analyzePhoto(file) {
  resetInput("Opening your photo.");
  const current = new AbortController();
  photoRequest = current;
  photoClear.hidden = false;
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    if (!current.signal.aborted) resetInput("This photo could not be opened. Try a JPG, PNG, or WebP file.");
    return;
  }
  try {
    if (current.signal.aborted) return;
    const frame = document.createElement("canvas");
    drawFrame(frame.getContext("2d", { alpha: false }), bitmap, bitmap.width, bitmap.height);
    photo.width = frame.width;
    photo.height = frame.height;
    photo.getContext("2d").drawImage(frame, 0, 0);
    photo.hidden = false;
    videoWrap.hidden = false;
    empty.hidden = true;
    mirror.disabled = true;
    updateMirror();
    fitPreview();
    cameraState.textContent = "Photo selected";
    feedback.textContent = "Loading MiVOLO. The first run downloads about 118 MB.";
    const browserModel = await loadModel(current.signal);
    if (current.signal.aborted) return;
    feedback.textContent = "Analyzing your photo.";
    const result = await predictFrame(frame, browserModel, current.signal);
    if (!current.signal.aborted) showPrediction(result, true);
  } catch (error) {
    if (!current.signal.aborted) feedback.textContent = error.message;
  } finally {
    bitmap.close();
  }
}

async function startCamera({ switching = false } = {}) {
  if (!mediaDevices?.getUserMedia) {
    feedback.textContent = "Open this dashboard at its local address in a browser with camera support.";
    return;
  }
  resetInput();
  const current = new AbortController();
  const deviceId = cameraSelect.value;
  session = current;
  buttonLabel.textContent = "Stop camera";
  cameraState.textContent = switching ? "Switching camera" : "Opening camera";
  feedback.textContent = switching ? "Opening the selected camera." : "Allow camera access to continue.";
  try {
    const videoSettings = { width: { ideal: 1280 }, height: { ideal: 720 } };
    if (deviceId) videoSettings.deviceId = { exact: deviceId };
    const camera = await mediaDevices.getUserMedia({ video: videoSettings, audio: false });
    if (current.signal.aborted) {
      camera.getTracks().forEach(track => track.stop());
      return;
    }
    stream = camera;
    for (const track of camera.getVideoTracks()) {
      track.addEventListener("ended", () => {
        if (session !== current) return;
        resetInput("The camera disconnected. Choose an available camera and start it again.");
        refreshCameras();
      });
    }
    refreshCameras();
    video.srcObject = camera;
    await video.play();
    if (current.signal.aborted) return;
    video.hidden = false;
    videoWrap.hidden = false;
    empty.hidden = true;
    fitPreview();
    cameraState.classList.add("live");
    cameraState.textContent = "Camera on";
    feedback.textContent = "Loading MiVOLO. The first run downloads about 118 MB.";
    const browserModel = await loadModel(current.signal);
    if (current.signal.aborted) return;
    feedback.textContent = "Looking for a face.";
    scan(current, browserModel);
  } catch (error) {
    if (current.signal.aborted) return;
    const cameraErrors = {
      NotAllowedError: "Camera access was denied. Allow it in your browser and try again.",
      NotFoundError: deviceId ? "The selected camera is unavailable. Choose another camera and try again." : "No camera was found. Connect a camera and try again.",
      NotReadableError: "The camera is unavailable. Close other apps using it and try again.",
      OverconstrainedError: "The selected camera is unavailable. Choose another camera and try again.",
    };
    resetInput(cameraErrors[error.name] ?? error.message);
    refreshCameras();
  }
}

toggle.addEventListener("click", () => session ? resetInput() : startCamera());
cameraSelect.addEventListener("change", () => {
  if (!session) return;
  startCamera({ switching: true });
});
photoChoose.addEventListener("click", () => photoInput.click());
photoInput.addEventListener("change", () => {
  const [file] = photoInput.files;
  photoInput.value = "";
  if (file) analyzePhoto(file);
});
photoClear.addEventListener("click", () => {
  resetInput();
  photoChoose.focus();
});
mediaDevices?.addEventListener("devicechange", refreshCameras);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshCameras();
});
mirror.addEventListener("change", updateMirror);
video.addEventListener("resize", fitPreview);
new ResizeObserver(fitPreview).observe(stage);
window.addEventListener("pagehide", () => resetInput());
updateMirror();
refreshCameras();
