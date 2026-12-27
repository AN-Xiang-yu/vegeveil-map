/**
 * A tiny WebGL 1 renderer for the building model of js/storefront.js: two draw calls of flat-shaded triangles (the
 * neighbours see-through over the rest), a soft light from the camera's upper left, a faint rim light for the jelly look and a round base that fades out at its edge.
 * The camera orbits the venue's point; it sways slowly around the shop's facade unless motion is reduced, and a drag
 * (or the arrow keys) turns it. It draws only while started and only when something changed, at most about 30 times
 * a second, and gives its GPU memory back on dispose().
 */
import { KIND } from './storefront.js';

/**
 * @typedef {import('./storefront.js').StorefrontMesh} StorefrontMesh
 * @typedef {[number, number, number]} Rgb A colour, each channel 0..1.
 * @typedef {{ground: Rgb, context: Rgb, contextRoof: Rgb, wall: Rgb, roofBand: Rgb, roof: Rgb, floor: Rgb, shop: Rgb,
 *   outline: Rgb}} Palette
 * @typedef {{x: number, y: number, facing: number}} PinSpot Where the shop's pin is on the canvas, in CSS pixels, and
 *   how much its facade faces the camera (-1..1).
 * @typedef {{fit: number, sway: boolean, frameGap: number, swings: number, onFrame?: (pin: PinSpot) => void}} ViewOptions
 *   fit is the radius in metres the camera frames; sway turns the slow automatic swing on; frameGap is the shortest
 *   time between two frames of the swing in ms; swings is how many swings there and back it makes before it rests
 *   (Infinity for no end; a drag starts the count again); onFrame hears where the pin is after every frame.
 * @typedef {{setMesh: (mesh: StorefrontMesh) => void, setPalette: (palette: Palette) => void, start: () => void,
 *   stop: () => void, resize: () => void, turn: (yaw: number, pitch: number) => void, dispose: () => void,
 *   frameMs: () => number}} ModelView
 */

/** Field of view of the camera, in radians. @type {number} */
const FOV = (30 * Math.PI) / 180;
/** Lowest and highest camera pitch, in radians above the ground. @type {[number, number]} */
const PITCH_RANGE = [(12 * Math.PI) / 180, (72 * Math.PI) / 180];
/** Starting pitch. @type {number} */
const PITCH_START = (46 * Math.PI) / 180;
/** The camera starts this far round from straight in front of the shop, in radians, for a three-quarter view. @type {number} */
const YAW_OFFSET = (22 * Math.PI) / 180;
/** Half the width of the automatic swing, in radians. @type {number} */
const SWAY_WIDTH = (34 * Math.PI) / 180;
/** Seconds of one full swing there and back. @type {number} */
const SWAY_PERIOD = 26;
/** After a drag the swing waits this long before it starts again, in ms. @type {number} */
const SWAY_REST = 3500;
/** How see-through the neighbouring blocks are drawn (1 = solid). @type {number} */
const CONTEXT_ALPHA = 0.4;
/** How strongly the outline of the venue's block is drawn (1 = solid). @type {number} */
const OUTLINE_ALPHA = 0.55;
/** Material id of the outline's vertices (after the ids of js/storefront.js KIND). @type {number} */
const OUTLINE = 8;
/** The light comes from the camera's upper left: this many radians to the left of it, seen from above. @type {number} */
const LIGHT_TURN = 0.7;
/** How high the light stands: the up part of its direction (the rest lies flat). @type {number} */
const LIGHT_UP = 0.83;

/** @type {string} */
const VERTEX_SHADER = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute float aKind;
uniform mat4 uViewProj;
uniform vec3 uColors[9];
varying vec3 vColor;
varying vec3 vNormal;
varying vec3 vWorld;
varying float vGround;
varying float vContext;
varying float vOutline;
void main() {
  int kind = int(aKind + 0.5);
  vec3 color = uColors[0];
  for (int i = 1; i < 9; i++) {
    if (i == kind) color = uColors[i];
  }
  vColor = color;
  vNormal = aNormal;
  vWorld = aPosition;
  vGround = kind == 0 ? 1.0 : 0.0;
  vContext = kind == 1 || kind == 2 ? 1.0 : 0.0;
  vOutline = kind == 8 ? 1.0 : 0.0;
  gl_Position = uViewProj * vec4(aPosition, 1.0);
}`;

/** @type {string} */
const FRAGMENT_SHADER = `
precision mediump float;
uniform vec3 uLight;
uniform vec3 uEye;
uniform float uRadius;
uniform float uContextAlpha;
uniform float uOutlineAlpha;
varying vec3 vColor;
varying vec3 vNormal;
varying vec3 vWorld;
varying float vGround;
varying float vContext;
varying float vOutline;
void main() {
  if (vOutline > 0.5) {
    gl_FragColor = vec4(vColor * uOutlineAlpha, uOutlineAlpha);
    return;
  }
  vec3 n = normalize(vNormal);
  float diffuse = max(dot(n, normalize(uLight)), 0.0);
  vec3 toEye = normalize(uEye - vWorld);
  float rim = pow(1.0 - max(dot(n, toEye), 0.0), 3.0);
  vec3 color = vColor * (0.7 + 0.34 * diffuse) + vec3(rim * 0.12);
  if (vGround < 0.5 && n.z < 0.5) color *= mix(0.86, 1.0, smoothstep(0.0, 5.0, vWorld.z));
  float alpha = 1.0;
  if (vGround > 0.5) alpha = 1.0 - smoothstep(0.72, 1.0, length(vWorld.xy) / uRadius);
  if (vContext > 0.5) alpha = uContextAlpha * (1.0 - 0.5 * smoothstep(0.75, 1.0, length(vWorld.xy) / uRadius));
  gl_FragColor = vec4(min(color, vec3(1.0)) * alpha, alpha);
}`;

/**
 * Multiply two 4x4 matrices stored column by column.
 * @param {Float32Array} a Left matrix.
 * @param {Float32Array} b Right matrix.
 * @returns {Float32Array} a times b.
 */
export function multiply(a, b) {
  /** @type {Float32Array} */
  const out = new Float32Array(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      /** @type {number} */
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[col * 4 + k];
      out[col * 4 + row] = sum;
    }
  }
  return out;
}

/**
 * Make a perspective projection matrix.
 * @param {number} fov Vertical field of view in radians.
 * @param {number} aspect Width over height.
 * @param {number} near Near plane distance.
 * @param {number} far Far plane distance.
 * @returns {Float32Array} The matrix.
 */
export function perspective(fov, aspect, near, far) {
  /** @type {number} */
  const f = 1 / Math.tan(fov / 2);
  /** @type {Float32Array} */
  const out = new Float32Array(16);
  out[0] = f / aspect;
  out[5] = f;
  out[10] = (far + near) / (near - far);
  out[11] = -1;
  out[14] = (2 * far * near) / (near - far);
  return out;
}

/**
 * Make a view matrix for a camera at an eye point looking at a target, with z up.
 * @param {Rgb} eye The camera.
 * @param {Rgb} target The point looked at.
 * @returns {Float32Array} The matrix.
 */
export function lookAt(eye, target) {
  /** @type {Rgb} */
  const f = [target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]];
  /** @type {number} */
  const fl = Math.hypot(f[0], f[1], f[2]) || 1;
  f[0] /= fl;
  f[1] /= fl;
  f[2] /= fl;
  /** @type {Rgb} */
  const s = [f[1], -f[0], 0];
  /** @type {number} */
  const sl = Math.hypot(s[0], s[1]) || 1;
  s[0] /= sl;
  s[1] /= sl;
  /** @type {Rgb} */
  const u = [s[1] * f[2] - s[2] * f[1], s[2] * f[0] - s[0] * f[2], s[0] * f[1] - s[1] * f[0]];
  /** @type {Float32Array} */
  const out = new Float32Array(16);
  out[0] = s[0];
  out[4] = s[1];
  out[8] = s[2];
  out[1] = u[0];
  out[5] = u[1];
  out[9] = u[2];
  out[2] = -f[0];
  out[6] = -f[1];
  out[10] = -f[2];
  out[12] = -(s[0] * eye[0] + s[1] * eye[1] + s[2] * eye[2]);
  out[13] = -(u[0] * eye[0] + u[1] * eye[1] + u[2] * eye[2]);
  out[14] = f[0] * eye[0] + f[1] * eye[1] + f[2] * eye[2];
  out[15] = 1;
  return out;
}

/**
 * Compile one shader.
 * @param {WebGLRenderingContext} gl The context.
 * @param {number} type gl.VERTEX_SHADER or gl.FRAGMENT_SHADER.
 * @param {string} source The source.
 * @returns {WebGLShader | null} The shader, or null when it did not compile.
 */
function compile(gl, type, source) {
  /** @type {WebGLShader | null} */
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (gl.getShaderParameter(shader, gl.COMPILE_STATUS)) return shader;
  gl.deleteShader(shader);
  return null;
}

/**
 * Start a model view on a canvas. Nothing is drawn until setMesh() and start().
 * @param {HTMLCanvasElement} canvas The canvas; its CSS size sets the drawing size.
 * @param {Palette} palette The colours.
 * @param {ViewOptions} options Framing, swing and the pin callback.
 * @returns {ModelView | null} The view, or null when WebGL is not available.
 */
export function createModelView(canvas, palette, options) {
  /** @type {WebGLRenderingContext | null} */
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true, powerPreference: 'low-power', preserveDrawingBuffer: false });
  if (!gl) return null;
  /** @type {WebGLShader | null} */
  const vs = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
  /** @type {WebGLShader | null} */
  const fs = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
  /** @type {WebGLProgram | null} */
  const program = gl.createProgram();
  if (!vs || !fs || !program) return null;
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return null;
  /** @type {WebGLBuffer | null} */
  const buffer = gl.createBuffer();
  /** @type {number} */
  const aPosition = gl.getAttribLocation(program, 'aPosition');
  /** @type {number} */
  const aNormal = gl.getAttribLocation(program, 'aNormal');
  /** @type {number} */
  const aKind = gl.getAttribLocation(program, 'aKind');
  /** @type {WebGLUniformLocation | null} */
  const uViewProj = gl.getUniformLocation(program, 'uViewProj');
  /** @type {WebGLUniformLocation | null} */
  const uColors = gl.getUniformLocation(program, 'uColors');
  /** @type {WebGLUniformLocation | null} */
  const uLight = gl.getUniformLocation(program, 'uLight');
  /** @type {WebGLUniformLocation | null} */
  const uEye = gl.getUniformLocation(program, 'uEye');
  /** @type {WebGLUniformLocation | null} */
  const uRadius = gl.getUniformLocation(program, 'uRadius');
  /** @type {WebGLUniformLocation | null} */
  const uContextAlpha = gl.getUniformLocation(program, 'uContextAlpha');
  /** @type {WebGLUniformLocation | null} */
  const uOutlineAlpha = gl.getUniformLocation(program, 'uOutlineAlpha');

  /** @type {{mesh: StorefrontMesh | null, count: number, colors: Float32Array, yaw: number, base: number, pitch: number,
   *   running: boolean, raf: number, last: number, dirty: boolean, heldUntil: number, swayStart: number, width: number,
   *   height: number, frameMs: number, lost: boolean, lineCount: number}} */
  const view = { mesh: null, count: 0, colors: new Float32Array(27), lineCount: 0, yaw: 0, base: 0, pitch: PITCH_START, running: false, raf: 0, last: 0, dirty: true, heldUntil: 0, swayStart: 0, width: 0, height: 0, frameMs: 0, lost: false };

  /**
   * Put a palette into the colour uniform, one colour per material id.
   * @param {Palette} next The colours.
   * @returns {void}
   */
  function setPalette(next) {
    /** @type {Rgb[]} */
    const byKind = [];
    byKind[KIND.GROUND] = next.ground;
    byKind[KIND.CONTEXT_WALL] = next.context;
    byKind[KIND.CONTEXT_ROOF] = next.contextRoof;
    byKind[KIND.WALL] = next.wall;
    byKind[KIND.ROOF_BAND] = next.roofBand;
    byKind[KIND.ROOF] = next.roof;
    byKind[KIND.FLOOR] = next.floor;
    byKind[KIND.SHOP] = next.shop;
    byKind[OUTLINE] = next.outline;
    byKind.forEach((rgb, i) => view.colors.set(rgb, i * 3));
    view.dirty = true;
    wake();
  }

  /**
   * Load a model into the GPU and aim the camera at its shop facade.
   * @param {StorefrontMesh} mesh The model.
   * @returns {void}
   */
  function setMesh(mesh) {
    if (view.lost) return;
    /** @type {Float32Array} */
    const lineCount = mesh.lines.length / 3;
    /** @type {Float32Array} */
    const data = new Float32Array((mesh.count + lineCount) * 7);
    for (let i = 0; i < mesh.count; i += 1) {
      data.set(mesh.positions.subarray(i * 3, i * 3 + 3), i * 7);
      data.set(mesh.normals.subarray(i * 3, i * 3 + 3), i * 7 + 3);
      data[i * 7 + 6] = mesh.kinds[i];
    }
    /* the outline after the triangles: its own material, a normal that points up */
    for (let i = 0; i < lineCount; i += 1) {
      /** @type {number} */
      const at = (mesh.count + i) * 7;
      data.set(mesh.lines.subarray(i * 3, i * 3 + 3), at);
      data[at + 5] = 1;
      data[at + 6] = OUTLINE;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    view.mesh = mesh;
    view.count = mesh.count;
    view.lineCount = lineCount;
    view.base = Math.atan2(mesh.facade.ny, mesh.facade.nx) + YAW_OFFSET;
    view.yaw = view.base;
    view.pitch = PITCH_START;
    view.swayStart = performance.now();
    view.dirty = true;
    wake();
  }

  /**
   * Match the drawing size to the canvas's CSS size (at most two device pixels per CSS pixel).
   * @returns {void}
   */
  function resize() {
    /** @type {number} */
    const ratio = Math.min(2, window.devicePixelRatio || 1);
    /** @type {number} */
    const w = Math.max(1, Math.round(canvas.clientWidth * ratio));
    /** @type {number} */
    const h = Math.max(1, Math.round(canvas.clientHeight * ratio));
    if (w === view.width && h === view.height) return;
    canvas.width = w;
    canvas.height = h;
    view.width = w;
    view.height = h;
    view.dirty = true;
    wake();
  }

  /**
   * Work out the camera: its eye point, the point it looks at and the matrix of both with the projection.
   * @returns {{eye: Rgb, viewProj: Float32Array}} The camera.
   */
  function camera() {
    /** @type {StorefrontMesh} */
    const mesh = /** @type {StorefrontMesh} */ (view.mesh);
    /** @type {number} */
    const tall = Math.min(mesh.height, 36);
    /** @type {Rgb} */
    const target = [mesh.facade.px * 0.35, mesh.facade.py * 0.35, tall * 0.4];
    /** @type {number} */
    const aspect = view.width / view.height;
    /** @type {number} */
    const sphere = Math.hypot(options.fit, tall * 0.6);
    /** @type {number} */
    const distance = sphere / Math.sin((FOV * Math.min(1, aspect)) / 2);
    /** @type {Rgb} */
    const eye = [
      target[0] + Math.cos(view.yaw) * Math.cos(view.pitch) * distance,
      target[1] + Math.sin(view.yaw) * Math.cos(view.pitch) * distance,
      target[2] + Math.sin(view.pitch) * distance,
    ];
    return { eye, viewProj: multiply(perspective(FOV, aspect, distance * 0.2, distance * 3), lookAt(eye, target)) };
  }

  /**
   * Draw one frame and tell the page where the pin is.
   * @returns {void}
   */
  function draw() {
    if (!view.mesh || view.lost || !view.width) return;
    /** @type {number} */
    const t0 = performance.now();
    /** @type {{eye: Rgb, viewProj: Float32Array}} */
    const cam = camera();
    gl.viewport(0, 0, view.width, view.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(aPosition);
    gl.vertexAttribPointer(aPosition, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(aNormal);
    gl.vertexAttribPointer(aNormal, 3, gl.FLOAT, false, 28, 12);
    gl.enableVertexAttribArray(aKind);
    gl.vertexAttribPointer(aKind, 1, gl.FLOAT, false, 28, 24);
    gl.uniformMatrix4fv(uViewProj, false, cam.viewProj);
    gl.uniform3fv(uColors, view.colors);
    /** @type {number} */
    const flat = Math.sqrt(1 - LIGHT_UP * LIGHT_UP);
    gl.uniform3fv(uLight, [Math.cos(view.yaw - LIGHT_TURN) * flat, Math.sin(view.yaw - LIGHT_TURN) * flat, LIGHT_UP]);
    gl.uniform3fv(uEye, cam.eye);
    gl.uniform1f(uRadius, view.mesh.radius);
    gl.uniform1f(uContextAlpha, CONTEXT_ALPHA);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    /* the base and the venue's block solid, then the neighbours see-through over them (no depth writes, so a
       neighbour in front lets the venue show through and one behind it is hidden by it) */
    gl.uniform1f(uOutlineAlpha, OUTLINE_ALPHA);
    gl.depthMask(true);
    /* the faces sit a hair behind the outline, so the outline on their edges is not lost to them */
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 1);
    gl.drawArrays(gl.TRIANGLES, 0, view.mesh.contextFirst);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    if (view.lineCount) gl.drawArrays(gl.LINES, view.count, view.lineCount);
    gl.depthMask(false);
    if (view.count > view.mesh.contextFirst) gl.drawArrays(gl.TRIANGLES, view.mesh.contextFirst, view.count - view.mesh.contextFirst);
    gl.depthMask(true);
    view.dirty = false;
    view.frameMs = performance.now() - t0;
    if (options.onFrame) options.onFrame(pinSpot(cam));
  }

  /**
   * Project the shop's pin point (just out from the facade, at the top of the ground floor) onto the canvas.
   * @param {{eye: Rgb, viewProj: Float32Array}} cam The camera of this frame.
   * @returns {PinSpot} Its place in CSS pixels and how much the facade faces the camera.
   */
  function pinSpot(cam) {
    /** @type {StorefrontMesh} */
    const mesh = /** @type {StorefrontMesh} */ (view.mesh);
    /** @type {Rgb} */
    const p = [mesh.facade.px + mesh.facade.nx * 0.4, mesh.facade.py + mesh.facade.ny * 0.4, Math.min(3.2, mesh.height)];
    /** @type {Float32Array} */
    const m = cam.viewProj;
    /** @type {number} */
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    /** @type {number} */
    const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w;
    /** @type {number} */
    const y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w;
    /** @type {number} */
    const toEyeX = cam.eye[0] - p[0];
    /** @type {number} */
    const toEyeY = cam.eye[1] - p[1];
    /** @type {number} */
    const facing = (mesh.facade.nx * toEyeX + mesh.facade.ny * toEyeY) / (Math.hypot(toEyeX, toEyeY) || 1);
    return { x: ((x + 1) / 2) * canvas.clientWidth, y: ((1 - y) / 2) * canvas.clientHeight, facing };
  }

  /**
   * One step of the loop: move the swing on and draw when needed, then ask for the next step while it is needed.
   * @param {number} now The frame time.
   * @returns {void}
   */
  function tick(now) {
    view.raf = 0;
    if (!view.running || view.lost) return;
    /** @type {number} */
    const phase = Math.min((now - view.swayStart) / 1000 / SWAY_PERIOD, options.swings);
    /** @type {boolean} */
    const swinging = options.sway && now >= view.heldUntil && (phase < options.swings || view.yaw !== view.base);
    if (swinging && now - view.last >= options.frameGap) {
      /* after the last swing the camera stops right where the swing started (sin of a whole turn is 0) */
      view.yaw = phase >= options.swings ? view.base : view.base + Math.sin(phase * Math.PI * 2) * SWAY_WIDTH;
      view.dirty = true;
    }
    if (view.dirty && now - view.last >= (swinging ? options.frameGap : 0)) {
      view.last = now;
      draw();
    }
    if (swinging || view.dirty || (options.sway && now < view.heldUntil)) view.raf = requestAnimationFrame(tick);
  }

  /**
   * Ask for a frame when the view runs and none is waiting.
   * @returns {void}
   */
  function wake() {
    if (view.running && !view.raf && !view.lost) view.raf = requestAnimationFrame(tick);
  }

  /**
   * Turn the camera by hand; the swing waits a little and then goes on around the new direction.
   * @param {number} yaw Radians round the venue (positive turns the camera counter-clockwise).
   * @param {number} pitch Radians up or down.
   * @returns {void}
   */
  function turn(yaw, pitch) {
    view.yaw += yaw;
    view.base = view.yaw;
    view.pitch = Math.max(PITCH_RANGE[0], Math.min(PITCH_RANGE[1], view.pitch + pitch));
    /* the swing starts again from its middle, so it does not jump back */
    view.heldUntil = performance.now() + SWAY_REST;
    view.swayStart = view.heldUntil;
    view.dirty = true;
    wake();
  }

  /**
   * Note a lost context (the browser took the GPU back): stop drawing.
   * @param {Event} event The webglcontextlost event.
   * @returns {void}
   */
  function onLost(event) {
    event.preventDefault();
    view.lost = true;
    view.running = false;
  }
  canvas.addEventListener('webglcontextlost', onLost);

  setPalette(palette);
  resize();
  return {
    setMesh,
    setPalette,
    resize,
    turn,
    /**
     * Start drawing (the swing runs from here).
     * @returns {void}
     */
    start() {
      if (view.running) return;
      view.running = true;
      view.dirty = true;
      wake();
    },
    /**
     * Stop drawing; nothing runs until start().
     * @returns {void}
     */
    stop() {
      view.running = false;
      if (view.raf) cancelAnimationFrame(view.raf);
      view.raf = 0;
    },
    /**
     * Give the GPU memory back and drop the context.
     * @returns {void}
     */
    dispose() {
      view.running = false;
      if (view.raf) cancelAnimationFrame(view.raf);
      view.raf = 0;
      canvas.removeEventListener('webglcontextlost', onLost);
      if (!view.lost) {
        gl.deleteBuffer(buffer);
        gl.deleteProgram(program);
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        /** @type {WEBGL_lose_context | null} */
        const loser = gl.getExtension('WEBGL_lose_context');
        if (loser) loser.loseContext();
      }
      view.lost = true;
    },
    /**
     * Tell how long the last frame took to record on the CPU, in ms.
     * @returns {number} The time.
     */
    frameMs() {
      return view.frameMs;
    },
  };
}
