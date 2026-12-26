/* 音游 · 瞄准靶场：原生 WebGL 1.0 暗色战术网格靶室 + 霓虹频谱 + 3D 靶球/缩圈/碎片粒子渲染器。
 * 零外部依赖，零屏幕晃动，兼容所有 WebView2 GPU。
 */
(function (root) {
  "use strict";

  function hexToRgb01(hex, fallback) {
    var s = String(hex || "").trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s)) {
      return [
        parseInt(s.slice(1, 3), 16) / 255,
        parseInt(s.slice(3, 5), 16) / 255,
        parseInt(s.slice(5, 7), 16) / 255
      ];
    }
    return fallback || [0.36, 0.88, 0.90];
  }

  function compileShader(gl, type, src) {
    var sh = gl.createShader(type);
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
      var msg = gl.getShaderInfoLog(sh) || "shader compile error";
      gl.deleteShader(sh);
      throw new Error(msg);
    }
    return sh;
  }

  function createProgram(gl, vsSrc, fsSrc) {
    var prog = gl.createProgram();
    gl.attachShader(prog, compileShader(gl, gl.VERTEX_SHADER, vsSrc));
    gl.attachShader(prog, compileShader(gl, gl.FRAGMENT_SHADER, fsSrc));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      var msg = gl.getProgramInfoLog(prog) || "program link error";
      gl.deleteProgram(prog);
      throw new Error(msg);
    }
    return prog;
  }

  function buildSphereMesh(latSegs, lonSegs) {
    var pos = [];
    var norm = [];
    var idx = [];
    for (var lat = 0; lat <= latSegs; lat++) {
      var theta = (lat * Math.PI) / latSegs;
      var st = Math.sin(theta);
      var ct = Math.cos(theta);
      for (var lon = 0; lon <= lonSegs; lon++) {
        var phi = (lon * Math.PI * 2) / lonSegs;
        var sp = Math.sin(phi);
        var cp = Math.cos(phi);
        var nx = cp * st;
        var ny = ct;
        var nz = sp * st;
        pos.push(nx, ny, nz);
        norm.push(nx, ny, nz);
      }
    }
    var stride = lonSegs + 1;
    for (var i = 0; i < latSegs; i++) {
      for (var j = 0; j < lonSegs; j++) {
        var a = i * stride + j;
        var b = a + stride;
        idx.push(a, b, a + 1);
        idx.push(b, b + 1, a + 1);
      }
    }
    return {
      positions: new Float32Array(pos),
      normals: new Float32Array(norm),
      indices: new Uint16Array(idx)
    };
  }

  function buildRoomMesh() {
    var x0 = -9.5, x1 = 9.5;
    var y0 = -3.4, y1 = 4.6;
    var z0 = -14.0, z1 = 6.0;
    var verts = [];
    var norms = [];
    var faceIds = [];

    function pushQuad(p0, p1, p2, p3, n, fid) {
      var pts = [p0, p1, p2, p0, p2, p3];
      for (var i = 0; i < pts.length; i++) {
        verts.push(pts[i][0], pts[i][1], pts[i][2]);
        norms.push(n[0], n[1], n[2]);
        faceIds.push(fid);
      }
    }

    // 远端靶墙 (fid=0)
    pushQuad([x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0], [0, 0, 1], 0);
    // 地板 (fid=1)
    pushQuad([x0, y0, z1], [x1, y0, z1], [x1, y0, z0], [x0, y0, z0], [0, 1, 0], 1);
    // 天花板 (fid=2)
    pushQuad([x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1], [0, -1, 0], 2);
    // 左墙 (fid=3)
    pushQuad([x0, y0, z1], [x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [1, 0, 0], 3);
    // 右墙 (fid=4)
    pushQuad([x1, y0, z0], [x1, y0, z1], [x1, y1, z1], [x1, y1, z0], [-1, 0, 0], 4);
    // 后墙 (fid=5)
    pushQuad([x1, y0, z1], [x0, y0, z1], [x0, y1, z1], [x1, y1, z1], [0, 0, -1], 5);

    return {
      positions: new Float32Array(verts),
      normals: new Float32Array(norms),
      faceIds: new Float32Array(faceIds),
      count: verts.length / 3
    };
  }

  function buildRingMesh(segs) {
    var verts = [];
    var uv = [];
    for (var i = 0; i < segs; i++) {
      var a0 = (i / segs) * Math.PI * 2;
      var a1 = ((i + 1) / segs) * Math.PI * 2;
      var c0 = Math.cos(a0), s0 = Math.sin(a0);
      var c1 = Math.cos(a1), s1 = Math.sin(a1);
      var inner = 0.90, outer = 1.0;

      verts.push(c0 * inner, s0 * inner, 0); uv.push(i / segs, 0);
      verts.push(c0 * outer, s0 * outer, 0); uv.push(i / segs, 1);
      verts.push(c1 * outer, s1 * outer, 0); uv.push((i + 1) / segs, 1);

      verts.push(c0 * inner, s0 * inner, 0); uv.push(i / segs, 0);
      verts.push(c1 * outer, s1 * outer, 0); uv.push((i + 1) / segs, 1);
      verts.push(c1 * inner, s1 * inner, 0); uv.push((i + 1) / segs, 0);
    }
    return {
      positions: new Float32Array(verts),
      uvs: new Float32Array(uv),
      count: verts.length / 3
    };
  }

  var ROOM_VS = [
    "attribute vec3 aPos;",
    "attribute vec3 aNorm;",
    "attribute float aFace;",
    "uniform mat4 uProj;",
    "uniform mat4 uView;",
    "varying vec3 vPos;",
    "varying vec3 vNorm;",
    "varying float vFace;",
    "void main() {",
    "  vPos = aPos;",
    "  vNorm = aNorm;",
    "  vFace = aFace;",
    "  gl_Position = uProj * uView * vec4(aPos, 1.0);",
    "}"
  ].join("\n");

  var ROOM_FS = [
    "precision highp float;",
    "varying vec3 vPos;",
    "varying vec3 vNorm;",
    "varying float vFace;",
    "uniform vec3 uAccent;",
    "uniform float uDim;",
    "uniform float uEnergy;",
    "uniform float uBeat;",
    "uniform float uTime;",
    "uniform float uBands[8];",
    "",
    "float gridLine(vec2 coord, float spacing, float width) {",
    "  vec2 g = abs(fract(coord / spacing - 0.5) - 0.5) * spacing;",
    "  float d = min(g.x, g.y);",
    "  return 1.0 - smoothstep(0.0, width, d);",
    "}",
    "",
    "float sampleBand(float t) {",
    "  float x = clamp(t, 0.0, 1.0) * 7.0;",
    "  int idx = int(floor(x));",
    "  float v = 0.0;",
    "  for (int i = 0; i < 8; i++) {",
    "    if (i == idx) v = uBands[i];",
    "  }",
    "  return v;",
    "}",
    "",
    "void main() {",
    "  vec3 base = mix(vec3(0.048, 0.058, 0.088), vec3(0.032, 0.036, 0.048), uDim);",
    "  vec2 uvCoord = vPos.xy;",
    "  if (abs(vFace - 1.0) < 0.2 || abs(vFace - 2.0) < 0.2) uvCoord = vPos.xz;",
    "  else if (abs(vFace - 3.0) < 0.2 || abs(vFace - 4.0) < 0.2) uvCoord = vPos.zy;",
    "",
    "  float major = gridLine(uvCoord, 2.0, 0.032);",
    "  float minor = gridLine(uvCoord, 0.5, 0.015);",
    "  float gridGlow = (major * 0.16 + minor * 0.05) * mix(1.0, 0.45, uDim);",
    "  vec3 col = base + mix(vec3(0.22, 0.30, 0.44), uAccent * 0.65, 0.35) * gridGlow;",
    "",
    "  // 远端靶区发光边框（对应靶球刷新区域 [-4.2..4.2] x [-1.5..2.3]）",
    "  if (abs(vFace) < 0.2) {",
    "    float dx = max(abs(vPos.x) - 4.75, 0.0);",
    "    float dy = max(abs(vPos.y - 0.4) - 2.35, 0.0);",
    "    float inside = (abs(vPos.x) <= 4.75 && abs(vPos.y - 0.4) <= 2.35) ? 1.0 : 0.0;",
    "    col = mix(col, base * 0.72, inside * 0.35);",
    "    float bx = abs(abs(vPos.x) - 4.75);",
    "    float by = abs(abs(vPos.y - 0.4) - 2.35);",
    "    float onFrameX = (bx < 0.055 && abs(vPos.y - 0.4) <= 2.40) ? 1.0 : 0.0;",
    "    float onFrameY = (by < 0.055 && abs(vPos.x) <= 4.80) ? 1.0 : 0.0;",
    "    float frame = max(onFrameX, onFrameY);",
    "    col += uAccent * frame * (mix(0.45, 0.22, uDim) + uBeat * 0.18);",
    "",
    "    // 靶墙底部 8 频段柔和霓虹频谱带",
    "    float specU = clamp((vPos.x + 8.5) / 17.0, 0.0, 1.0);",
    "    float bSym = abs(specU * 2.0 - 1.0);",
    "    float amp = sampleBand(1.0 - bSym) * (0.45 + 0.55 * (1.0 - uDim * 0.5));",
    "    float barTop = -3.25 + 0.22 + amp * 1.9;",
    "    if (vPos.y > -3.35 && vPos.y < barTop && abs(vPos.x) < 8.4) {",
    "      float barSeg = step(0.14, fract(specU * 32.0));",
    "      float fade = 1.0 - smoothstep(-3.2, barTop, vPos.y);",
    "      col += uAccent * barSeg * (0.18 + 0.45 * fade) * mix(0.95, 0.32, uDim);",
    "    }",
    "  }",
    "",
    "  // 左右侧墙腰线脉冲灯带",
    "  if (abs(vFace - 3.0) < 0.2 || abs(vFace - 4.0) < 0.2) {",
    "    float strip = exp(-abs(vPos.y + 0.6) * 14.0);",
    "    float wave = 0.72 + 0.28 * sin(vPos.z * 0.7 - uTime * 2.4);",
    "    col += uAccent * strip * wave * (mix(0.42, 0.16, uDim) + uEnergy * 0.22);",
    "  }",
    "",
    "  // 地板纵深高光条",
    "  if (abs(vFace - 1.0) < 0.2) {",
    "    float rail = exp(-abs(abs(vPos.x) - 5.2) * 10.0);",
    "    col += uAccent * rail * mix(0.24, 0.08, uDim);",
    "  }",
    "",
    "  // 距离雾效",
    "  float dist = clamp(length(vPos) / 28.0, 0.0, 1.0);",
    "  vec3 fog = vec3(0.025, 0.032, 0.048);",
    "  col = mix(col, fog, dist * 0.42);",
    "  gl_FragColor = vec4(col, 1.0);",
    "}"
  ].join("\n");

  var SPHERE_VS = [
    "attribute vec3 aPos;",
    "attribute vec3 aNorm;",
    "uniform mat4 uProj;",
    "uniform mat4 uView;",
    "uniform vec3 uCenter;",
    "uniform float uRadius;",
    "varying vec3 vWorldPos;",
    "varying vec3 vNorm;",
    "void main() {",
    "  vec3 wp = uCenter + aPos * uRadius;",
    "  vWorldPos = wp;",
    "  vNorm = normalize(aNorm);",
    "  gl_Position = uProj * uView * vec4(wp, 1.0);",
    "}"
  ].join("\n");

  var SPHERE_FS = [
    "precision highp float;",
    "varying vec3 vWorldPos;",
    "varying vec3 vNorm;",
    "uniform vec3 uEye;",
    "uniform vec3 uColor;",
    "uniform float uHitGlow;",
    "uniform float uPulse;",
    "uniform float uAlpha;",
    "uniform float uIsTrack;",
    "void main() {",
    "  vec3 N = normalize(vNorm);",
    "  vec3 V = normalize(uEye - vWorldPos);",
    "  vec3 L = normalize(vec3(0.32, 0.72, 0.62));",
    "  float diff = max(dot(N, L), 0.0);",
    "  vec3 H = normalize(L + V);",
    "  float spec = pow(max(dot(N, H), 0.0), 28.0);",
    "  float rim = pow(1.0 - max(dot(N, V), 0.0), 2.3);",
    "",
    "  vec3 core = uColor * (0.48 + 0.58 * diff + uPulse * 0.16);",
    "  core += mix(uColor, vec3(1.0), 0.65) * spec * 0.75;",
    "  core += mix(uColor, vec3(1.0), 0.45) * rim * (0.55 + uHitGlow * 0.5);",
    "  if (uIsTrack > 0.5) {",
    "    float band = smoothstep(0.08, 0.02, abs(N.y));",
    "    core += vec3(1.0, 0.94, 0.72) * band * (0.28 + uHitGlow * 0.45);",
    "  }",
    "  core = mix(core, vec3(1.0), uHitGlow * 0.32);",
    "  gl_FragColor = vec4(core, uAlpha);",
    "}"
  ].join("\n");

  var RING_VS = [
    "attribute vec3 aPos;",
    "attribute vec2 aUv;",
    "uniform mat4 uProj;",
    "uniform mat4 uView;",
    "uniform vec3 uCenter;",
    "uniform vec3 uRight;",
    "uniform vec3 uUp;",
    "uniform float uRadius;",
    "varying vec2 vUv;",
    "void main() {",
    "  vec3 wp = uCenter + (uRight * aPos.x + uUp * aPos.y) * uRadius;",
    "  vUv = aUv;",
    "  gl_Position = uProj * uView * vec4(wp, 1.0);",
    "}"
  ].join("\n");

  var RING_FS = [
    "precision highp float;",
    "varying vec2 vUv;",
    "uniform vec3 uColor;",
    "uniform float uAlpha;",
    "uniform float uArc;",
    "void main() {",
    "  if (vUv.x > uArc) discard;",
    "  gl_FragColor = vec4(uColor, uAlpha);",
    "}"
  ].join("\n");

  var LINE_VS = [
    "attribute vec3 aPos;",
    "uniform mat4 uProj;",
    "uniform mat4 uView;",
    "void main() {",
    "  gl_Position = uProj * uView * vec4(aPos, 1.0);",
    "}"
  ].join("\n");

  var LINE_FS = [
    "precision highp float;",
    "uniform vec3 uColor;",
    "uniform float uAlpha;",
    "void main() {",
    "  gl_FragColor = vec4(uColor, uAlpha);",
    "}"
  ].join("\n");

  function createStage(canvas) {
    var gl = null;
    try {
      gl = canvas.getContext("webgl", { antialias: true, alpha: false, preserveDrawingBuffer: false })
        || canvas.getContext("experimental-webgl", { antialias: true, alpha: false });
    } catch (e) {
      gl = null;
    }
    if (!gl) return null;

    var roomProg = createProgram(gl, ROOM_VS, ROOM_FS);
    var sphereProg = createProgram(gl, SPHERE_VS, SPHERE_FS);
    var ringProg = createProgram(gl, RING_VS, RING_FS);
    var lineProg = createProgram(gl, LINE_VS, LINE_FS);

    var roomMesh = buildRoomMesh();
    var roomPosBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, roomPosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, roomMesh.positions, gl.STATIC_DRAW);
    var roomNormBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, roomNormBuf);
    gl.bufferData(gl.ARRAY_BUFFER, roomMesh.normals, gl.STATIC_DRAW);
    var roomFaceBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, roomFaceBuf);
    gl.bufferData(gl.ARRAY_BUFFER, roomMesh.faceIds, gl.STATIC_DRAW);

    var sphereMesh = buildSphereMesh(16, 24);
    var spPosBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, spPosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, sphereMesh.positions, gl.STATIC_DRAW);
    var spNormBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, spNormBuf);
    gl.bufferData(gl.ARRAY_BUFFER, sphereMesh.normals, gl.STATIC_DRAW);
    var spIdxBuf = gl.createBuffer();
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, spIdxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, sphereMesh.indices, gl.STATIC_DRAW);

    var ringMesh = buildRingMesh(48);
    var ringPosBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, ringPosBuf);
    gl.bufferData(gl.ARRAY_BUFFER, ringMesh.positions, gl.STATIC_DRAW);
    var ringUvBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, ringUvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, ringMesh.uvs, gl.STATIC_DRAW);

    var lineBuf = gl.createBuffer();
    var lineData = new Float32Array(6);

    var roomLoc = {
      aPos: gl.getAttribLocation(roomProg, "aPos"),
      aNorm: gl.getAttribLocation(roomProg, "aNorm"),
      aFace: gl.getAttribLocation(roomProg, "aFace"),
      uProj: gl.getUniformLocation(roomProg, "uProj"),
      uView: gl.getUniformLocation(roomProg, "uView"),
      uAccent: gl.getUniformLocation(roomProg, "uAccent"),
      uDim: gl.getUniformLocation(roomProg, "uDim"),
      uEnergy: gl.getUniformLocation(roomProg, "uEnergy"),
      uBeat: gl.getUniformLocation(roomProg, "uBeat"),
      uTime: gl.getUniformLocation(roomProg, "uTime"),
      uBands: gl.getUniformLocation(roomProg, "uBands[0]")
    };

    var spLoc = {
      aPos: gl.getAttribLocation(sphereProg, "aPos"),
      aNorm: gl.getAttribLocation(sphereProg, "aNorm"),
      uProj: gl.getUniformLocation(sphereProg, "uProj"),
      uView: gl.getUniformLocation(sphereProg, "uView"),
      uCenter: gl.getUniformLocation(sphereProg, "uCenter"),
      uRadius: gl.getUniformLocation(sphereProg, "uRadius"),
      uEye: gl.getUniformLocation(sphereProg, "uEye"),
      uColor: gl.getUniformLocation(sphereProg, "uColor"),
      uHitGlow: gl.getUniformLocation(sphereProg, "uHitGlow"),
      uPulse: gl.getUniformLocation(sphereProg, "uPulse"),
      uAlpha: gl.getUniformLocation(sphereProg, "uAlpha"),
      uIsTrack: gl.getUniformLocation(sphereProg, "uIsTrack")
    };

    var ringLoc = {
      aPos: gl.getAttribLocation(ringProg, "aPos"),
      aUv: gl.getAttribLocation(ringProg, "aUv"),
      uProj: gl.getUniformLocation(ringProg, "uProj"),
      uView: gl.getUniformLocation(ringProg, "uView"),
      uCenter: gl.getUniformLocation(ringProg, "uCenter"),
      uRight: gl.getUniformLocation(ringProg, "uRight"),
      uUp: gl.getUniformLocation(ringProg, "uUp"),
      uRadius: gl.getUniformLocation(ringProg, "uRadius"),
      uColor: gl.getUniformLocation(ringProg, "uColor"),
      uAlpha: gl.getUniformLocation(ringProg, "uAlpha"),
      uArc: gl.getUniformLocation(ringProg, "uArc")
    };

    var lineLoc = {
      aPos: gl.getAttribLocation(lineProg, "aPos"),
      uProj: gl.getUniformLocation(lineProg, "uProj"),
      uView: gl.getUniformLocation(lineProg, "uView"),
      uColor: gl.getUniformLocation(lineProg, "uColor"),
      uAlpha: gl.getUniformLocation(lineProg, "uAlpha")
    };

    var smoothAccent = [0.36, 0.88, 0.90];
    var bandsArr = new Float32Array(8);
    var glWidth = 1;
    var glHeight = 1;

    function resize(cssWidth, cssHeight) {
      var dpr = Math.min(2, root.devicePixelRatio || 1);
      glWidth = Math.max(1, Math.floor(cssWidth * dpr));
      glHeight = Math.max(1, Math.floor(cssHeight * dpr));
      if (canvas.width !== glWidth || canvas.height !== glHeight) {
        canvas.width = glWidth;
        canvas.height = glHeight;
      }
      gl.viewport(0, 0, glWidth, glHeight);
    }

    function drawFrame(params) {
      var proj = params.proj;
      var view = params.view;
      var eye = params.eye;
      var right = params.right;
      var up = params.up;
      var targetAccent = hexToRgb01(params.accentHex);
      for (var ai = 0; ai < 3; ai++) {
        smoothAccent[ai] += (targetAccent[ai] - smoothAccent[ai]) * 0.08;
      }
      var bands = params.bands || [];
      for (var bi = 0; bi < 8; bi++) {
        bandsArr[bi] = Math.max(0, Math.min(1, Number(bands[bi]) || 0));
      }

      gl.enable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.clearColor(0.025, 0.032, 0.048, 1.0);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

      // 1) Room
      gl.useProgram(roomProg);
      gl.uniformMatrix4fv(roomLoc.uProj, false, proj);
      gl.uniformMatrix4fv(roomLoc.uView, false, view);
      gl.uniform3f(roomLoc.uAccent, smoothAccent[0], smoothAccent[1], smoothAccent[2]);
      gl.uniform1f(roomLoc.uDim, params.dimFactor);
      gl.uniform1f(roomLoc.uEnergy, params.energy);
      gl.uniform1f(roomLoc.uBeat, params.beat);
      gl.uniform1f(roomLoc.uTime, params.timeSec);
      gl.uniform1fv(roomLoc.uBands, bandsArr);

      gl.bindBuffer(gl.ARRAY_BUFFER, roomPosBuf);
      gl.enableVertexAttribArray(roomLoc.aPos);
      gl.vertexAttribPointer(roomLoc.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, roomNormBuf);
      gl.enableVertexAttribArray(roomLoc.aNorm);
      gl.vertexAttribPointer(roomLoc.aNorm, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, roomFaceBuf);
      gl.enableVertexAttribArray(roomLoc.aFace);
      gl.vertexAttribPointer(roomLoc.aFace, 1, gl.FLOAT, false, 0, 0);
      gl.drawArrays(gl.TRIANGLES, 0, roomMesh.count);
      gl.disableVertexAttribArray(roomLoc.aFace);

      // 2) Tracking rails
      var targets = params.targets || [];
      gl.useProgram(lineProg);
      gl.uniformMatrix4fv(lineLoc.uProj, false, proj);
      gl.uniformMatrix4fv(lineLoc.uView, false, view);
      gl.bindBuffer(gl.ARRAY_BUFFER, lineBuf);
      gl.enableVertexAttribArray(lineLoc.aPos);
      gl.vertexAttribPointer(lineLoc.aPos, 3, gl.FLOAT, false, 0, 0);
      for (var ti = 0; ti < targets.length; ti++) {
        var tg = targets[ti];
        if (!tg.isTrack || !tg.endPos) continue;
        lineData[0] = tg.startPos[0]; lineData[1] = tg.startPos[1]; lineData[2] = tg.startPos[2];
        lineData[3] = tg.endPos[0]; lineData[4] = tg.endPos[1]; lineData[5] = tg.endPos[2];
        gl.bufferData(gl.ARRAY_BUFFER, lineData, gl.DYNAMIC_DRAW);
        gl.uniform3f(lineLoc.uColor, tg.rgb[0], tg.rgb[1], tg.rgb[2]);
        gl.uniform1f(lineLoc.uAlpha, 0.36);
        gl.drawArrays(gl.LINES, 0, 2);
      }

      // 3) Spheres (targets + particles)
      gl.useProgram(sphereProg);
      gl.uniformMatrix4fv(spLoc.uProj, false, proj);
      gl.uniformMatrix4fv(spLoc.uView, false, view);
      gl.uniform3f(spLoc.uEye, eye[0], eye[1], eye[2]);
      gl.bindBuffer(gl.ARRAY_BUFFER, spPosBuf);
      gl.enableVertexAttribArray(spLoc.aPos);
      gl.vertexAttribPointer(spLoc.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, spNormBuf);
      gl.enableVertexAttribArray(spLoc.aNorm);
      gl.vertexAttribPointer(spLoc.aNorm, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, spIdxBuf);

      for (var si = 0; si < targets.length; si++) {
        var s = targets[si];
        var col = s.rgb;
        gl.uniform3f(spLoc.uCenter, s.pos[0], s.pos[1], s.pos[2]);
        gl.uniform1f(spLoc.uRadius, s.renderRadius);
        gl.uniform3f(spLoc.uColor, col[0], col[1], col[2]);
        gl.uniform1f(spLoc.uHitGlow, s.hitGlow || 0);
        gl.uniform1f(spLoc.uPulse, s.pulse || 0);
        gl.uniform1f(spLoc.uAlpha, s.alpha != null ? s.alpha : 1.0);
        gl.uniform1f(spLoc.uIsTrack, s.isTrack ? 1.0 : 0.0);
        gl.drawElements(gl.TRIANGLES, sphereMesh.indices.length, gl.UNSIGNED_SHORT, 0);
      }

      var particles = params.particles || [];
      if (particles.length) {
        gl.depthMask(false);
        for (var pi = 0; pi < particles.length; pi++) {
          var p = particles[pi];
          gl.uniform3f(spLoc.uCenter, p.x, p.y, p.z);
          gl.uniform1f(spLoc.uRadius, p.size);
          gl.uniform3f(spLoc.uColor, p.rgb[0], p.rgb[1], p.rgb[2]);
          gl.uniform1f(spLoc.uHitGlow, 0.25);
          gl.uniform1f(spLoc.uPulse, 0.2);
          gl.uniform1f(spLoc.uAlpha, Math.max(0, p.life));
          gl.uniform1f(spLoc.uIsTrack, 0.0);
          gl.drawElements(gl.TRIANGLES, sphereMesh.indices.length, gl.UNSIGNED_SHORT, 0);
        }
        gl.depthMask(true);
      }

      // 4) Approach rings & track progress rings (billboarded)
      gl.useProgram(ringProg);
      gl.depthMask(false);
      gl.uniformMatrix4fv(ringLoc.uProj, false, proj);
      gl.uniformMatrix4fv(ringLoc.uView, false, view);
      gl.uniform3f(ringLoc.uRight, right[0], right[1], right[2]);
      gl.uniform3f(ringLoc.uUp, up[0], up[1], up[2]);
      gl.bindBuffer(gl.ARRAY_BUFFER, ringPosBuf);
      gl.enableVertexAttribArray(ringLoc.aPos);
      gl.vertexAttribPointer(ringLoc.aPos, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, ringUvBuf);
      gl.enableVertexAttribArray(ringLoc.aUv);
      gl.vertexAttribPointer(ringLoc.aUv, 2, gl.FLOAT, false, 0, 0);

      for (var ri = 0; ri < targets.length; ri++) {
        var rt = targets[ri];
        if (rt.approachRatio != null && rt.approachRatio > 0.96) {
          var rCol = rt.inPerfect ? [1.0, 0.92, 0.48] : rt.rgb;
          var rAlpha = rt.inPerfect ? 0.92 : Math.max(0.28, Math.min(0.85, 1.1 - (rt.approachRatio - 1.0) * 0.36));
          gl.uniform3f(ringLoc.uCenter, rt.pos[0], rt.pos[1], rt.pos[2]);
          gl.uniform1f(ringLoc.uRadius, rt.renderRadius * rt.approachRatio);
          gl.uniform3f(ringLoc.uColor, rCol[0], rCol[1], rCol[2]);
          gl.uniform1f(ringLoc.uAlpha, rAlpha);
          gl.uniform1f(ringLoc.uArc, 1.0);
          gl.drawArrays(gl.TRIANGLES, 0, ringMesh.count);
        }
        if (rt.isTrack && rt.progressArc != null) {
          gl.uniform3f(ringLoc.uCenter, rt.pos[0], rt.pos[1], rt.pos[2]);
          gl.uniform1f(ringLoc.uRadius, rt.renderRadius * 1.32);
          gl.uniform3f(ringLoc.uColor, rt.hitGlow > 0.4 ? 1.0 : rt.rgb[0], rt.hitGlow > 0.4 ? 0.95 : rt.rgb[1], rt.hitGlow > 0.4 ? 0.65 : rt.rgb[2]);
          gl.uniform1f(ringLoc.uAlpha, 0.88);
          gl.uniform1f(ringLoc.uArc, Math.max(0.02, Math.min(1.0, rt.progressArc)));
          gl.drawArrays(gl.TRIANGLES, 0, ringMesh.count);
        }
      }
      gl.depthMask(true);
    }

    return {
      resize: resize,
      drawFrame: drawFrame,
      hexToRgb01: hexToRgb01
    };
  }

  root.AimStage3D = {
    createStage: createStage,
    hexToRgb01: hexToRgb01
  };
})(typeof window !== "undefined" ? window : globalThis);
