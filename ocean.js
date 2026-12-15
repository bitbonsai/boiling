(() => {
  const canvas = document.getElementById('ocean');
  const vignette = document.getElementById('ocean-vignette');
  const mobile = innerWidth < 768 || innerHeight < 500;
  const fallback = 'linear-gradient(180deg,#584a40 0%,#31545d 42%,#0d313d 100%)';
  const gl = mobile ? null : canvas.getContext('webgl', { antialias: false, alpha: false });
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const scenes = { surface: 0, deep: 1, current: 2, tangle: 3, raft: 4, sail: 5 };
  let target = -1;
  let raftT = -1;
  let current = 0;
  let running = false;
  const started = performance.now();

  window.setOceanScene = name => {
    const next = name in scenes ? scenes[name] : -1;
    if (next === scenes.raft && target !== scenes.raft) raftT = (performance.now() - started) / 1000;
    if (next !== scenes.raft) raftT = -1;
    target = next;
    const wasRunning = running;
    running = target >= 0;
    if (running && gl) {
      if (!wasRunning) {
        // Resuming from hidden: snap to the new scene and paint before reveal,
        // so the stale frame from the last shown scene never flashes.
        current = target;
        draw(performance.now());
      } else if (reduced) {
        draw(performance.now());
      }
    }
    canvas.classList.toggle('visible', target >= 0);
    vignette.classList.toggle('visible', target >= 0);
  };

  if (!gl) {
    canvas.style.background = fallback;
    const context = canvas.getContext('2d');
    const gradient = context?.createLinearGradient(0, 0, 0, 100);
    if (context && gradient) {
      canvas.width = 1;
      canvas.height = 100;
      gradient.addColorStop(0, '#584a40');
      gradient.addColorStop(.42, '#31545d');
      gradient.addColorStop(1, '#0d313d');
      context.fillStyle = gradient;
      context.fillRect(0, 0, 1, 100);
    }
    return;
  }

  const vertexSource = `
    attribute vec2 position;
    void main() { gl_Position = vec4(position, 0.0, 1.0); }
  `;

  const fragmentSource = `
    precision highp float;
    uniform vec2 resolution;
    uniform float time;
    uniform float scene;
    uniform float raftStart;

    // Stable sub-pixel grain breaks up banding in dark gradients.

    float hash(vec2 p) {
      vec3 q = fract(p.xyx * vec3(0.1031, 0.1030, 0.0973));
      q += dot(q, q.yzx + 33.33);
      return fract((q.x + q.y) * q.z);
    }

    float noise(vec2 p) {
      vec2 i = floor(p);
      vec2 f = fract(p);
      f = f * f * (3.0 - 2.0 * f);
      return mix(
        mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x),
        mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0)), f.x),
        f.y
      );
    }


    float sdTriangle(vec2 p, vec2 p0, vec2 p1, vec2 p2) {
      vec2 e0 = p1 - p0, e1 = p2 - p1, e2 = p0 - p2;
      vec2 v0 = p - p0, v1 = p - p1, v2 = p - p2;
      vec2 pq0 = v0 - e0 * clamp(dot(v0, e0) / dot(e0, e0), 0.0, 1.0);
      vec2 pq1 = v1 - e1 * clamp(dot(v1, e1) / dot(e1, e1), 0.0, 1.0);
      vec2 pq2 = v2 - e2 * clamp(dot(v2, e2) / dot(e2, e2), 0.0, 1.0);
      float s = sign(e0.x * e2.y - e0.y * e2.x);
      vec2 d = min(min(vec2(dot(pq0, pq0), s * (v0.x * e0.y - v0.y * e0.x)),
                       vec2(dot(pq1, pq1), s * (v1.x * e1.y - v1.y * e1.x))),
                       vec2(dot(pq2, pq2), s * (v2.x * e2.y - v2.y * e2.x)));
      return -sqrt(d.x) * sign(d.y);
    }

    float fold(vec2 p, vec2 a, vec2 b, vec2 c) {
      float aa = 0.85 / resolution.y;
      return 1.0 - smoothstep(-aa, aa, sdTriangle(p, a, b, c));
    }

    // Height and slope together. Bend shorter ripples around the longer swells.
    vec3 waves(vec2 p, float t, float footprint) {
      vec3 field = vec3(0.0);
      vec2 dir = vec2(0.48, 0.88);
      float k = 0.95;
      float weight = 0.095;
      for (int i = 0; i < 13; i++) {
        float phase = dot(dir, p) * k + t * sqrt(9.81 * k) + float(i) * 13.7;
        float crest = exp(sin(phase) - 1.0);
        float slope = crest * cos(phase);
        float filterWeight = 1.0 - smoothstep(0.45, 2.4, footprint * k);
        field += filterWeight * weight * vec3((crest - 0.466) / k, dir * slope);
        p -= dir * slope * (0.72 / k);
        dir = mat2(-0.737, 0.676, -0.676, -0.737) * dir;
        weight *= 0.942;
        k *= 1.59;
      }
      return field;
    }

    float clouds(vec2 p) {
      float density = 0.0;
      float weight = 0.53;
      for (int i = 0; i < 5; i++) {
        density += noise(p) * weight;
        p = mat2(1.62, 1.23, -1.23, 1.62) * p + 12.3;
        weight *= 0.5;
      }
      return density;
    }

    vec3 skyColor(vec3 ray, vec3 sun, float dawn, float day) {
      float y = max(ray.y, 0.0);
      float angle = length(ray - sun);
      vec3 horizon = mix(vec3(0.61, 0.72, 0.79), vec3(1.0, 0.56, 0.32), dawn);
      vec3 zenith = mix(vec3(0.08, 0.20, 0.32), vec3(0.16, 0.21, 0.34), dawn);
      zenith += day * vec3(0.09, 0.22, 0.34);
      vec3 sky = mix(zenith, horizon, exp(-y * 6.0));
      sky += vec3(1.0, 0.57, 0.21) * dawn * exp(-angle * 4.0) * 0.65;
      return sky;
    }

    void main() {
      vec2 uv = gl_FragCoord.xy / resolution;
      vec2 screen = (gl_FragCoord.xy - 0.5 * resolution) / resolution.y;

      float deep = smoothstep(0.35, 1.2, scene);
      float fast = smoothstep(1.15, 2.2, scene);
      float tangle = smoothstep(2.35, 2.95, scene) * (1.0 - smoothstep(3.25, 3.85, scene));
      float calm = smoothstep(3.25, 4.0, scene);
      float sunrise = 1.0 - smoothstep(0.28, 0.92, scene);
      float grain = (hash(gl_FragCoord.xy) - 0.5) / 255.0;
      float underwater = smoothstep(0.52, 0.88, scene) * (1.0 - smoothstep(1.18, 1.55, scene));
      if (underwater > 0.5) {
        float depth = 1.0 - uv.y;
        float source = (screen.x - 0.32) / (depth + 0.58);
        float underwaterTime = time * 0.31;
        float shafts = clouds(vec2(source * 8.0, underwaterTime * 0.13));
        float fine = noise(vec2(source * 74.0, underwaterTime * 0.32));
        float light = exp(-depth * 3.2 - source * source * 1.45);
        vec3 water = mix(vec3(0.008, 0.054, 0.102), vec3(0.02, 0.31, 0.42), exp(-depth * 2.5));
        water += vec3(0.22, 0.56, 0.60) * light * (0.25 + shafts * shafts * (1.4 + fine));
        // Look up through the underside of the wind-rippled surface.
        if (depth < 0.26) {
          float d = 0.32 - depth;
          vec2 pos = vec2(screen.x, 0.74) * 2.0 / d;
          vec3 ripple = waves(pos, underwaterTime * 0.27, 1.5 / (resolution.y * d * d));
          float shimmer = smoothstep(-0.09, 0.16, ripple.z + ripple.y * source);
          water += vec3(0.39, 0.68, 0.67) * (shimmer - 0.32) * light * (1.0 - smoothstep(0.0, 0.26, depth));
        }
        gl_FragColor = vec4(water + grain, 1.0);
        return;
      }

      float horizon = mix(0.565, 0.61, deep) - calm * 0.035;
      float belowHorizon = horizon - uv.y;
      vec3 viewRay = normalize(vec3(screen.x, -belowHorizon, 0.92));
      vec3 sun = normalize(vec3(min(0.48, 0.31 * resolution.x / resolution.y), mix(0.042, 0.255, calm) - 0.021 * sunrise, 0.92));
      vec3 sunlight = mix(vec3(1.0, 0.68, 0.36), vec3(1.0, 0.95, 0.82), calm) * (sunrise + calm);
      if (belowHorizon <= 0.0) {
        vec3 sky = skyColor(viewRay, sun, sunrise, calm);
        float angle = length(viewRay - sun);
        vec2 p = viewRay.xz / (viewRay.y + 0.055) * vec2(0.75, 1.25);
        p.x += time * 0.012;
        float density = clouds(p);
        float cover = smoothstep(0.43, 0.72, density) * smoothstep(0.0, 0.055, viewRay.y);
        vec3 cloud = mix(vec3(0.89, 0.91, 0.94), vec3(0.48, 0.28, 0.31), sunrise);
        cloud += sunlight * exp(-angle * 3.5) * (1.2 - density);
        sky = mix(sky, cloud, cover * 0.82);
        float disk = 1.0 - smoothstep(0.017, 0.019, angle);
        sky += sunlight * (disk * 2.0 + 0.46 * exp(-angle * 15.0) + 0.48 * exp(-angle * 55.0)) * (1.0 - cover * 0.68);
        gl_FragColor = vec4(sky + grain, 1.0);
        return;
      }

      float distanceToHorizon = 2.4 / max(belowHorizon, 0.007);
      float waveTime = time * mix(0.27, 0.48, fast) * mix(1.0, 0.34, calm) * (1.0 - 0.69 * sunrise);
      float amplitude = 0.60 + fast * 0.25 + tangle * 0.55 - calm * 0.46;
      vec2 world = vec2(screen.x, 0.92) * distanceToHorizon;
      float footprint = distanceToHorizon * distanceToHorizon / (2.4 * resolution.y);
      vec3 field = waves(world, waveTime, footprint) * amplitude;
      vec2 boat = vec2(0.0);
      float tilt = 0.0;
      float wake = 0.0;
      if (calm > 0.02) {
        float progress = raftStart < 0.0 ? 0.73 : fract((time - raftStart) / 38.0);
        float rx = mix(-0.11, 1.11, progress);
        float waterline = 0.265;
        float scale = 2.4 / (horizon - waterline);
        float center = (rx - 0.5) * resolution.x / resolution.y;
        // Sample both ends so the hull rides the swell without following every ripple.
        float aft = waves(vec2(center - 0.05, 0.92) * scale, waveTime, 0.16).x;
        float fore = waves(vec2(center + 0.05, 0.92) * scale, waveTime, 0.16).x;
        tilt = (fore - aft) * 0.88;
        boat = vec2(screen.x - center, uv.y - waterline - (aft + fore) * 0.044);

        // Two trains of diverging ripples disturb the reflected sky behind the bow.
        float trail = 0.058 - boat.x;
        float spread = abs(boat.y + field.z * 0.046) - trail * 0.145;
        float band = spread / (0.008 + max(trail, 0.0) * 0.045);
        float envelope = exp(-band * band - max(trail, 0.0) * 5.0) * smoothstep(-0.012, 0.024, trail);
        wake = envelope * cos(spread * 510.0 + trail * 19.0);
        field.yz += vec2(0.014, 0.065 * sign(boat.y)) * wake;
      }
      float height = field.x;
      vec3 normal = normalize(vec3(-field.y, 1.0, -field.z));
      vec3 reflectedRay = reflect(viewRay, normal);
      reflectedRay.y = abs(reflectedRay.y);
      vec3 reflection = skyColor(reflectedRay, sun, sunrise, calm);
      float facing = clamp(dot(-viewRay, normal), 0.0, 1.0);
      float fresnel = 0.025 + 0.975 * pow(1.0 - facing, 5.0);
      vec3 water = mix(vec3(0.01, 0.11, 0.16), vec3(0.015, 0.29, 0.36), calm);
      water += vec3(0.02, 0.16, 0.17) * smoothstep(-0.06, 0.12, height) * (0.55 + calm);
      vec3 color = sqrt(mix(water * water, reflection * reflection, fresnel));
      float angle = length(reflectedRay - sun);
      float roughness = 0.023 + 0.055 * smoothstep(0.02, 1.8, footprint);
      float glint = exp(-angle * angle / (roughness * roughness));
      // Distant unresolved highlights spread out and lose intensity.
      float sparkle = glint * 1.65 * (0.023 / roughness);
      color += sunlight * (sparkle + 0.24 * exp(-angle * 13.0)) * (0.42 + fresnel) * smoothstep(0.0, 0.065, belowHorizon);
      vec3 haze = skyColor(vec3(viewRay.x, 0.0, viewRay.z), sun, sunrise, calm);
      color = mix(color, haze, 0.62 * exp(-belowHorizon * 65.0));
      if (calm > 0.02) {
        color += vec3(0.32, 0.45, 0.46) * max(wake, 0.0) * 0.32;
        if (abs(boat.x) < 0.13 && abs(boat.y) < 0.14) {
          // Clip the paper at the moving waterline, then reflect from that same edge.
          float edge = boat.y - field.z * 0.052 - wake * 0.002 - 0.004;
          vec2 shadow = vec2((boat.x + 0.006) / 0.068, edge / 0.012);
          color *= 1.0 - 0.78 * exp(-dot(shadow, shadow));
          bool mirror = edge < 0.0;
          vec2 q = boat;
          if (mirror) {
            q.y -= 2.45 * edge;
            q += field.yz * vec2(0.42, 0.83) * smoothstep(0.0, 0.035, -edge);
          }
          q = mat2(cos(tilt), -sin(tilt), sin(tilt), cos(tilt)) * q;

          vec2 stern = vec2(-0.092, 0.047);
          vec2 bow = vec2(0.096, 0.056);
          vec2 left = vec2(-0.052, -0.003);
          vec2 right = vec2(0.054, -0.003);
          vec2 peak = vec2(-0.011, 0.099);
          vec2 seam = vec2(0.009, 0.019);
          vec3 paper = mix(color, vec3(0.45, 0.36, 0.27), fold(q, stern, bow, seam));
          paper = mix(paper, vec3(0.78, 0.72, 0.64), fold(q, left, right, peak));
          paper = mix(paper, vec3(1.0, 0.98, 0.90), fold(q, peak, vec2(0.001, 0.012), right));
          paper = mix(paper, vec3(0.66, 0.58, 0.49), fold(q, left, right, seam));
          vec3 cream = mix(vec3(0.79, 0.73, 0.64), vec3(1.0, 0.98, 0.92), smoothstep(0.0, 0.035, q.y));
          paper = mix(paper, cream * 0.92, fold(q, stern, left, right));
          paper = mix(paper, cream * 0.76, fold(q, bow, right, left));
          paper = mix(paper, cream, fold(q, bow, right, vec2(-0.039, 0.001)));
          float opacity = mirror ? 0.40 * (1.0 - smoothstep(0.0, 0.074, -edge)) : 1.0;
          color = mix(color, paper, opacity * calm);
          float rim = 1.0 - smoothstep(0.0, 0.0024, abs(edge + 0.001));
          color += vec3(0.56, 0.76, 0.78) * rim * (1.0 - smoothstep(0.048, 0.065, abs(boat.x))) * (0.34 + 0.24 * wake);
        }
      }
      gl_FragColor = vec4(color + grain, 1.0);
    }
  `;

  function compile(type, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }

  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);

  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);
  const position = gl.getAttribLocation(program, 'position');
  gl.enableVertexAttribArray(position);
  gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);

  const resolution = gl.getUniformLocation(program, 'resolution');
  const time = gl.getUniformLocation(program, 'time');
  const scene = gl.getUniformLocation(program, 'scene');
  const raftStart = gl.getUniformLocation(program, 'raftStart');

  function resize() {
    const density = Math.min(devicePixelRatio, 2);
    const width = Math.floor(innerWidth * density);
    const height = Math.floor(innerHeight * density);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
      gl.viewport(0, 0, width, height);
    }
  }

  function draw(now) {
    if (!running) return;
    resize();
    current += (target - current) * (reduced ? 1 : 0.035);
    gl.uniform2f(resolution, canvas.width, canvas.height);
    gl.uniform1f(time, reduced ? 12 : (now - started) / 1000);
    gl.uniform1f(scene, current);
    gl.uniform1f(raftStart, reduced ? -1 : raftT);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    if (!reduced) requestAnimationFrame(draw);
  }

  addEventListener('resize', () => {
    if (reduced) draw(performance.now());
  });
})();
