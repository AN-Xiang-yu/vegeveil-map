/**
 * A tiny WebGL 1 renderer for the building model of js/storefront.js, in the light jelly look: the round base and the
 * streets flat on it, soft ground shadows (a stencil keeps overlaps from darkening twice), the venue's block in the
 * brand green with its door, the neighbours in soft white with rows of windows, and the neighbours that stand between
 * the camera and the shop faded to see-through so they never hide it. One light for everything, fixed in the scene
 * at the camera's upper left as the view starts.
 * The camera orbits the shop's door; it sways slowly unless motion is reduced, and turn() and zoom() move it by hand
 * (reset() brings it back). It draws only while started and only when something changed, at most about 30 times a
 * second, tells the page after every frame where the pin and the street labels are, and gives its GPU memory back on
 * dispose().
 */
import { KIND } from './storefront.js';

/**
 * @typedef {import('./storefront.js').StorefrontMesh} StorefrontMesh
 * @typedef {[number, number, number]} Rgb A colour, each channel 0..1.
 * @typedef {{ground: Rgb, street: Rgb, context: Rgb, contextRoof: Rgb, contextGlass: Rgb, wall: Rgb, roofBand: Rgb,
 *   roof: Rgb, floor: Rgb, shop: Rgb, glass: Rgb, door: Rgb, outline: Rgb, shadow: Rgb}} Palette
 * @typedef {{x: number, y: number, facing: number}} PinSpot Where the shop's pin is on the canvas, in CSS pixels, and
 *   how much its facade faces the camera (-1..1).
 * @typedef {{x: number, y: number, visible: boolean}} ScreenSpot A point on the canvas in CSS pixels, and whether it
 *   is in front of the camera and on the canvas.
 * @typedef {{pin: PinSpot, labels: ScreenSpot[]}} Frame Where the pin and each street label of the mesh are drawn.
 * @typedef {{fit: number, sway: boolean, frameGap: number, swings: number, onFrame?: (frame: Frame) => void}} ViewOptions
 *   fit is the largest radius in metres the camera frames (a low building is framed closer); sway turns the slow automatic swing on; frameGap is the shortest
 *   time between two frames of the swing in ms; swings is how many swings there and back it makes before it rests
 *   (Infinity for no end; a drag starts the count again); onFrame hears where the pin and the labels are after every frame.
 * @typedef {{setMesh: (mesh: StorefrontMesh) => void, setPalette: (palette: Palette) => void, start: () => void,
 *   stop: () => void, resize: () => void, turn: (yaw: number, pitch: number) => void, zoom: (factor: number) => void,
 *   reset: () => void, dispose: () => void, frameMs: () => number}} ModelView
 */

/** Field of view of the camera, in radians. @type {number} */
const FOV = (30 * Math.PI) / 180;
/** Lowest and highest camera pitch, in radians above the ground. @type {[number, number]} */
const PITCH_RANGE = [(14 * Math.PI) / 180, (80 * Math.PI) / 180];
/** Starting pitch. @type {number} */
const PITCH_START = (47 * Math.PI) / 180;
/** Smallest and largest zoom (1 frames the fit radius). @type {[number, number]} */
const ZOOM_RANGE = [0.6, 2.6];
/** The camera starts this far round from straight in front of the shop, in radians, for a three-quarter view. @type {number} */
const YAW_OFFSET = (24 * Math.PI) / 180;
/** Half the width of the automatic swing, in radians. @type {number} */
const SWAY_WIDTH = (30 * Math.PI) / 180;
/** Seconds of one full swing there and back. @type {number} */
const SWAY_PERIOD = 24;
/** After a drag the swing waits this long before it starts again, in ms. @type {number} */
const SWAY_REST = 3500;
/** Material id of the outline's vertices (after the ids of js/storefront.js KIND). @type {number} */
const OUTLINE = 11;
/** Number of colours in the colour uniform (one per material id). @type {number} */
const COLOURS = 12;
/** The light comes from the camera's upper left as the view starts: this many radians to the left of it, seen from above. @type {number} */
const LIGHT_TURN = 0.75;
/** How high the light stands: the up part of its direction (the rest lies flat). @type {number} */
const LIGHT_UP = 0.8;
/** Shadows are this share of the length the light would cast, so they stay short and soft. @type {number} */
const SHADOW_LENGTH = 0.55;
/** How dark a shadow is (0..1). @type {number} */
const SHADOW_STRENGTH = 0.12;
/** How strongly the outline of the venue's block is drawn (1 = solid). @type {number} */
const OUTLINE_ALPHA = 0.7;
/** Draw passes, as the fragment shader reads them. @type {{SOLID: number, GHOST: number, FLAT: number, SHADOW: number, LINE: number}} */
const PASS = { SOLID: 0, GHOST: 1, FLAT: 2, SHADOW: 3, LINE: 4 };

/** @type {string} */
const VERTEX_SHADER = `
attribute vec3 aPosition;
attribute vec3 aNormal;
attribute float aKind;
uniform mat4 uViewProj;
uniform vec3 uColors[${COLOURS}];
uniform vec2 uShadowDir;
varying vec3 vColor;
varying vec3 vNormal;
varying vec3 vWorld;
varying float vKind;
void main() {
  int kind = int(aKind + 0.5);
  vec3 color = uColors[0];
  for (int i = 1; i < ${COLOURS}; i++) {
    if (i == kind) color = uColors[i];
  }
  vec3 p = aPosition;
  if (kind == ${KIND.SHADOW}) p = vec3(aPosition.xy + uShadowDir * aPosition.z, 0.0);
  vColor = color;
  vNormal = aNormal;
  vWorld = p;
  vKind = float(kind);
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

/** @type {string} */
const FRAGMENT_SHADER = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
uniform vec3 uLight;
uniform vec3 uEye;
uniform float uRadius;
uniform float uPass;
uniform vec2 uFocus;
uniform vec2 uView2;
uniform vec3 uGlass;
uniform vec3 uContextGlass;
uniform vec3 uShadowColor;
uniform vec3 uColors0;
varying vec3 vColor;
varying vec3 vNormal;
varying vec3 vWorld;
varying float vKind;
float band(float x, float a, float b) {
  return smoothstep(a - 0.03, a + 0.03, x) * (1.0 - smoothstep(b - 0.03, b + 0.03, x));
}
void main() {
  int kind = int(vKind + 0.5);
  float edge = 1.0 - smoothstep(0.76, 1.0, length(vWorld.xy) / uRadius);
  if (uPass > 3.5) {
    gl_FragColor = vec4(vColor * ${OUTLINE_ALPHA.toFixed(2)}, ${OUTLINE_ALPHA.toFixed(2)});
    return;
  }
  if (uPass > 2.5) {
    float a = ${SHADOW_STRENGTH.toFixed(3)} * edge;
    gl_FragColor = vec4(uShadowColor * a, a);
    return;
  }
  if (uPass > 1.5) {
    gl_FragColor = vec4(vColor * edge, edge);
    return;
  }
  bool context = kind == ${KIND.CONTEXT_WALL} || kind == ${KIND.CONTEXT_ROOF};
  float ghost = 0.0;
  if (context) {
    vec2 rel = vWorld.xy - uFocus;
    float ahead = dot(rel, uView2);
    float side = abs(dot(rel, vec2(-uView2.y, uView2.x)));
    ghost = smoothstep(0.8, 6.0, ahead) * (1.0 - smoothstep(14.0, 22.0, side));
  }
  if (uPass < 0.5 && ghost > 0.01) discard;
  if (uPass > 0.5 && (!context || ghost <= 0.01)) discard;
  vec3 n = normalize(vNormal);
  vec3 color = vColor;
  if (abs(n.z) < 0.5 && kind != ${KIND.DOOR} && kind != ${KIND.ROOF_BAND}) {
    float u = dot(vWorld.xy, vec2(-n.y, n.x));
    float w = 0.0;
    if (kind == ${KIND.SHOP}) w = band(fract(u / 2.6), 0.07, 0.93) * band(vWorld.z, 0.45, 2.55);
    else w = band(fract(u / 3.1), 0.28, 0.72) * band(fract(vWorld.z / 3.0), 0.3, 0.8) * step(3.0, vWorld.z);
    color = mix(color, context ? uContextGlass : uGlass, w * (context ? 0.5 : 0.8));
  }
  float diffuse = max(dot(n, uLight), 0.0);
  vec3 toEye = normalize(uEye - vWorld);
  float rim = pow(1.0 - max(dot(n, toEye), 0.0), 3.0);
  color = color * (context ? 0.84 + 0.18 * diffuse : 0.76 + 0.3 * diffuse) + vec3(rim * 0.1);
  if (abs(n.z) < 0.5) color *= mix(context ? 0.9 : 0.86, 1.0, smoothstep(0.0, 4.0, vWorld.z));
  /* the neighbours farther from the shop melt a little into the base, so the eye stays on the shop */
  if (context) color = mix(color, uColors0, 0.4 * smoothstep(14.0, 40.0, length(vWorld.xy - uFocus)));
  float alpha = 1.0 - 0.72 * ghost;
  if (context) alpha *= 1.0 - 0.45 * smoothstep(0.8, 1.0, length(vWorld.xy) / uRadius);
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
 * Find the middle of the venue's block, seen from above: the mean of its roof corners (the base when it has no roof).
 * @param {StorefrontMesh} mesh The model.
 * @returns {[number, number]} x and y in metres.
 */
export function blockCentre(mesh) {
  /** @type {number} */
  let x = 0;
  /** @type {number} */
  let y = 0;
  /** @type {number} */
  let n = 0;
  for (let i = mesh.blockFirst; i < mesh.contextFirst; i += 1) {
    if (mesh.kinds[i] !== KIND.ROOF) continue;
    x += mesh.positions[i * 3];
    y += mesh.positions[i * 3 + 1];
    n += 1;
  }
  return n ? [x / n, y / n] : [mesh.door.x, mesh.door.y];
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
 * @param {ViewOptions} options Framing, swing and the frame callback.
 * @returns {ModelView | null} The view, or null when WebGL is not available.
 */
export function createModelView(canvas, palette, options) {
  /** @type {WebGLRenderingContext | null} */
  const gl = canvas.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true, stencil: true, powerPreference: 'low-power', preserveDrawingBuffer: false });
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
  /** @type {boolean} */
  const stencil = Boolean((gl.getContextAttributes() || {}).stencil);
  /** @type {number} */
  const aPosition = gl.getAttribLocation(program, 'aPosition');
  /** @type {number} */
  const aNormal = gl.getAttribLocation(program, 'aNormal');
  /** @type {number} */
  const aKind = gl.getAttribLocation(program, 'aKind');
  /**
   * Find a uniform of the program.
   * @type {(name: string) => WebGLUniformLocation | null}
   */
  const uniform = (name) => gl.getUniformLocation(program, name);
  /** @type {Record<string, WebGLUniformLocation | null>} */
  const u = {};
  for (const name of ['uViewProj', 'uColors', 'uShadowDir', 'uLight', 'uEye', 'uRadius', 'uPass', 'uFocus', 'uView2', 'uGlass', 'uContextGlass', 'uShadowColor', 'uColors0']) u[name] = uniform(name);

  /** @type {{mesh: StorefrontMesh | null, colors: Float32Array, glass: Rgb, contextGlass: Rgb, shadowColor: Rgb,
   *   yaw: number, start: number, base: number, pitch: number, zoom: number, light: Rgb, running: boolean, raf: number,
   *   last: number, dirty: boolean, heldUntil: number, swayStart: number, width: number, height: number,
   *   frameMs: number, lost: boolean, lineCount: number, centre: [number, number]}} */
  const view = {
    mesh: null, colors: new Float32Array(COLOURS * 3), glass: [1, 1, 1], contextGlass: [1, 1, 1], shadowColor: [0, 0, 0], lineCount: 0,
    yaw: 0, start: 0, base: 0, pitch: PITCH_START, zoom: 1, light: [0, 0, 1], running: false, raf: 0, last: 0, dirty: true,
    heldUntil: 0, swayStart: 0, width: 0, height: 0, frameMs: 0, lost: false, centre: [0, 0],
  };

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
    byKind[KIND.STREET] = next.street;
    byKind[KIND.SHADOW] = next.shadow;
    byKind[KIND.DOOR] = next.door;
    byKind[OUTLINE] = next.outline;
    byKind.forEach((rgb, i) => view.colors.set(rgb, i * 3));
    view.glass = next.glass;
    view.contextGlass = next.contextGlass;
    view.shadowColor = next.shadow;
    view.dirty = true;
    wake();
  }

  /**
   * Load a model into the GPU, aim the camera at its shop door and fix the light at the camera's upper left.
   * @param {StorefrontMesh} mesh The model.
   * @returns {void}
   */
  function setMesh(mesh) {
    if (view.lost) return;
    /** @type {number} */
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
    view.lineCount = lineCount;
    view.centre = blockCentre(mesh);
    view.start = Math.atan2(mesh.facade.ny, mesh.facade.nx) + YAW_OFFSET;
    /** @type {number} */
    const flat = Math.sqrt(1 - LIGHT_UP * LIGHT_UP);
    view.light = [Math.cos(view.start - LIGHT_TURN) * flat, Math.sin(view.start - LIGHT_TURN) * flat, LIGHT_UP];
    home();
  }

  /**
   * Put the camera back where a new model starts: in front of the shop, at the starting pitch and zoom.
   * @returns {void}
   */
  function home() {
    view.base = view.start;
    view.yaw = view.start;
    view.pitch = PITCH_START;
    view.zoom = 1;
    view.heldUntil = 0;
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
   * Work out the camera: its eye point and the matrix of the view with the projection.
   * @returns {{eye: Rgb, viewProj: Float32Array}} The camera.
   */
  function camera() {
    /** @type {StorefrontMesh} */
    const mesh = /** @type {StorefrontMesh} */ (view.mesh);
    /** @type {number} */
    const tall = Math.min(mesh.height, 30);
    /** @type {Rgb} */
    const target = [(mesh.door.x + view.centre[0]) / 2, (mesh.door.y + view.centre[1]) / 2, tall * 0.4];
    /** @type {number} */
    const aspect = view.width / view.height;
    /** @type {number} */
    /* a low building is framed closer than a tall one, so it never looks lost among its neighbours */
    /** @type {number} */
    const fit = Math.min(options.fit, 12 + tall * 0.8);
    /** @type {number} */
    const sphere = Math.hypot(fit, tall * 0.5);
    /** @type {number} */
    const distance = sphere / Math.sin((FOV * Math.min(1, aspect)) / 2) / view.zoom;
    /** @type {Rgb} */
    const eye = [
      target[0] + Math.cos(view.yaw) * Math.cos(view.pitch) * distance,
      target[1] + Math.sin(view.yaw) * Math.cos(view.pitch) * distance,
      target[2] + Math.sin(view.pitch) * distance,
    ];
    /* everything drawn lies within this distance of the target: the base's radius and the tallest block */
    /** @type {number} */
    const scene = Math.hypot(mesh.radius, Math.max(mesh.height, 60));
    return { eye, viewProj: multiply(perspective(FOV, aspect, Math.max(0.5, distance - scene), distance + scene), lookAt(eye, target)) };
  }

  /**
   * Bind the buffer and its three attributes.
   * @returns {void}
   */
  function bindAttributes() {
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(aPosition);
    gl.vertexAttribPointer(aPosition, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(aNormal);
    gl.vertexAttribPointer(aNormal, 3, gl.FLOAT, false, 28, 12);
    gl.enableVertexAttribArray(aKind);
    gl.vertexAttribPointer(aKind, 1, gl.FLOAT, false, 28, 24);
  }

  /**
   * Draw one frame, pass by pass, and tell the page where the pin and the labels are.
   * @returns {void}
   */
  function draw() {
    if (!view.mesh || view.lost || !view.width) return;
    /** @type {StorefrontMesh} */
    const mesh = view.mesh;
    /** @type {number} */
    const t0 = performance.now();
    /** @type {{eye: Rgb, viewProj: Float32Array}} */
    const cam = camera();
    gl.viewport(0, 0, view.width, view.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clearStencil(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT | gl.STENCIL_BUFFER_BIT);
    gl.useProgram(program);
    bindAttributes();
    gl.uniformMatrix4fv(u.uViewProj, false, cam.viewProj);
    gl.uniform3fv(u.uColors, view.colors);
    gl.uniform3fv(u.uLight, view.light);
    gl.uniform2f(u.uShadowDir, (-view.light[0] / view.light[2]) * SHADOW_LENGTH, (-view.light[1] / view.light[2]) * SHADOW_LENGTH);
    gl.uniform3fv(u.uEye, cam.eye);
    gl.uniform1f(u.uRadius, mesh.radius);
    gl.uniform2f(u.uFocus, mesh.door.x, mesh.door.y);
    gl.uniform2f(u.uView2, Math.cos(view.yaw), Math.sin(view.yaw));
    gl.uniform3fv(u.uGlass, view.glass);
    gl.uniform3fv(u.uContextGlass, view.contextGlass);
    gl.uniform3fv(u.uShadowColor, view.shadowColor);
    gl.uniform3fv(u.uColors0, view.colors.subarray(0, 3));
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

    /* the base and the streets, flat, in the order they were written */
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.uniform1f(u.uPass, PASS.FLAT);
    gl.drawArrays(gl.TRIANGLES, 0, mesh.shadowFirst);

    /* the shadows: each pixel darkened once, however many shadow pieces cover it */
    if (mesh.blockFirst > mesh.shadowFirst) {
      if (stencil) {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc(gl.EQUAL, 0, 0xff);
        gl.stencilOp(gl.KEEP, gl.KEEP, gl.INCR);
      }
      gl.uniform1f(u.uPass, PASS.SHADOW);
      gl.drawArrays(gl.TRIANGLES, mesh.shadowFirst, mesh.blockFirst - mesh.shadowFirst);
      if (stencil) gl.disable(gl.STENCIL_TEST);
    }

    /* the blocks, solid; the faces sit a hair behind the outline, so the outline on their edges is not lost */
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.BACK);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 1);
    gl.uniform1f(u.uPass, PASS.SOLID);
    gl.drawArrays(gl.TRIANGLES, mesh.blockFirst, mesh.count - mesh.blockFirst);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    if (view.lineCount) {
      gl.uniform1f(u.uPass, PASS.LINE);
      gl.drawArrays(gl.LINES, mesh.count, view.lineCount);
    }

    /* the neighbours in front of the shop, see-through, without depth writes */
    if (mesh.count > mesh.contextFirst) {
      gl.depthMask(false);
      gl.uniform1f(u.uPass, PASS.GHOST);
      gl.drawArrays(gl.TRIANGLES, mesh.contextFirst, mesh.count - mesh.contextFirst);
      gl.depthMask(true);
    }
    view.dirty = false;
    view.frameMs = performance.now() - t0;
    if (options.onFrame) options.onFrame({ pin: pinSpot(cam), labels: mesh.labels.map((label) => project(cam, [label.x, label.y, 0.3])) });
  }

  /**
   * Project a point of the model onto the canvas.
   * @param {{eye: Rgb, viewProj: Float32Array}} cam The camera of this frame.
   * @param {Rgb} p The point, in metres.
   * @returns {ScreenSpot} Its place in CSS pixels, and whether it is seen.
   */
  function project(cam, p) {
    /** @type {Float32Array} */
    const m = cam.viewProj;
    /** @type {number} */
    const w = m[3] * p[0] + m[7] * p[1] + m[11] * p[2] + m[15];
    if (w <= 0) return { x: 0, y: 0, visible: false };
    /** @type {number} */
    const x = (m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12]) / w;
    /** @type {number} */
    const y = (m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13]) / w;
    /* the lower part of the canvas holds the legend and the upper right corner a button: no label there */
    return { x: ((x + 1) / 2) * canvas.clientWidth, y: ((1 - y) / 2) * canvas.clientHeight, visible: Math.abs(x) <= 0.9 && y >= -0.6 && y <= 0.84 };
  }

  /**
   * Project the shop's pin point (just out from the door, a little above it) onto the canvas.
   * @param {{eye: Rgb, viewProj: Float32Array}} cam The camera of this frame.
   * @returns {PinSpot} Its place in CSS pixels and how much the facade faces the camera.
   */
  function pinSpot(cam) {
    /** @type {StorefrontMesh} */
    const mesh = /** @type {StorefrontMesh} */ (view.mesh);
    /** @type {Rgb} */
    const p = [mesh.door.x + mesh.facade.nx * 0.4, mesh.door.y + mesh.facade.ny * 0.4, Math.min(3.2, mesh.height)];
    /** @type {ScreenSpot} */
    const spot = project(cam, p);
    /** @type {number} */
    const toEyeX = cam.eye[0] - p[0];
    /** @type {number} */
    const toEyeY = cam.eye[1] - p[1];
    /** @type {number} */
    const facing = (mesh.facade.nx * toEyeX + mesh.facade.ny * toEyeY) / (Math.hypot(toEyeX, toEyeY) || 1);
    return { x: spot.x, y: spot.y, facing };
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
   * Hold the swing a little after a hand moved the camera; it then goes on around the new direction.
   * @returns {void}
   */
  function hold() {
    view.base = view.yaw;
    view.heldUntil = performance.now() + SWAY_REST;
    view.swayStart = view.heldUntil;
    view.dirty = true;
    wake();
  }

  /**
   * Turn the camera by hand.
   * @param {number} yaw Radians round the venue (positive turns the camera counter-clockwise).
   * @param {number} pitch Radians up or down.
   * @returns {void}
   */
  function turn(yaw, pitch) {
    view.yaw += yaw;
    view.pitch = Math.max(PITCH_RANGE[0], Math.min(PITCH_RANGE[1], view.pitch + pitch));
    hold();
  }

  /**
   * Move the camera closer (factor above 1) or farther (below 1).
   * @param {number} factor How much.
   * @returns {void}
   */
  function zoom(factor) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    view.zoom = Math.max(ZOOM_RANGE[0], Math.min(ZOOM_RANGE[1], view.zoom * factor));
    hold();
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
    zoom,
    reset: home,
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
