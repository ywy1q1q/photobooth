const PHOTO_COUNT = 4;
const COUNTDOWN_SECONDS = 3;
const PHOTO_WIDTH = 720;
const PHOTO_HEIGHT = 900;
const PAPER_MARGIN = 26;
const PHOTO_GAP = 18;
const PHOTOS_HEIGHT = PHOTO_COUNT * PHOTO_HEIGHT + (PHOTO_COUNT - 1) * PHOTO_GAP;
const PAPER_FOOTER = 110;
const FLASH_HOLD_DURATION = 140;
const GRAIN_AMOUNT = 6;
const CENTER_LIGHT_STRENGTH = 0.64;

const captureScreen = document.querySelector('#capture-screen');
const camera = document.querySelector('#camera');
const cameraButton = document.querySelector('#camera-button');
const cameraButtonText = cameraButton.firstElementChild;
const colorModeButton = document.querySelector('#color-mode');
const cameraStatus = document.querySelector('#camera-status');
const countdown = document.querySelector('#countdown');
const fillLight = document.querySelector('#fill-light');
const shotProgress = document.querySelector('#shot-progress');
const thumbnails = document.querySelectorAll('#progress canvas');
const resultScreen = document.querySelector('#result-screen');
const resultHeading = document.querySelector('#result-heading');
const photoStrip = document.querySelector('#photo-strip');
const resultActions = document.querySelector('#result-actions');
const downloadPhoto = document.querySelector('#download-photo');
const retakeButton = document.querySelector('#retake');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

const cameraStates = {
  idle: ['START', '開啟相機', ''],
  requesting: ['START', '等待相機連線', '請在瀏覽器中允許使用相機。'],
  preview: ['START', '開始拍四張', '準備好後，再按 START 開始連拍。'],
  shooting: ['START', '拍攝中', ''],
  processing: ['START', '正在出片', '四張都拍好了，正在出片。'],
  error: ['RETRY', '重新開啟相機', ''],
};

let session = null;
let stream = null;
let photoUrl = '';

function setCameraState(state, message = cameraStates[state][2]) {
  const [buttonText, buttonLabel] = cameraStates[state];
  const isPreviewing = state === 'preview' || state === 'shooting';
  captureScreen.dataset.state = state;
  camera.setAttribute('aria-hidden', String(!isPreviewing));
  cameraButton.disabled = ['requesting', 'shooting', 'processing'].includes(state);
  colorModeButton.disabled = state === 'shooting' || state === 'processing';
  cameraButtonText.textContent = buttonText;
  cameraButton.setAttribute('aria-label', buttonLabel);
  cameraStatus.textContent = message;
}

function updateProgress(completed, isShooting = false) {
  shotProgress.textContent = `${Math.min(completed + 1, PHOTO_COUNT)}/${PHOTO_COUNT}`;
  thumbnails.forEach((thumbnail, index) => {
    thumbnail.parentElement.classList.toggle('is-current', isShooting && index === completed);
    thumbnail.hidden = index >= completed;
  });
}

function updateCountdown(seconds, shot) {
  const number = document.createElement('span');
  number.className = 'shot-number';
  number.textContent = seconds;
  const label = document.createElement('span');
  label.className = 'visually-hidden';
  label.textContent = `第 ${shot} 張／共 ${PHOTO_COUNT} 張`;
  countdown.replaceChildren(number, label);
}

function delay(ms, signal) {
  signal.throwIfAborted();

  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);

    function cancel() {
      window.clearTimeout(timer);
      reject(signal.reason);
    }

    signal.addEventListener('abort', cancel, { once: true });
  });
}

function stopTracks(mediaStream) {
  mediaStream?.getTracks().forEach((track) => track.stop());
}

function releaseCamera() {
  const previousStream = stream;
  stream = null;
  camera.pause();
  camera.srcObject = null;
  stopTracks(previousStream);
}

function endSession() {
  session?.abort();
  session = null;
  releaseCamera();
}

function clearResult() {
  resultScreen.hidden = true;
  resultActions.hidden = true;
  photoStrip.classList.remove('is-printing');
  photoStrip.removeAttribute('src');
  downloadPhoto.removeAttribute('href');

  if (photoUrl) {
    URL.revokeObjectURL(photoUrl);
    photoUrl = '';
  }
}

function showCapture(state = 'idle', message) {
  clearResult();
  captureScreen.hidden = false;
  countdown.replaceChildren();
  fillLight.classList.remove('is-lighting');
  updateProgress(0);
  thumbnails.forEach((thumbnail) => {
    thumbnail.getContext('2d')?.clearRect(0, 0, thumbnail.width, thumbnail.height);
  });
  setCameraState(state, message);
}

function fail(message) {
  endSession();
  showCapture('error', message);
}

function explainCameraError(error) {
  switch (error.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '相機權限被拒絕。請在瀏覽器的網站設定中允許相機，再重新開啟。';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '找不到可用的相機。請確認相機已連接，再重新開啟。';
    case 'NotReadableError':
    case 'AbortError':
      return '相機無法啟動。請關閉其他使用相機的程式，或重新連接相機後再試。';
    case 'TimeoutError':
      return '等待相機畫面逾時。請確認相機可用後重新開啟。';
    default:
      return '開啟相機時發生問題，請重新開啟。';
  }
}

async function waitForCameraFrame(track, signal, { fresh = false } = {}) {
  const deadline = performance.now() + (fresh ? 2000 : 4000);
  const previousTime = camera.currentTime;
  let framePresented = !fresh;
  const frameRequest = fresh && typeof camera.requestVideoFrameCallback === 'function'
    ? camera.requestVideoFrameCallback(() => { framePresented = true; })
    : null;

  try {
    while (true) {
      signal.throwIfAborted();
      if (track.readyState !== 'live') {
        throw new DOMException('Camera disconnected', 'NotReadableError');
      }
      const hasFrame = framePresented || (frameRequest === null && camera.currentTime > previousTime);
      if (hasFrame && !track.muted && !camera.paused && camera.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && camera.videoWidth && camera.videoHeight) {
        return;
      }
      if (performance.now() >= deadline) {
        throw new DOMException('The camera did not provide a frame', 'TimeoutError');
      }
      await delay(45, signal);
    }
  } finally {
    if (frameRequest !== null) camera.cancelVideoFrameCallback(frameRequest);
  }
}

async function openCamera() {
  if (!window.isSecureContext) {
    fail('瀏覽器需要透過 HTTPS 或 localhost 才能開啟相機。');
    return;
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    fail('目前的瀏覽器無法使用相機，請換用支援相機的瀏覽器再試。');
    return;
  }

  session = new AbortController();
  const { signal } = session;
  const returnFocus = document.activeElement === cameraButton;
  setCameraState('requesting');

  try {
    const requestedStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'user' }, width: { ideal: 1280 }, height: { ideal: 960 } },
    });

    if (signal.aborted) {
      stopTracks(requestedStream);
      return;
    }

    stream = requestedStream;
    const [track] = stream.getVideoTracks();
    if (!track) {
      throw new DOMException('No video track', 'NotFoundError');
    }

    track.addEventListener('ended', () => {
      if (stream === requestedStream) {
        fail('相機連線中斷。請確認相機可用，再重新開啟。');
      }
    }, { signal });

    camera.srcObject = stream;
    await Promise.all([camera.play(), waitForCameraFrame(track, signal)]);
    signal.throwIfAborted();
    setCameraState('preview');
    if (returnFocus && document.activeElement === document.body) cameraButton.focus();
  } catch (error) {
    if (signal.aborted) return;
    fail(explainCameraError(error));
    if (returnFocus && document.activeElement === document.body) cameraButton.focus();
  }
}

function createPhotoPaper() {
  const paper = document.createElement('canvas');
  paper.width = PHOTO_WIDTH + PAPER_MARGIN * 2;
  paper.height = PAPER_MARGIN + PHOTOS_HEIGHT + PAPER_FOOTER;

  const context = paper.getContext('2d', { alpha: false, willReadFrequently: true });
  if (!context) throw new Error('Unable to create the photo canvas');

  context.fillStyle = '#000';
  context.fillRect(0, 0, paper.width, paper.height);
  context.fillStyle = '#f5f5f5';
  context.font = 'italic bold 50px Georgia, serif';
  context.textAlign = 'center';
  context.textBaseline = 'middle';
  context.fillText('Have nice day.', paper.width / 2, paper.height - PAPER_FOOTER / 2);
  return { paper, context };
}

function photoTop(index) {
  return PAPER_MARGIN + index * (PHOTO_HEIGHT + PHOTO_GAP);
}

function drawFrame(context, index) {
  const sourceWidth = camera.videoWidth;
  const sourceHeight = camera.videoHeight;
  const ratio = PHOTO_WIDTH / PHOTO_HEIGHT;
  const cropWidth = Math.min(sourceWidth, sourceHeight * ratio);
  const cropHeight = Math.min(sourceHeight, sourceWidth / ratio);
  const cropLeft = (sourceWidth - cropWidth) / 2;
  const cropTop = (sourceHeight - cropHeight) / 2;

  // Match the viewfinder's centered crop and mirrored display.
  context.save();
  context.translate(PAPER_MARGIN + PHOTO_WIDTH, photoTop(index));
  context.scale(-1, 1);
  context.drawImage(camera, cropLeft, cropTop, cropWidth, cropHeight, 0, 0, PHOTO_WIDTH, PHOTO_HEIGHT);
  context.restore();
}

function drawThumbnail(paper, index) {
  const thumbnail = thumbnails[index];
  thumbnail.getContext('2d')?.drawImage(
    paper, PAPER_MARGIN, photoTop(index), PHOTO_WIDTH, PHOTO_HEIGHT,
    0, 0, thumbnail.width, thumbnail.height,
  );
}

function finishPhoto(context, photoIndex, monochrome) {
  const top = photoTop(photoIndex);
  const image = context.getImageData(PAPER_MARGIN, top, PHOTO_WIDTH, PHOTO_HEIGHT);
  const { data } = image;
  const centerX = (PHOTO_WIDTH - 1) * 0.5;
  const centerY = (PHOTO_HEIGHT - 1) * 0.43;
  const radiusX = PHOTO_WIDTH * 0.56;
  const radiusY = PHOTO_HEIGHT * 0.62;

  for (let y = 0; y < PHOTO_HEIGHT; y += 1) {
    const verticalDistance = ((y - centerY) / radiusY) ** 2;

    for (let x = 0; x < PHOTO_WIDTH; x += 1) {
      const index = (y * PHOTO_WIDTH + x) * 4;
      const red = data[index];
      const green = data[index + 1];
      const blue = data[index + 2];
      const gray = Math.round(red * 0.2126 + green * 0.7152 + blue * 0.0722);
      const horizontalDistance = ((x - centerX) / radiusX) ** 2;
      const falloff = Math.max(0, 1 - horizontalDistance - verticalDistance);
      // Lift midtones under the center light while protecting shadows and highlights.
      const light = CENTER_LIGHT_STRENGTH * falloff ** 2 * (gray / 255);
      const litGray = gray + (255 - gray) * light;
      const grainStrength = Math.min(1, litGray / 32, (255 - litGray) / 72);
      const grain = Math.round((Math.random() * 2 - 1) * GRAIN_AMOUNT * grainStrength);
      data[index] = (monochrome ? litGray : red + (255 - red) * light) + grain;
      data[index + 1] = (monochrome ? litGray : green + (255 - green) * light) + grain;
      data[index + 2] = (monochrome ? litGray : blue + (255 - blue) * light) + grain;
    }
  }

  context.putImageData(image, PAPER_MARGIN, top);
}

function encodePhoto(paper) {
  return new Promise((resolve, reject) => {
    paper.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('Unable to encode the photo strip'));
    }, 'image/png');
  });
}

async function printResult(blob, signal) {
  signal.throwIfAborted();
  photoUrl = URL.createObjectURL(blob);
  photoStrip.src = photoUrl;
  await photoStrip.decode();
  signal.throwIfAborted();

  downloadPhoto.href = photoUrl;
  downloadPhoto.download = `little-moments-${Date.now()}.png`;

  function showActions() {
    if (signal.aborted) return;
    resultActions.hidden = false;
    resultHeading.focus({ preventScroll: true });
  }

  captureScreen.hidden = true;
  resultScreen.hidden = false;
  window.scrollTo(0, 0);

  if (reducedMotion.matches) {
    photoStrip.classList.add('is-printing');
    showActions();
    return;
  }

  photoStrip.addEventListener('animationend', showActions, { once: true, signal });
  photoStrip.classList.add('is-printing');
  await delay(1700, signal);
  if (resultActions.hidden) showActions();
}

async function takeFourPhotos() {
  const { signal } = session;
  const [track] = stream.getVideoTracks();
  const monochrome = captureScreen.dataset.colorMode === 'monochrome';
  setCameraState('shooting');

  try {
    const { paper, context } = createPhotoPaper();
    await waitForCameraFrame(track, signal);

    for (let index = 0; index < PHOTO_COUNT; index += 1) {
      updateProgress(index, true);

      for (let seconds = COUNTDOWN_SECONDS; seconds > 0; seconds -= 1) {
        updateCountdown(seconds, index + 1);
        await delay(1000, signal);
      }

      await waitForCameraFrame(track, signal);
      countdown.replaceChildren();
      fillLight.classList.add('is-lighting');
      await waitForCameraFrame(track, signal, { fresh: true });
      drawFrame(context, index);
      await delay(FLASH_HOLD_DURATION, signal);
      fillLight.classList.remove('is-lighting');
      finishPhoto(context, index, monochrome);
      drawThumbnail(paper, index);
      updateProgress(index + 1);
    }

    releaseCamera();
    setCameraState('processing');
    const blob = await encodePhoto(paper);
    await printResult(blob, signal);
  } catch (error) {
    if (signal.aborted) return;
    const wasProcessing = captureScreen.dataset.state === 'processing';
    fail(wasProcessing ? '照片合成時發生問題，請重新拍攝。' : '相機畫面中斷，請重新開啟相機後再拍一次。');
  }
}

colorModeButton.addEventListener('click', () => {
  const monochrome = captureScreen.dataset.colorMode === 'color';
  const label = monochrome ? '黑白' : '彩色';
  const nextLabel = monochrome ? '彩色' : '黑白';
  captureScreen.dataset.colorMode = monochrome ? 'monochrome' : 'color';
  colorModeButton.textContent = label;
  colorModeButton.setAttribute('aria-label', `${label}，切換為${nextLabel}`);
});

cameraButton.addEventListener('click', () => {
  const { state } = captureScreen.dataset;
  if (state === 'preview') takeFourPhotos();
  else if (state === 'idle' || state === 'error') openCamera();
});

retakeButton.addEventListener('click', () => {
  endSession();
  showCapture();
  cameraButton.focus({ preventScroll: true });
  window.scrollTo(0, 0);
});

document.querySelectorAll('input[name="theme"]').forEach((option) => {
  option.addEventListener('change', () => {
    if (option.checked) document.body.dataset.theme = option.value;
  });
});

window.addEventListener('pagehide', () => {
  endSession();
  showCapture();
});

// Keep the selected appearance consistent when the browser restores form values.
window.addEventListener('pageshow', () => {
  document.body.dataset.theme = document.querySelector('input[name="theme"]:checked').value;
});
