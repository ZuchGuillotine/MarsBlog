import { Canvas, useFrame, useLoader, useThree } from '@react-three/fiber';
import { OrbitControls } from '@react-three/drei';
import { useEffect, useMemo, useRef, useState } from 'react';
import * as THREE from 'three';

/*
 * Earth orbit on 1 December 2026, from the CelesTrak public catalog, with the
 * option to add the 1,000,000 satellites of the FCC-authorized Starmind system.
 *
 * Catalog: public/data/orbits/catalog-snapshot.bin (built by
 * scripts/orbit-catalog/build_snapshot.py). Starmind: generated in the browser
 * from the six shells in FCC grant DA 26-1273, split evenly across shells.
 * Both are propagated on the GPU as two-body Kepler orbits.
 */

const EARTH_RADIUS_KM = 6378.137;
const MEAN_MOTION_AT_1RE = Math.sqrt(398600.4418 / EARTH_RADIUS_KM ** 3); // rad/s at a = 1 Earth radius
const SIDEREAL_RATE = 7.292115e-5; // rad/s
const TIME_SCALE = 240; // simulated seconds per real second: a 95-minute orbit takes ~24 s
const STARMIND_TOTAL = 1_000_000;
const SNAPSHOT_EPOCH = Date.UTC(2026, 11, 1, 0, 0, 0);

// FCC grant DA 26-1273, nominal operational altitudes (km) and inclinations (deg).
const STARMIND_SHELLS: Array<[number, number, number, number]> = [
  [550, 568, 26, 32],
  [565, 585, 97.7, 97.7],
  [686, 718, 30, 30],
  [707, 744, 97.2, 97.2],
  [946, 978, 30, 30],
  [967, 1002, 99.4, 99.4],
];

export const STAGES = [
  { key: 'today', label: 'Today', caption: 'December 2026', count: 0 },
  { key: '2035', label: '2035', caption: 'FCC milestone: 10% deployed', count: 100_000 },
  { key: '2038', label: '2038', caption: 'FCC milestone: 50% deployed', count: 500_000 },
  { key: '2040', label: '2040', caption: 'FCC deadline: all 1,000,000', count: 1_000_000 },
] as const;

const COLORS = {
  active: '#8fd0ff',
  inactive: '#8b97a8',
  rocket: '#ffd38a',
  debris: '#ff8a5c',
  starmind: '#f7efe2',
};

function gmstAt(ms: number) {
  const jd = ms / 86400000 + 2440587.5;
  const degrees = 280.46061837 + 360.98564736629 * (jd - 2451545.0);
  return THREE.MathUtils.degToRad(((degrees % 360) + 360) % 360);
}

const ORBIT_GLSL = /* glsl */ `
  uniform float uTime;
  uniform float uSize;
  uniform float uPixelRatio;
  uniform float uMaxSize;

  vec3 orbitPosition(float a, float e, float inc, float raan, float argp, float M) {
    float E = M + e * sin(M) + 0.5 * e * e * sin(2.0 * M);
    E = E - (E - e * sin(E) - M) / (1.0 - e * cos(E));
    float xo = a * (cos(E) - e);
    float yo = a * sqrt(1.0 - e * e) * sin(E);
    float cw = cos(argp), sw = sin(argp);
    float cO = cos(raan), sO = sin(raan);
    float ci = cos(inc), si = sin(inc);
    float x = (cO * cw - sO * sw * ci) * xo + (-cO * sw - sO * cw * ci) * yo;
    float y = (sO * cw + cO * sw * ci) * xo + (-sO * sw + cO * cw * ci) * yo;
    float z = (sw * si) * xo + (cw * si) * yo;
    // Earth-centered inertial (z = north) to three.js (y = up).
    return vec3(x, z, -y);
  }

  void place(vec3 p) {
    vec4 mv = modelViewMatrix * vec4(p, 1.0);
    gl_Position = projectionMatrix * mv;
    gl_PointSize = min(uSize * uPixelRatio / max(-mv.z, 0.1), uMaxSize * uPixelRatio);
  }
`;

const CATALOG_VERTEX = /* glsl */ `
  attribute vec4 aOrbitA; // a (Earth radii), e, inclination, RAAN
  attribute vec4 aOrbitB; // argument of perigee, mean anomaly at epoch, type
  uniform vec3 uColors[4];
  varying vec3 vColor;
  varying float vAlpha;
  ${ORBIT_GLSL}
  void main() {
    float a = aOrbitA.x;
    float n = ${MEAN_MOTION_AT_1RE.toFixed(10)} / (a * sqrt(a));
    vec3 p = orbitPosition(a, aOrbitA.y, aOrbitA.z, aOrbitA.w, aOrbitB.x, aOrbitB.y + n * uTime);
    place(p);
    int type = int(aOrbitB.z + 0.5);
    vColor = uColors[type];
    vAlpha = type == 3 ? 0.9 : 0.95;
  }
`;

const STARMIND_VERTEX = /* glsl */ `
  attribute vec4 aOrbit; // a (Earth radii), inclination, RAAN, phase
  uniform vec3 uColor;
  uniform float uAlpha;
  varying vec3 vColor;
  varying float vAlpha;
  ${ORBIT_GLSL}
  void main() {
    float a = aOrbit.x;
    float n = ${MEAN_MOTION_AT_1RE.toFixed(10)} / (a * sqrt(a));
    vec3 p = orbitPosition(a, 0.0, aOrbit.y, aOrbit.z, 0.0, aOrbit.w + n * uTime);
    place(p);
    vColor = uColor;
    vAlpha = uAlpha;
  }
`;

const POINT_FRAGMENT = /* glsl */ `
  varying vec3 vColor;
  varying float vAlpha;
  void main() {
    vec2 c = gl_PointCoord - 0.5;
    float d = dot(c, c);
    if (d > 0.25) discard;
    gl_FragColor = vec4(vColor, vAlpha * smoothstep(0.25, 0.04, d));
  }
`;

type Controller = {
  shown: number; // Starmind satellites currently drawn
  target: number;
  playing: boolean;
  loopClock: number;
  stage: number;
};

function buildStarmind(): Float32Array {
  const data = new Float32Array(STARMIND_TOTAL * 4);
  let seed = 1_000_003;
  const rand = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed - 1) / 2147483646;
  };
  const perShell = Math.floor(STARMIND_TOTAL / STARMIND_SHELLS.length);
  const planes = 360;
  let i = 0;
  STARMIND_SHELLS.forEach(([altLow, altHigh, incLow, incHigh], shell) => {
    const count = shell === STARMIND_SHELLS.length - 1 ? STARMIND_TOTAL - perShell * shell : perShell;
    const perPlane = Math.ceil(count / planes);
    for (let k = 0; k < count; k++, i++) {
      const plane = k % planes;
      const slot = Math.floor(k / planes);
      const planeRand = Math.sin((plane + 1) * 12.9898 + shell * 78.233) * 43758.5453;
      const planeJitter = planeRand - Math.floor(planeRand);
      const altitude = altLow + (altHigh - altLow) * (0.5 * planeJitter + 0.5 * rand());
      const inclination = incLow + (incHigh - incLow) * planeJitter;
      data[i * 4] = (EARTH_RADIUS_KM + altitude) / EARTH_RADIUS_KM;
      data[i * 4 + 1] = THREE.MathUtils.degToRad(inclination);
      data[i * 4 + 2] = (plane / planes) * Math.PI * 2 + shell * 0.37;
      data[i * 4 + 3] = (slot / perPlane) * Math.PI * 2 + plane * 0.61803 * Math.PI * 2 / perPlane;
    }
  });
  // Shuffle so a partly deployed constellation is spread over every shell.
  for (let j = STARMIND_TOTAL - 1; j > 0; j--) {
    const r = Math.floor(rand() * (j + 1));
    for (let c = 0; c < 4; c++) {
      const t = data[j * 4 + c];
      data[j * 4 + c] = data[r * 4 + c];
      data[r * 4 + c] = t;
    }
  }
  return data;
}

async function loadCatalog() {
  const response = await fetch('/data/orbits/catalog-snapshot.bin');
  const buffer = await response.arrayBuffer();
  const count = (buffer.byteLength / 13) | 0;
  const u16 = new Uint16Array(buffer, 0, count * 6);
  const types = new Uint8Array(buffer, count * 12, count);
  const orbitA = new Float32Array(count * 4);
  const orbitB = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    orbitA[i * 4] = u16[i] / EARTH_RADIUS_KM;
    orbitA[i * 4 + 1] = u16[count + i] / 65535;
    orbitA[i * 4 + 2] = (u16[2 * count + i] / 65535) * Math.PI;
    orbitA[i * 4 + 3] = (u16[3 * count + i] / 65535) * Math.PI * 2;
    orbitB[i * 4] = (u16[4 * count + i] / 65535) * Math.PI * 2;
    orbitB[i * 4 + 1] = (u16[5 * count + i] / 65535) * Math.PI * 2;
    orbitB[i * 4 + 2] = types[i];
  }
  return { count, orbitA, orbitB };
}

function easeInOut(t: number) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

// One pass of the timed loop, in seconds: hold on today, step through each milestone, hold, return.
const LOOP_HOLD_START = 3.5;
const LOOP_STEP = 2.4;
const LOOP_HOLD_STEP = 1.6;
const LOOP_HOLD_END = 5;
const LOOP_RETURN = 1.6;
const LOOP_LENGTH = LOOP_HOLD_START + (STAGES.length - 1) * (LOOP_STEP + LOOP_HOLD_STEP) - LOOP_HOLD_STEP + LOOP_HOLD_END + LOOP_RETURN;

function loopState(clock: number): { count: number; stage: number } {
  let t = clock % LOOP_LENGTH;
  if (t < LOOP_HOLD_START) return { count: 0, stage: 0 };
  t -= LOOP_HOLD_START;
  for (let s = 1; s < STAGES.length; s++) {
    const from = STAGES[s - 1].count;
    const to = STAGES[s].count;
    if (t < LOOP_STEP) return { count: from + (to - from) * easeInOut(t / LOOP_STEP), stage: s };
    t -= LOOP_STEP;
    if (s < STAGES.length - 1) {
      if (t < LOOP_HOLD_STEP) return { count: to, stage: s };
      t -= LOOP_HOLD_STEP;
    }
  }
  if (t < LOOP_HOLD_END) return { count: STARMIND_TOTAL, stage: STAGES.length - 1 };
  t -= LOOP_HOLD_END;
  return { count: STARMIND_TOTAL * (1 - easeInOut(Math.min(t / LOOP_RETURN, 1))), stage: 0 };
}

function Scene({
  controller,
  reducedMotion,
  onFrame,
  wantStarmind,
}: {
  controller: React.MutableRefObject<Controller>;
  reducedMotion: boolean;
  onFrame: () => void;
  wantStarmind: boolean;
}) {
  const earth = useRef<THREE.Mesh>(null);
  const starmindPoints = useRef<THREE.Points>(null);
  const simTime = useRef(0);
  const { gl } = useThree();
  const texture = useLoader(THREE.TextureLoader, '/data/orbits/earth-blue-marble.png');
  const [catalog, setCatalog] = useState<Awaited<ReturnType<typeof loadCatalog>> | null>(null);

  useEffect(() => {
    let live = true;
    loadCatalog().then((data) => live && setCatalog(data));
    return () => {
      live = false;
    };
  }, []);

  const pixelRatio = gl.getPixelRatio();

  const catalogMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: CATALOG_VERTEX,
        fragmentShader: POINT_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uSize: { value: 6.5 },
          uMaxSize: { value: 2.4 },
          uPixelRatio: { value: pixelRatio },
          uColors: {
            value: [COLORS.active, COLORS.inactive, COLORS.rocket, COLORS.debris].map((c) => new THREE.Color(c)),
          },
        },
      }),
    [pixelRatio],
  );

  const starmindMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        vertexShader: STARMIND_VERTEX,
        fragmentShader: POINT_FRAGMENT,
        transparent: true,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        uniforms: {
          uTime: { value: 0 },
          uSize: { value: 4.4 },
          uMaxSize: { value: 1.8 },
          uPixelRatio: { value: pixelRatio },
          uColor: { value: new THREE.Color(COLORS.starmind) },
          uAlpha: { value: 0.2 },
        },
      }),
    [pixelRatio],
  );

  const catalogGeometry = useMemo(() => {
    if (!catalog) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(catalog.count * 3), 3));
    geometry.setAttribute('aOrbitA', new THREE.BufferAttribute(catalog.orbitA, 4));
    geometry.setAttribute('aOrbitB', new THREE.BufferAttribute(catalog.orbitB, 4));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 12);
    return geometry;
  }, [catalog]);

  const starmindGeometry = useMemo(() => {
    if (!wantStarmind) return null;
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(STARMIND_TOTAL * 3), 3));
    geometry.setAttribute('aOrbit', new THREE.BufferAttribute(buildStarmind(), 4));
    geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 2);
    geometry.setDrawRange(0, 0);
    return geometry;
  }, [wantStarmind]);

  useEffect(
    () => () => {
      catalogGeometry?.dispose();
    },
    [catalogGeometry],
  );
  useEffect(
    () => () => {
      starmindGeometry?.dispose();
    },
    [starmindGeometry],
  );

  const gmst0 = useMemo(() => gmstAt(SNAPSHOT_EPOCH), []);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.1);
    if (!reducedMotion) simTime.current += dt * TIME_SCALE;
    const c = controller.current;
    if (c.playing) {
      c.loopClock += dt;
      const state = loopState(c.loopClock);
      c.shown = state.count;
      c.stage = state.stage;
    } else {
      const diff = c.target - c.shown;
      c.shown = Math.abs(diff) < 50 ? c.target : c.shown + diff * Math.min(1, dt * 3.2);
    }
    catalogMaterial.uniforms.uTime.value = simTime.current;
    starmindMaterial.uniforms.uTime.value = simTime.current;
    if (earth.current) earth.current.rotation.y = gmst0 + simTime.current * SIDEREAL_RATE;
    if (starmindGeometry) starmindGeometry.setDrawRange(0, Math.round(c.shown));
    onFrame();
  });

  return (
    <group rotation={[0.38, 0, -0.16]}>
      <ambientLight intensity={1.35} />
      <directionalLight position={[-4, 2.5, 5]} intensity={2.3} />
      <mesh ref={earth}>
        <sphereGeometry args={[1, 96, 96]} />
        <meshStandardMaterial map={texture} roughness={1} />
      </mesh>
      <mesh>
        <sphereGeometry args={[1.02, 64, 64]} />
        <meshBasicMaterial color="#7ab9ed" transparent opacity={0.07} side={THREE.BackSide} />
      </mesh>
      {catalogGeometry && <points geometry={catalogGeometry} material={catalogMaterial} frustumCulled={false} />}
      {starmindGeometry && (
        <points ref={starmindPoints} geometry={starmindGeometry} material={starmindMaterial} frustumCulled={false} renderOrder={2} />
      )}
    </group>
  );
}

const numberFormat = new Intl.NumberFormat('en-US');

export default function StarmindGlobe({ trackedCount = 34899 }: { trackedCount?: number }) {
  const controller = useRef<Controller>({ shown: 0, target: 0, playing: false, loopClock: 0, stage: 0 });
  const countRef = useRef<HTMLSpanElement>(null);
  const totalRef = useRef<HTMLSpanElement>(null);
  const [stage, setStage] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [wantStarmind, setWantStarmind] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const lastStage = useRef(0);

  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReducedMotion(query.matches);
    if (!query.matches) {
      // Start the timed loop a moment after the globe appears.
      const timer = window.setTimeout(() => {
        setWantStarmind(true);
        controller.current.playing = true;
        controller.current.loopClock = 0;
        setPlaying(true);
      }, 600);
      return () => window.clearTimeout(timer);
    }
  }, []);

  const onFrame = () => {
    const c = controller.current;
    const shown = Math.round(c.shown);
    if (countRef.current) countRef.current.textContent = numberFormat.format(shown);
    if (totalRef.current) totalRef.current.textContent = numberFormat.format(shown + trackedCount);
    if (c.playing && c.stage !== lastStage.current) {
      lastStage.current = c.stage;
      setStage(c.stage);
    }
  };

  const choose = (index: number) => {
    setWantStarmind(true);
    controller.current.playing = false;
    controller.current.target = STAGES[index].count;
    lastStage.current = index;
    setStage(index);
    setPlaying(false);
  };

  const togglePlay = () => {
    setWantStarmind(true);
    const c = controller.current;
    if (c.playing) {
      c.playing = false;
      c.target = c.shown;
      setPlaying(false);
    } else {
      c.playing = true;
      c.loopClock = 0;
      c.shown = 0;
      lastStage.current = 0;
      setStage(0);
      setPlaying(true);
    }
  };

  return (
    <div className="starmind-globe">
      <div className="starmind-canvas">
        <Canvas camera={{ position: [0, 0, 4.9], fov: 40 }} dpr={[1, 1.5]} aria-hidden="true">
          <color attach="background" args={['#060b13']} />
          <Scene controller={controller} reducedMotion={reducedMotion} onFrame={onFrame} wantStarmind={wantStarmind} />
          <OrbitControls enableZoom={false} enablePan={false} rotateSpeed={0.5} />
        </Canvas>
      </div>
      <div className="starmind-panel" role="group" aria-label="Starmind deployment timeline">
        <p className="starmind-stage">
          <span className="starmind-year">{STAGES[stage].label === 'Today' ? 'Today' : STAGES[stage].label}</span>
          <span className="starmind-caption">{STAGES[stage].caption}</span>
        </p>
        <dl className="starmind-readout">
          <div>
            <dt>
              <i style={{ background: COLORS.debris }} />
              Tracked today
            </dt>
            <dd>{numberFormat.format(trackedCount)}</dd>
          </div>
          <div>
            <dt>
              <i style={{ background: COLORS.starmind }} />
              Starmind
            </dt>
            <dd>
              <span ref={countRef}>0</span>
            </dd>
          </div>
          <div className="starmind-total">
            <dt>Total</dt>
            <dd>
              <span ref={totalRef}>{numberFormat.format(trackedCount)}</span>
            </dd>
          </div>
        </dl>
        <div className="starmind-buttons">
          <button type="button" className="starmind-play" onClick={togglePlay} aria-pressed={playing}>
            {playing ? 'Pause' : 'Play'}
          </button>
          {STAGES.map((s, index) => (
            <button key={s.key} type="button" onClick={() => choose(index)} aria-pressed={!playing && stage === index}>
              {s.label}
            </button>
          ))}
        </div>
        <ul className="starmind-legend">
          <li>
            <i style={{ background: COLORS.active }} />
            Working satellites
          </li>
          <li>
            <i style={{ background: COLORS.inactive }} />
            Inactive satellites
          </li>
          <li>
            <i style={{ background: COLORS.rocket }} />
            Rocket bodies
          </li>
          <li>
            <i style={{ background: COLORS.debris }} />
            Debris
          </li>
          <li>
            <i style={{ background: COLORS.starmind }} />
            Starmind
          </li>
        </ul>
      </div>
    </div>
  );
}
