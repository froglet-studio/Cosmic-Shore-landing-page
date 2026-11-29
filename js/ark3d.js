/* The Ark in 3D (Voyages page): the round Ark every voyage flies, the game's own ArkRound.fbx with its rig table, written
 * to /assets/hypersea/ark.glb.gz by tools/sync_ark.py. A small WebGL viewer with no library: drag to turn it, scroll or
 * pinch to bring it closer, and it turns slowly by itself while nobody holds it.
 *
 * It moves the way the game moves it (ArkModel, ArkEngineTrails): the five decks turn against each other, the two gates
 * against each other, the pods round the nose axis, the tube's rings against each other and the omni crystal's collar,
 * each at its rig speed. The Ark rides a gentle swell and its eight bells vector with it (the turn takes). Each bell
 * leaves its own straight stream (Trail 3), the domain's trail pair from core to highlight, alpha 0.6 to 0.3 to nothing
 * over seven seconds, its width easing to 0.4.
 *
 * The hull is lit the way the game's hull shader (CosmicShore/Ark Round Hull) lights it, term for term: black, with only
 * the trim in the domain's plain prism colours. The prisms are the game's block prisms in their tiers, and the crystal is
 * the game's omni crystal in the call-to-action lime. Every colour comes from the game's colour set, carried in the file.
 */
(function () {
  'use strict';
  var box = document.getElementById('hs-ark');
  if (!box) return;
  var cv = box.querySelector('canvas');
  var gl = cv.getContext('webgl', { antialias: true, alpha: true, premultipliedAlpha: true });
  if (!gl || !gl.getExtension('OES_element_index_uint')) { box.classList.add('no3d'); return; }

  /* ---------- shaders ---------- */
  // the hull shader's colours (ArkRoundHull.mat stores the page's linear values as sRGB; these are those values)
  var lin = function (c) { return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
  var mat = function (r, g, b) { return [lin(r), lin(g), lin(b)]; };
  var HULL = {
    HullFace: mat(0.0999, 0.0999, 0.1177), HullRim: mat(0.3656, 0.3656, 0.3959),
    PanelFace: mat(0.1601, 0.1601, 0.1792), PanelRim: mat(0.4492, 0.4492, 0.4731), PanelSheen: mat(0.5564, 0.5648, 0.5838),
    MetalRim: mat(0.6012, 0.6012, 0.6343), MetalSheen: mat(0.7674, 0.7977, 0.8543), MetalEdge: mat(0.9063, 0.9309, 1.0),
    DarkFace: mat(0.0507, 0.0507, 0.0702)
  };
  var VS = 'attribute vec3 p;attribute vec4 n;attribute vec4 k;uniform mat4 vp;uniform mat4 m;' +
    'varying vec3 vn;varying vec3 vw;varying vec4 vk;' +
    'void main(){vn=mat3(m)*n.xyz;vec4 w=m*vec4(p,1.);vw=w.xyz;vk=k;gl_Position=vp*w;}';
  var FS = 'precision highp float;varying vec3 vn;varying vec3 vw;varying vec4 vk;uniform vec3 eye;' +
    'uniform vec3 HullFace,HullRim,PanelFace,PanelRim,PanelSheen,MetalRim,MetalSheen,MetalEdge,DarkFace,TrimFace,TrimRim;' +
    'uniform vec3 Tier[8];uniform vec3 Danger,CtaB,CtaD;' +
    'vec3 toLin(vec3 c){return mix(c/12.92,pow((c+.055)/1.055,vec3(2.4)),step(.04045,c));}' +
    'vec3 toSrgb(vec3 c){c=max(c,0.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(.0031308,c));}' +
    'vec3 ease(vec3 c,float knee,float ceil){float pk=max(c.r,max(c.g,c.b));if(pk>knee){float sp=max(ceil-knee,1e-3);c*=(knee+sp*(1.-exp(-(pk-knee)/sp)))/pk;}return c;}' +
    'void main(){vec3 N=normalize(vn);vec3 V=normalize(eye-vw);if(dot(N,V)<0.)N=-N;' +
    'float ndv=abs(dot(N,V)),f=1.-ndv,f2=f*f,f4=f2*f2;' +
    'vec3 K=normalize(vec3(-.45,.8,.55)),F=normalize(vec3(.6,-.3,-.5));' + // the game's key and fill, x mirrored
    'float lam=max(0.,dot(N,K)),fil=max(0.,dot(N,F));float light=.16+.1*N.y+.85*lam+.25*fil;' +
    'float sp=pow(max(0.,dot(N,normalize(K+V))),36.);' +
    'int kind=int(floor(vk.x/16.+.5));float tone=vk.y/255.;vec3 col;' +
    'if(kind<=5||kind==6){' +
    ' if(kind==0)col=mix(HullFace,HullRim,.2)*light*tone+HullRim*(.55*f4+.35*sp);' +
    ' else if(kind==1)col=mix(PanelFace,PanelRim,.3)*light*tone+PanelRim*.5*f4+PanelSheen*sp;' +
    ' else if(kind==2||kind==6)col=mix(MetalRim,MetalSheen,.5)*(.12+lam+.2*fil)*(kind==6?.35:tone)+MetalEdge*.4*f4+.4*sp;' +
    ' else if(kind==3)col=DarkFace*(.5+.4*lam);' +
    ' else if(kind==4)col=TrimFace*(.35+.9*lam+.25*fil)*tone+TrimRim*.9*f4;' +
    ' else col=vec3(.01,.016,.024)*light+vec3(.16,.2,.24)*f4+.5*sp;' + // glass: dark, its rim and the key's glint
    ' gl_FragColor=vec4(toSrgb(ease(toLin(col),.12,.19)),1.);return;}' +
    'if(kind==11){vec3 c=mix(CtaD,CtaB,.25+.75*lam)*(.55+.25*fil)+CtaB*.6*f4+.3*sp;gl_FragColor=vec4(toSrgb(ease(c,.5,1.2)),1.);return;}' +
    // a block prism: its dark outside face lit, its bright inside colour along the block's edges
    'vec2 uv=abs(vk.zw/255.*2.-1.);float e=smoothstep(.72,.98,max(uv.x,uv.y));' +
    'vec3 face,edge;if(kind==10){face=Danger*.06;edge=Danger;}else{int t=(kind-7)*2;' +
    ' face=t==0?Tier[0]:t==2?Tier[2]:Tier[4];edge=t==0?Tier[1]:t==2?Tier[3]:Tier[5];}' +
    'vec3 c=face*(.5+1.4*lam+.4*fil)+edge*(e*.85+.25*f4)+.15*sp;' +
    'gl_FragColor=vec4(toSrgb(ease(c,.6,1.1)),1.);}';
  var TVS = 'attribute vec3 p;attribute vec4 c;uniform mat4 vp;varying vec4 vc;void main(){vc=c;gl_Position=vp*vec4(p,1.);}';
  var TFS = 'precision mediump float;varying vec4 vc;' +
    'void main(){vec3 l=max(vc.rgb,0.);l=mix(l*12.92,1.055*pow(l,vec3(1./2.4))-.055,step(.0031308,l));vec3 o=min(l,1.)*vc.a;gl_FragColor=vec4(o,max(o.r,max(o.g,o.b)));}';
  function prog(vs, fs) {
    var pr = gl.createProgram();
    [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]].forEach(function (s) {
      var o = gl.createShader(s[0]); gl.shaderSource(o, s[1]); gl.compileShader(o);
      if (!gl.getShaderParameter(o, gl.COMPILE_STATUS) && window.console) console.warn(gl.getShaderInfoLog(o));
      gl.attachShader(pr, o);
    });
    gl.linkProgram(pr);
    return pr;
  }
  var PR = prog(VS, FS), TP = prog(TVS, TFS);
  var A = { p: gl.getAttribLocation(PR, 'p'), n: gl.getAttribLocation(PR, 'n'), k: gl.getAttribLocation(PR, 'k') };
  var TA = { p: gl.getAttribLocation(TP, 'p'), c: gl.getAttribLocation(TP, 'c') };
  var U = {}, TU = { vp: gl.getUniformLocation(TP, 'vp') };
  ['vp', 'm', 'eye', 'TrimFace', 'TrimRim', 'Tier', 'Danger', 'CtaB', 'CtaD'].concat(Object.keys(HULL))
    .forEach(function (k) { U[k] = gl.getUniformLocation(PR, k); });
  gl.useProgram(PR);
  Object.keys(HULL).forEach(function (k) { gl.uniform3fv(U[k], HULL[k]); });

  /* ---------- the model ---------- */
  var parts = [], X = null, radius = 120, center = [0, 0, 0], domain = 'Jade';
  function inflate(buf) {
    var b = new Uint8Array(buf);
    if (b[0] !== 0x1f || b[1] !== 0x8b) return Promise.resolve(buf);     // the server already took the gzip off
    if (!window.DecompressionStream) return Promise.reject(new Error('no DecompressionStream'));
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  }
  function load(buf) {
    var dv = new DataView(buf), jl = dv.getUint32(12, true);
    var J = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jl)));
    var bin = 20 + jl + 8;
    X = J.asset.extras;
    function data(i, T, n) {
      var a = J.accessors[i], bv = J.bufferViews[a.bufferView];
      return new T(buf, bin + (bv.byteOffset || 0) + (a.byteOffset || 0), a.count * n);
    }
    function vbo(d) { var o = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, o); gl.bufferData(gl.ARRAY_BUFFER, d, gl.STATIC_DRAW); return o; }
    var lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    J.nodes.forEach(function (nd) {
      var pm = J.meshes[nd.mesh].primitives[0], at = pm.attributes, pa = J.accessors[at.POSITION], ia = J.accessors[pm.indices];
      for (var k = 0; k < 3; k++) { lo[k] = Math.min(lo[k], pa.min[k]); hi[k] = Math.max(hi[k], pa.max[k]); }
      var big = ia.componentType === 5125;
      var ib = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, data(pm.indices, big ? Uint32Array : Uint16Array, 1), gl.STATIC_DRAW);
      var ex = nd.extras || {};
      parts.push({
        name: nd.name, head: ex.head || [0, 0, 0], spin: ex.spin, takes: ex.takes,
        pb: vbo(data(at.POSITION, Float32Array, 3)), nb: vbo(data(at._NORMAL8, Int8Array, 4)), kb: vbo(data(at._ARK, Uint8Array, 4)),
        ib: ib, count: ia.count, type: big ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT
      });
    });
    center = [(lo[0] + hi[0]) / 2, (lo[1] + hi[1]) / 2, (lo[2] + hi[2]) / 2];
    radius = Math.hypot(hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]) / 2;
    trails = X.trails.map(function () { return []; });
    pickers(); paint(domain);
    box.classList.add('ready');
    kick();
  }

  /* ---------- matrices ---------- */
  function mul(a, b) { var o = new Float32Array(16); for (var i = 0; i < 4; i++) for (var j = 0; j < 4; j++) { var s = 0; for (var k = 0; k < 4; k++) s += a[k * 4 + j] * b[i * 4 + k]; o[i * 4 + j] = s; } return o; }
  function persp(f, asp, n, fr) { var t = 1 / Math.tan(f / 2); return new Float32Array([t / asp, 0, 0, 0, 0, t, 0, 0, 0, 0, (fr + n) / (n - fr), -1, 0, 0, 2 * fr * n / (n - fr), 0]); }
  function look(e, c) {
    var z = norm([e[0] - c[0], e[1] - c[1], e[2] - c[2]]), x = norm(cross([0, 1, 0], z)), y = cross(z, x);
    return new Float32Array([x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, e), -dot(y, e), -dot(z, e), 1]);
  }
  function norm(v) { var l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; }
  function cross(a, b) { return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]; }
  function dot(a, b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
  function quatMat(q) {
    var x = q[0], y = q[1], z = q[2], w = q[3];
    return new Float32Array([1 - 2 * (y * y + z * z), 2 * (x * y + z * w), 2 * (x * z - y * w), 0, 2 * (x * y - z * w), 1 - 2 * (x * x + z * z), 2 * (y * z + x * w), 0,
      2 * (x * z + y * w), 2 * (y * z - x * w), 1 - 2 * (x * x + y * y), 0, 0, 0, 0, 1]);
  }
  function axisAngle(a, t) { var s = Math.sin(t / 2); return [a[0] * s, a[1] * s, a[2] * s, Math.cos(t / 2)]; }
  function qmul(a, b) {
    return [a[3] * b[0] + a[0] * b[3] + a[1] * b[2] - a[2] * b[1], a[3] * b[1] - a[0] * b[2] + a[1] * b[3] + a[2] * b[0],
      a[3] * b[2] + a[0] * b[1] - a[1] * b[0] + a[2] * b[3], a[3] * b[3] - a[0] * b[0] - a[1] * b[1] - a[2] * b[2]];
  }
  function slerpId(q, w) { // identity -> q by w (small angles: a normalised lerp is exact enough)
    var s = w < 0 ? -1 : 1, a = Math.abs(w), r = [q[0] * a, q[1] * a, q[2] * a, 1 - a + q[3] * a], l = Math.hypot(r[0], r[1], r[2], r[3]);
    return [r[0] * s / l, r[1] * s / l, r[2] * s / l, r[3] / l];
  }
  function trs(q, pivot, off) { // rotate by q about pivot, then move by off
    var R = quatMat(q), p = pivot, o = off || [0, 0, 0];
    for (var i = 0; i < 3; i++) R[12 + i] = p[i] + o[i] - (R[i] * p[0] + R[4 + i] * p[1] + R[8 + i] * p[2]);
    return R;
  }
  function apply(M, v) { return [M[0] * v[0] + M[4] * v[1] + M[8] * v[2] + M[12], M[1] * v[0] + M[5] * v[1] + M[9] * v[2] + M[13], M[2] * v[0] + M[6] * v[1] + M[10] * v[2] + M[14]]; }

  /* ---------- the streams ---------- */
  var trails = [], tbuf = gl.createBuffer(), clock = 0, sailed = 0;
  var SPEED = 60;       // how fast the page sails the Ark, model units a second (the streams run about two Arks long)
  function lay(ship, dt) {
    var life = X.trailSeconds;
    sailed += SPEED * dt;
    X.trails.forEach(function (t, i) {
      var pts = trails[i], at = apply(ship, t.position);
      at[2] += sailed;                       // the sea's frame: the Ark sails down +z
      var last = pts[pts.length - 1];
      if (!last || clock - last.t > 1 / 30) pts.push({ p: at, t: clock }); else last.p = at;
      while (pts.length > 2 && clock - pts[0].t > life) pts.shift();
    });
  }
  function drawTrails(VP, eye) {
    var pal = X.palette.domains[domain].trail, core = pal[0], hiC = pal[1], life = X.trailSeconds, a0 = X.trailAlpha, endW = X.trailEndWidth;
    var out = [];
    trails.forEach(function (pts, i) {
      var w0 = X.trails[i].width / 2, prev = null;
      for (var j = pts.length - 1; j >= 0; j--) {
        var q = pts[j], p = [q.p[0], q.p[1], q.p[2] - sailed], u = Math.min(1, (clock - q.t) / life);
        var nx = pts[j === pts.length - 1 ? j - 1 : j + 1] || q, np = [nx.p[0], nx.p[1], nx.p[2] - sailed];
        var dir = j === pts.length - 1 ? [p[0] - np[0], p[1] - np[1], p[2] - np[2]] : [np[0] - p[0], np[1] - p[1], np[2] - p[2]];
        var side = norm(cross(dir, [eye[0] - p[0], eye[1] - p[1], eye[2] - p[2]])), w = w0 * (1 + (endW - 1) * u);
        var al = u < 0.45 ? a0 + (a0 * 0.5 - a0) * u / 0.45 : a0 * 0.5 * (1 - (u - 0.45) / 0.55);
        var c = [core[0] + (hiC[0] - core[0]) * u, core[1] + (hiC[1] - core[1]) * u, core[2] + (hiC[2] - core[2]) * u, al];
        var L = [p[0] + side[0] * w, p[1] + side[1] * w, p[2] + side[2] * w], R = [p[0] - side[0] * w, p[1] - side[1] * w, p[2] - side[2] * w];
        if (prev) out.push.apply(out, prev[0].concat(prev[2], prev[1], prev[2], L, c, prev[1], prev[2], R, c, L, c));
        prev = [L, R, c];
      }
    });
    if (!out.length) return;
    gl.useProgram(TP);
    gl.uniformMatrix4fv(TU.vp, false, VP);
    gl.bindBuffer(gl.ARRAY_BUFFER, tbuf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(out), gl.DYNAMIC_DRAW);
    gl.enableVertexAttribArray(TA.p); gl.vertexAttribPointer(TA.p, 3, gl.FLOAT, false, 28, 0);
    gl.enableVertexAttribArray(TA.c); gl.vertexAttribPointer(TA.c, 4, gl.FLOAT, false, 28, 12);
    gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE);   // additive light, the way the game's stream blends (alpha = its brightest channel)
    gl.depthMask(false);
    gl.drawArrays(gl.TRIANGLES, 0, out.length / 7);
    gl.depthMask(true); gl.disable(gl.BLEND);
    gl.disableVertexAttribArray(TA.c);
  }

  /* ---------- camera, motion and input ---------- */
  var yaw = 1.2, pitch = 0.28, dist = 3.1, idle = 0, last = 0, held = false;
  var calm = function () { return document.documentElement.classList.contains('mo-off') || (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches && !document.documentElement.classList.contains('mo-full')); };
  var visible = true, raf = 0, D2R = Math.PI / 180;
  function frame(t) {
    raf = 0;
    t = t || 0;
    var dt = last ? Math.min(0.05, (t - last) / 1000) : 0; last = t;
    var still = calm();
    if (still) dt = held ? dt : 0;
    else clock += dt;
    if (!held) { idle += dt; if (idle > 1.2 && !still) yaw += dt * 0.18; }
    var w = cv.clientWidth, h = cv.clientHeight, dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) { cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr); }
    gl.viewport(0, 0, cv.width, cv.height);
    gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT); gl.enable(gl.DEPTH_TEST);

    // the swell the helm rides (ArkRoundModel: roll, pitch and heave over its period) and a slow weave the bells steer
    var sw = X.swell, ph = 2 * Math.PI * clock / sw.SwellPeriod, steer = Math.sin(clock * 0.31), climb = Math.sin(clock * 0.23 + 1.3);
    var q = qmul(axisAngle([0, 0, 1], sw.SwellRoll * D2R * Math.sin(ph)), axisAngle([1, 0, 0], sw.SwellPitch * D2R * Math.sin(ph * 0.7 + 0.8)));
    q = qmul(axisAngle([0, 1, 0], -steer * sw.WeaveYaw * 0.25 * D2R), q);
    var ship = trs(q, center, [0, sw.SwellHeave * Math.sin(ph + 1.1), 0]);
    lay(ship, dt);

    var r = radius * dist, aim = [center[0], center[1], center[2] - radius * 0.3];   // a little aft, so the streams show
    var eye = [aim[0] + r * Math.cos(pitch) * Math.sin(yaw), aim[1] + r * Math.sin(pitch), aim[2] + r * Math.cos(pitch) * Math.cos(yaw)];
    var VP = mul(persp(0.62, w / Math.max(1, h), radius * 0.05, radius * 14), look(eye, aim));
    gl.useProgram(PR);
    gl.uniformMatrix4fv(U.vp, false, VP); gl.uniform3fv(U.eye, eye);
    parts.forEach(function (p) {
      var M = ship;
      if (p.spin) M = mul(ship, trs(axisAngle(p.spin.axis, p.spin.degreesPerSecond * D2R * clock), [0, 0, 0]));
      else if (p.takes) {
        var tq = qmul(slerpId(steer > 0 ? p.takes.yawLeft : p.takes.yawRight, Math.abs(steer)), slerpId(climb > 0 ? p.takes.pitchUp : p.takes.pitchDown, Math.abs(climb)));
        M = mul(ship, trs(tq, p.head));
      }
      gl.uniformMatrix4fv(U.m, false, M);
      gl.bindBuffer(gl.ARRAY_BUFFER, p.pb); gl.enableVertexAttribArray(A.p); gl.vertexAttribPointer(A.p, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, p.nb); gl.enableVertexAttribArray(A.n); gl.vertexAttribPointer(A.n, 4, gl.BYTE, true, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, p.kb); gl.enableVertexAttribArray(A.k); gl.vertexAttribPointer(A.k, 4, gl.UNSIGNED_BYTE, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, p.ib); gl.drawElements(gl.TRIANGLES, p.count, p.type, 0);
    });
    gl.disableVertexAttribArray(A.n); gl.disableVertexAttribArray(A.k);
    drawTrails(VP, eye);
    if (visible && (!still || held)) raf = requestAnimationFrame(frame);
  }
  function kick() { if (!raf && parts.length) raf = requestAnimationFrame(frame); }

  var pts = new Map(), pd = 0;
  cv.addEventListener('pointerdown', function (e) { if (cv.setPointerCapture) cv.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); held = true; idle = 0; box.classList.add('drag'); kick(); });
  cv.addEventListener('pointermove', function (e) {
    if (!pts.has(e.pointerId)) return;
    var q = pts.get(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]);
    if (pts.size >= 2) {
      var v = Array.from(pts.values()), d = Math.hypot(v[0][0] - v[1][0], v[0][1] - v[1][1]);
      if (pd) dist = Math.max(0.9, Math.min(6, dist * pd / d)); pd = d; kick(); return;
    }
    yaw -= (e.clientX - q[0]) * 0.008; pitch = Math.max(-1.2, Math.min(1.3, pitch + (e.clientY - q[1]) * 0.006)); kick();
  });
  function up(e) { pts.delete(e.pointerId); pd = 0; if (!pts.size) { held = false; idle = 0; box.classList.remove('drag'); kick(); } }
  cv.addEventListener('pointerup', up); cv.addEventListener('pointercancel', up);
  cv.addEventListener('wheel', function (e) { e.preventDefault(); dist = Math.max(0.9, Math.min(6, dist * Math.exp(e.deltaY * 0.0012))); idle = 0; kick(); }, { passive: false });
  cv.addEventListener('keydown', function (e) {
    var k = e.key;
    if (k === 'ArrowLeft') yaw += 0.15; else if (k === 'ArrowRight') yaw -= 0.15; else if (k === 'ArrowUp') pitch = Math.min(1.3, pitch + 0.1);
    else if (k === 'ArrowDown') pitch = Math.max(-1.2, pitch - 0.1); else if (k === '+' || k === '=') dist = Math.max(0.9, dist / 1.15);
    else if (k === '-') dist = Math.min(6, dist * 1.15); else return;
    e.preventDefault(); idle = 0; kick();
  });
  if ('IntersectionObserver' in window) new IntersectionObserver(function (es) { visible = es[0].isIntersecting; if (visible) { last = 0; kick(); } }).observe(cv);
  new MutationObserver(kick).observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

  /* ---------- the domain: the trim, the prisms and the streams (the colour set in the file) ---------- */
  function paint(k) {
    var pal = X && X.palette.domains[k];
    if (!pal) return;
    domain = k;
    gl.useProgram(PR);
    gl.uniform3fv(U.TrimFace, pal.prism[0]); gl.uniform3fv(U.TrimRim, pal.prism[1]);
    gl.uniform3fv(U.Tier, [].concat(pal.prism[0], pal.prism[1], pal.shielded[0], pal.shielded[1], pal.supershielded[0], pal.supershielded[1], [0, 0, 0], [0, 0, 0]));
    gl.uniform3fv(U.Danger, X.palette.danger); gl.uniform3fv(U.CtaB, X.palette.cta[0]); gl.uniform3fv(U.CtaD, X.palette.cta[1]);
    Array.prototype.forEach.call(box.querySelectorAll('[data-adom]'), function (b) { b.setAttribute('aria-checked', String(b.dataset.adom === k)); });
    kick();
  }
  var swatch = {};
  function pickers() {
    var pick = box.querySelector('.doms');
    if (!pick || !X) return;
    pick.innerHTML = Object.keys(X.palette.domains).map(function (k) {
      return '<button type="button" role="radio" data-adom="' + k + '" aria-checked="false" style="--sw:' + (swatch[k] || '#fff') + '"><i></i><span>' + k + '</span></button>';
    }).join('');
  }
  box.addEventListener('click', function (e) { var b = e.target.closest('[data-adom]'); if (b) paint(b.dataset.adom); });
  fetch('/fleet-codex/fleet.json').then(function (r) { return r.json(); }).then(function (d) {
    Object.keys(d.palette.domains).forEach(function (k) { swatch[k] = d.palette.domains[k].signal; });
    domain = d.palette.default || domain;
    if (X) { pickers(); paint(domain); }
  }).catch(function () { /* keeps the Jade default */ });

  var src = box.getAttribute('data-src');
  var go = function () {
    fetch(src).then(function (r) { if (!r.ok) throw new Error(r.status); return r.arrayBuffer(); }).then(inflate).then(load)
      .catch(function () { box.classList.add('no3d'); });
  };
  if ('IntersectionObserver' in window) {
    var lio = new IntersectionObserver(function (es) { if (es[0].isIntersecting) { lio.disconnect(); go(); } }, { rootMargin: '400px' });
    lio.observe(box);
  } else go();
})();
