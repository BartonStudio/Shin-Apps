// ---------------------------------------------------------------------------
// CS2 探员角色：动画解码 + 骨架构建 + 姿态合成（步态/蹲伏/死亡）
// 移植自 web/src/deobfuscated/10-character-model.deobf.js（csdemo.tv 逆向）
// 坐标约定：模型单位为米（pelvis≈1.09），场景单位为英寸（Source 单位）。
//           骨骼矩阵直接写模型单位，根节点负责 scale(INCHES) 对齐场景。
// ---------------------------------------------------------------------------

export const ANIM_MAGIC = `CS2A`;
export const ANIM_VERSION = 1;
export const INCHES = 1 / 0.0254;         // 米 → 英寸（模型 → 场景）
export const DEG2RAD = Math.PI / 180;
export const DIRS_8 = [`n`, `ne`, `e`, `se`, `s`, `sw`, `w`, `nw`];
export const BLEND_EPS = 0.001;

// ---------------------------------------------------------------------------
// 动画解码（CS2A 格式：JSON 元数据 + glTF 压缩缓冲）
// ---------------------------------------------------------------------------
export function decodeAnimations(buffer, gltfDecoder) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);
  if (bytes.length < 12 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== ANIM_MAGIC) {
    throw Error(`not a CS2 character animation file`);
  }
  const version = view.getUint32(4, true);
  if (version !== ANIM_VERSION) throw Error(`unsupported character animation version ${version}`);
  const jsonLen = view.getUint32(8, true);
  const meta = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + jsonLen)));
  const dataStart = 12 + jsonLen;

  const decodeBuffer = (desc, stride, filter = `ATTRIBUTES`) => {
    const out = new Uint8Array(desc.count * stride);
    if (desc.count > 0) {
      const offset = dataStart + desc.byteOffset;
      gltfDecoder.decodeGltfBuffer(out, desc.count, stride, bytes.subarray(offset, offset + desc.byteLength), `ATTRIBUTES`, filter);
    }
    return out.buffer;
  };

  const frames = new Uint32Array(decodeBuffer(meta.frames, 4));
  const rotations = new Int16Array(decodeBuffer(meta.rotations, 8, `QUATERNION`));
  const rotFloat = new Float32Array(rotations.length);
  for (let i = 0; i < rotations.length; i += 4) {
    const x = rotations[i], y = rotations[i + 1], z = rotations[i + 2], w = rotations[i + 3];
    const inv = 1 / (Math.hypot(x, y, z, w) || 1);
    rotFloat[i] = x * inv; rotFloat[i + 1] = y * inv; rotFloat[i + 2] = z * inv; rotFloat[i + 3] = w * inv;
  }
  const transFloat = new Float32Array(decodeBuffer(meta.translations, 12, `EXPONENTIAL`));

  const boneCount = meta.bones.length;
  const clips = new Map();
  for (const clipMeta of meta.clips) {
    const clip = {
      name: clipMeta.name, kind: clipMeta.kind, fps: clipMeta.fps, duration: clipMeta.duration,
      speed: clipMeta.speed ?? 0, direction: clipMeta.direction ?? 0,
      rotations: Array(boneCount).fill(null),
      translations: Array(boneCount).fill(null),
    };
    const tracks = clipMeta.tracks;
    for (let i = 0; i + 4 < tracks.length; i += 5) {
      const bone = tracks[i], type = tracks[i + 1], count = tracks[i + 2], frameOffset = tracks[i + 3], valueOffset = tracks[i + 4];
      if (bone >= boneCount) continue;
      const stride = type === 0 ? 4 : 3;
      const values = type === 0 ? rotFloat : transFloat;
      const track = { frames: frames.subarray(frameOffset, frameOffset + count), values: values.subarray(valueOffset * stride, (valueOffset + count) * stride) };
      (type === 0 ? clip.rotations : clip.translations)[bone] = track;
    }
    clips.set(clip.name, clip);
  }
  return { bones: meta.bones, clips };
}

// ---------------------------------------------------------------------------
// 姿态（Pose）
// ---------------------------------------------------------------------------
export function makePose(boneCount) {
  const pose = { q: new Float32Array(boneCount * 4), t: new Float32Array(boneCount * 3) };
  for (let i = 0; i < boneCount; i++) pose.q[i * 4 + 3] = 1;
  return pose;
}
export function copyPose(src, dst) { dst.q.set(src.q); dst.t.set(src.t); }

// ---------------------------------------------------------------------------
// 骨架 rig 构建
// ---------------------------------------------------------------------------
export function buildRig(names, boneInfoOf) {
  const count = names.length;
  const indexOf = new Map(names.map((n, i) => [n, i]));
  const rest = makePose(count);
  const parent = new Int16Array(count).fill(-1);
  const present = new Uint8Array(count);
  const finger = new Uint8Array(count);
  const upper = new Uint8Array(count);

  for (let i = 0; i < count; i++) {
    finger[i] = +!!names[i].startsWith(`finger_`);
    const info = boneInfoOf(names[i]);
    if (info) {
      present[i] = 1;
      parent[i] = info.parent === null ? -1 : (indexOf.get(info.parent) ?? -1);
      for (let k = 0; k < 4; k++) rest.q[i * 4 + k] = info.quaternion[k];
      for (let k = 0; k < 3; k++) rest.t[i * 3 + k] = info.position[k];
    }
  }

  const requireBone = (name) => {
    const idx = indexOf.get(name);
    if (idx === undefined || !present[idx]) throw Error(`character rig has no ${name}`);
    return idx;
  };
  const pelvis = requireBone(`pelvis`);
  const wpnPivot = requireBone(`wpnPivot`);
  const spine0 = requireBone(`spine_0`);
  for (let i = 0; i < count; i++) {
    for (let b = i; b >= 0; b = parent[b]) {
      if (b === spine0 || b === wpnPivot) { upper[i] = 1; break; }
    }
  }
  return {
    count, names, rest, parent, present, finger, upper,
    pelvis, wpnPivot,
    spine: [requireBone(`spine_1`), requireBone(`spine_2`), requireBone(`spine_3`)],
  };
}

// ---------------------------------------------------------------------------
// 动画采样
// ---------------------------------------------------------------------------
function upperBoundFrames(frames, t) {
  let lo = 0, hi = frames.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    frames[mid] <= t ? (lo = mid) : (hi = mid - 1);
  }
  return lo;
}

function sampleTrack(track, stride, n, out, offset) {
  const { frames, values } = track;
  const last = frames.length - 1;
  if (last === 0 || n <= frames[0]) { for (let i = 0; i < stride; i++) out[offset + i] = values[i]; return; }
  if (n >= frames[last]) { for (let i = 0; i < stride; i++) out[offset + i] = values[last * stride + i]; return; }
  const lo = upperBoundFrames(frames, n);
  const frac = (n - frames[lo]) / (frames[lo + 1] - frames[lo]);
  const a = lo * stride, b = a + stride;
  if (stride === 3) {
    for (let i = 0; i < 3; i++) out[offset + i] = values[a + i] + (values[b + i] - values[a + i]) * frac;
    return;
  }
  const sign = values[a] * values[b] + values[a + 1] * values[b + 1] + values[a + 2] * values[b + 2] + values[a + 3] * values[b + 3] < 0 ? -frac : frac;
  let lenSq = 0;
  for (let i = 0; i < 4; i++) { const v = values[a + i] * (1 - frac) + values[b + i] * sign; out[offset + i] = v; lenSq += v * v; }
  const inv = 1 / Math.sqrt(lenSq || 1);
  for (let i = 0; i < 4; i++) out[offset + i] *= inv;
}

function clipFrame(clip, time) { return Math.min(Math.max(time, 0), clip.duration) * clip.fps; }

function sampleClip(rig, clip, n, out) {
  const frame = clipFrame(clip, n);
  const isUpper = clip.kind === `upper`;
  const { rest } = rig;
  for (let bone = 0; bone < rig.count; bone++) {
    if (isUpper && !rig.upper[bone]) continue;
    const rot = clip.rotations[bone];
    if (rot) sampleTrack(rot, 4, frame, out.q, bone * 4);
    else if (!rig.finger[bone]) for (let k = 0; k < 4; k++) out.q[bone * 4 + k] = rest.q[bone * 4 + k];
    const trans = clip.translations[bone];
    if (trans) sampleTrack(trans, 3, frame, out.t, bone * 3);
    else if (!rig.finger[bone]) for (let k = 0; k < 3; k++) out.t[bone * 3 + k] = rest.t[bone * 3 + k];
  }
}

// ---------------------------------------------------------------------------
// 姿态混合（步态合成用）
// ---------------------------------------------------------------------------
function accumulatePose(out, src, n, rest) {
  for (let i = 0; i < out.q.length; i += 4) {
    const sign = src.q[i] * rest.q[i] + src.q[i + 1] * rest.q[i + 1] + src.q[i + 2] * rest.q[i + 2] + src.q[i + 3] * rest.q[i + 3] < 0 ? -n : n;
    for (let k = 0; k < 4; k++) out.q[i + k] += src.q[i + k] * sign;
  }
  for (let i = 0; i < out.t.length; i++) out.t[i] += src.t[i] * n;
}

function normalizePose(pose, scale) {
  for (let i = 0; i < pose.q.length; i += 4) {
    const inv = 1 / (Math.hypot(pose.q[i], pose.q[i + 1], pose.q[i + 2], pose.q[i + 3]) || 1);
    for (let k = 0; k < 4; k++) pose.q[i + k] *= inv;
  }
  const invScale = 1 / (scale || 1);
  for (let i = 0; i < pose.t.length; i++) pose.t[i] *= invScale;
}

// ---------------------------------------------------------------------------
// 武器分类
// ---------------------------------------------------------------------------
const PISTOLS = new Set([`glock`, `usp_silencer`, `hkp2000`, `p250`, `fiveseven`, `tec9`, `cz75a`, `deagle`, `elite`, `revolver`, `taser`]);
const GRENADES = new Set([`hegrenade`, `flashbang`, `smokegrenade`, `molotov`, `incgrenade`, `decoy`]);

export function weaponKind(weapon, hasWeapon) {
  return hasWeapon ? `knife` : weapon ? (weapon === `c4` ? `c4` : GRENADES.has(weapon) ? `grenade` : `gun`) : `none`;
}
export function weaponClass(weapon, kind) {
  return kind === `gun` ? (PISTOLS.has(weapon) ? `pistol` : `rifle`) : `knife`;
}

// ---------------------------------------------------------------------------
// 玩家状态 + 步幅
// ---------------------------------------------------------------------------
export function makePlayerState() {
  return {
    time: 0, weapon: ``, kind: `none`, speed: 0, moveAngle: 0, phase: 0, duck: 0, air: 0, airAge: 0,
    pitch: 0, equipAge: Infinity, fireAge: Infinity, reloadAge: Infinity, reloading: false,
    pinPulled: false, pinAge: Infinity, plantAge: Infinity, defuseAge: Infinity, death: ``, deathAge: 0,
  };
}

export function strideFor(cycle, speed, duck) {
  const runBlend = clamp01((speed - cycle.walkSpeed) / Math.max(1, cycle.runSpeed - cycle.walkSpeed));
  const walkStride = cycle.walkStride + (cycle.runStride - cycle.walkStride) * runBlend;
  return walkStride + (cycle.crouchStride - walkStride) * clamp01(duck);
}

// ---------------------------------------------------------------------------
// 角度 / 权重工具
// ---------------------------------------------------------------------------
export function wrapAngle(a) { const TAU = Math.PI * 2; return a - TAU * Math.floor((a + Math.PI) / TAU); }
export function clamp01(x) { return x <= 0 ? 0 : x >= 1 ? 1 : x; }
function weightInOut(age, duration, fadeIn, fadeOut) {
  const wIn = fadeIn > 0 ? clamp01(age / fadeIn) : 1;
  const wOut = fadeOut > 0 && duration < Infinity ? clamp01((duration - age) / fadeOut) : 1;
  return Math.min(wIn, wOut);
}

function pickDirection(clips, moveAngle) {
  const angle = wrapAngle(moveAngle);
  const n = clips.length;
  for (let i = 0; i < n; i++) {
    const a = clips[i].direction;
    const b = i + 1 < n ? clips[i + 1].direction : clips[0].direction + Math.PI * 2;
    let o = angle;
    if (i + 1 >= n && o < a) o += Math.PI * 2;
    if (o >= a && o < b) return [clips[i], clips[(i + 1) % n], (o - a) / (b - a)];
  }
  const a = clips[n - 1].direction - Math.PI * 2, b = clips[0].direction;
  return [clips[n - 1], clips[0], clamp01((angle - a) / (b - a))];
}

// ---------------------------------------------------------------------------
// 姿态合成器
// ---------------------------------------------------------------------------
export class CharacterAnimator {
  constructor(anims, rig) {
    if (anims.bones.length !== rig.count) throw Error(`character rig does not match the animation bones`);
    this.anims = anims;
    this.rig = rig;
    this.sets = { rifle: this.classSet(`rifle`), pistol: this.classSet(`pistol`), knife: this.classSet(`knife`) };
    const rifle = this.sets.rifle;
    this.gait = {
      walkSpeed: rifle.walk.speed, runSpeed: rifle.run.speed, crouchSpeed: rifle.crouch.speed,
      walkStride: rifle.walk.stride, runStride: rifle.run.stride, crouchStride: rifle.crouch.stride,
    };
    this.deaths = [...anims.clips.values()].filter((c) => c.name.startsWith(`death_`));
    this.stand = makePose(rig.count);
    this.crouch = makePose(rig.count);
    this.scratch = makePose(rig.count);
    this.acc = makePose(rig.count);
  }

  get deathClips() { return this.deaths.map((c) => c.name); }

  clip(name) { return this.anims.clips.get(name) ?? null; }

  /** 主入口：合成姿态到 out。死亡 > 步态（后续可扩展武器/瞄准）。 */
  pose(state, out) {
    const rig = this.rig;
    if (state.death) {
      copyPose(rig.rest, out);
      const death = this.anims.clips.get(state.death);
      if (death) sampleClip(rig, death, state.deathAge, out);
      return;
    }
    const cls = weaponClass(state.weapon, state.kind);
    const set = this.sets[cls];
    const duck = clamp01(state.duck);
    this.locomotion(set, state, duck, out);
  }

  classSet(cls) {
    const require = (name) => { const c = this.clip(name); if (!c) throw Error(`character animations lack ${name}`); return c; };
    const directions = (kind) => {
      const clips = DIRS_8.map((d) => require(`${cls}_${kind}_${d}`)).sort((a, b) => a.direction - b.direction);
      return {
        clips,
        speed: clips.reduce((sum, c) => sum + c.speed, 0) / clips.length,
        stride: clips.reduce((sum, c) => sum + c.speed * c.duration, 0) / clips.length,
      };
    };
    return {
      idle: require(`${cls}_idle`),
      idleCrouch: require(`${cls}_idle_crouch`),
      inAir: this.clip(`${cls}_inair`),
      inAirCrouch: this.clip(`${cls}_inair_crouch`),
      defuse: this.clip(`defuse_${cls}`),
      defuseCrouch: this.clip(`defuse_crouch_${cls}`),
      walk: directions(`walk`), run: directions(`run`), crouch: directions(`crouch`),
    };
  }

  /** 步态合成：idle / walk / run / crouch 的 8 方向按速度与相位混合。 */
  locomotion(set, state, duck, out) {
    const { rig, stand, crouch, acc, scratch } = this;
    copyPose(rig.rest, stand);
    sampleClip(rig, set.idle, 0, stand);
    copyPose(stand, crouch);
    sampleClip(rig, set.idleCrouch, 0, crouch);

    const speed = Math.max(0, state.speed);
    const standBlend = 1 - duck;
    const walkBlend = clamp01(speed / set.walk.speed);
    const runBlend = clamp01((speed - set.walk.speed) / Math.max(1, set.run.speed - set.walk.speed));
    const crouchBlend = clamp01(speed / set.crouch.speed);
    const phase = state.phase - Math.floor(state.phase);

    acc.q.fill(0); acc.t.fill(0);
    let total = 0;
    const accumulate = (pose, weight) => { if (weight <= BLEND_EPS) return; accumulatePose(acc, pose, weight, stand); total += weight; };
    const move = (set, restPose, weight) => {
      if (weight <= BLEND_EPS) return;
      const [a, b, frac] = pickDirection(set.clips, state.moveAngle);
      for (const [clip, w] of [[a, 1 - frac], [b, frac]]) {
        if (weight * w <= BLEND_EPS) continue;
        copyPose(restPose, scratch);
        sampleClip(rig, clip, phase * clip.duration, scratch);
        accumulate(scratch, weight * w);
      }
    };

    accumulate(stand, standBlend * (1 - walkBlend));
    move(set.walk, stand, standBlend * walkBlend * (1 - runBlend));
    move(set.run, stand, standBlend * walkBlend * runBlend);
    accumulate(crouch, duck * (1 - crouchBlend));
    move(set.crouch, crouch, duck * crouchBlend);

    copyPose(acc, out);
    normalizePose(out, total);
  }
}
