// ---------------------------------------------------------------------------
// CS2 探员角色渲染：加载 ct/t 模型 + 动画，克隆骨架，每拍合成姿态写入骨骼。
// 移植自 web/src/deobfuscated/11-character-renderer.deobf.js（csdemo.tv 逆向）
// 坐标约定：模型单位=米（bone 平移），场景单位=英寸（Source），root scale(INCHES)。
// ---------------------------------------------------------------------------
import { Object3D, Bone, SkinnedMesh, Skeleton } from './vendor/three-bundle.js';
import { GLTFLoader } from './vendor/GLTFLoader.js';
import { MeshoptDecoder } from './vendor/meshopt-decoder.js';
import {
  decodeAnimations, buildRig, CharacterAnimator, makePlayerState, makePose,
  INCHES, DEG2RAD, strideFor,
} from './character-model.js';

const loader = new GLTFLoader();
const TICKRATE = 64;

let characters = null;   // { rig, animator, ct, t }

// ---------------------------------------------------------------------------
// 加载（一次）
// ---------------------------------------------------------------------------
export async function loadCharacters() {
  if (characters) return characters;
  await MeshoptDecoder.ready;
  loader.setMeshoptDecoder(MeshoptDecoder);
  const [ctGltf, tGltf, animsBuf] = await Promise.all([
    loader.loadAsync('/characters/ct.glb'),
    loader.loadAsync('/characters/t.glb'),
    fetch('/characters/anims.bin').then((r) => r.arrayBuffer()),
  ]);
  const anims = decodeAnimations(animsBuf, MeshoptDecoder);
  const rig = buildRig(anims.bones, boneInfoOf(ctGltf.scene));
  const animator = new CharacterAnimator(anims, rig);
  characters = { rig, animator, ct: ctGltf, t: tGltf };
  return characters;
}

export function isCharactersLoaded() { return !!characters; }

function boneInfoOf(scene) {
  const bonesByName = new Map();
  scene.traverse((o) => { if (o.isBone) bonesByName.set(o.name, o); });
  return (name) => {
    const bone = bonesByName.get(name);
    if (!bone) return null;
    return {
      parent: bone.parent?.isBone && bonesByName.has(bone.parent.name) ? bone.parent.name : null,
      quaternion: bone.quaternion.toArray(),
      position: bone.position.toArray(),
    };
  };
}

// ---------------------------------------------------------------------------
// 深拷贝场景并重绑骨架（SkinnedMesh 的 skeleton 需指向克隆后的骨骼）
// ---------------------------------------------------------------------------
function cloneWithSkeleton(scene) {
  const clone = scene.clone(true);
  const originals = [], clones = [];
  scene.traverse((o) => originals.push(o));
  clone.traverse((o) => clones.push(o));
  const map = new Map();
  for (let i = 0; i < originals.length; i++) map.set(originals[i], clones[i]);
  for (let i = 0; i < originals.length; i++) {
    const orig = originals[i], cl = clones[i];
    if (!(orig instanceof SkinnedMesh) || !(cl instanceof SkinnedMesh)) continue;
    const skeleton = orig.skeleton;
    const clonedBones = skeleton.bones.map((b) => map.get(b));
    cl.bind(new Skeleton(clonedBones, skeleton.boneInverses), orig.bindMatrix);
  }
  return clone;
}

// ---------------------------------------------------------------------------
// 姿态 → 骨骼矩阵
// ---------------------------------------------------------------------------
function applyPoseToBones(body) {
  const { q, t } = body.pose;
  const bones = body.bones;
  for (let i = 0; i < bones.length; i++) {
    const bone = bones[i];
    if (!bone) continue;
    const m = bone.matrix.elements;
    const x = q[i * 4], y = q[i * 4 + 1], z = q[i * 4 + 2], w = q[i * 4 + 3];
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    m[0] = 1 - (yy + zz); m[1] = xy + wz; m[2] = xz - wy; m[3] = 0;
    m[4] = xy - wz; m[5] = 1 - (xx + zz); m[6] = yz + wx; m[7] = 0;
    m[8] = xz + wy; m[9] = yz - wx; m[10] = 1 - (xx + yy); m[11] = 0;
    m[12] = t[i * 3]; m[13] = t[i * 3 + 1]; m[14] = t[i * 3 + 2]; m[15] = 1;
  }
}

// ---------------------------------------------------------------------------
// 创建单个角色（team: 2=T, 1=CT）
// ---------------------------------------------------------------------------
export function createCharacterBody(team) {
  if (!characters) throw Error(`characters not loaded`);
  const template = team === 2 ? characters.t : characters.ct;
  const rig = characters.rig;
  const scene = cloneWithSkeleton(template.scene);

  // 骨骼按 rig 顺序排列
  const bones = new Array(rig.count).fill(null);
  scene.traverse((o) => {
    if (o.isBone) {
      const idx = rig.names.indexOf(o.name);
      if (idx >= 0) bones[idx] = o;
    }
  });

  // 手动写骨骼矩阵，禁用自动更新（否则 updateMatrix 会用 position/quaternion 覆盖）
  const skinnedMeshes = [];
  scene.traverse((o) => {
    if (o.isBone) o.matrixAutoUpdate = false;
    if (o.isSkinnedMesh) { skinnedMeshes.push(o); o.frustumCulled = false; }
  });

  const root = new Object3D();
  root.matrixAutoUpdate = false;
  root.add(scene);

  return {
    root, scene, bones, skinnedMeshes,
    pose: makePose(rig.count),
    state: makePlayerState(),
    prevPos: null,
    phase: 0,
    deathAge: 0,
  };
}

// ---------------------------------------------------------------------------
// 每拍更新：从快照构建输入 → 合成姿态 → 写骨骼 → 根矩阵
// ---------------------------------------------------------------------------
export function updateCharacterBody(body, player, dt = 1 / TICKRATE) {
  const { rig, animator } = characters;
  const state = body.state;
  const pos = player.pos;

  // 速度 / 移动方向 / 步态相位（英寸单位）
  if (body.prevPos) {
    const dx = pos[0] - body.prevPos[0];
    const dy = pos[1] - body.prevPos[1];
    const dist = Math.hypot(dx, dy);
    state.speed = dist / Math.max(dt, 1 / TICKRATE);
    if (dist > 0.5) {
      const moveYaw = Math.atan2(dy, dx);
      const viewYaw = (player.view?.[1] ?? 0) * DEG2RAD;
      state.moveAngle = moveYaw - viewYaw;
      const stride = strideFor(animator.gait, state.speed, state.duck);
      if (stride > 0) body.phase += dist / stride;
    }
  }
  body.prevPos = [pos[0], pos[1], pos[2]];

  state.phase = body.phase;
  state.duck = player.duck ?? 0;
  state.kind = 'gun';
  state.weapon = '';

  // 死亡 / 复活状态机
  if (!player.alive) {
    if (!state.death) {
      const deaths = animator.deathClips;
      state.death = deaths.length ? deaths[(Math.random() * deaths.length) | 0] : '';
      body.deathAge = 0;
    }
    body.deathAge += dt;
    state.deathAge = body.deathAge;
  } else {
    state.death = '';
    state.deathAge = 0;
    body.deathAge = 0;
  }

  animator.pose(state, body.pose);
  applyPoseToBones(body);

  // 根矩阵（原版 Kw）：scale(INCHES 米→英寸) + Y-up→Z-up + 绕 Z 朝向(yaw) + 平移。
  // 模型 glTF 是 Y-up（pelvis.y≈1.09），场景是 Z-up，此矩阵一次性完成三件事。
  const m = body.root.matrix;
  const a = INCHES;
  const yaw = (player.view?.[1] ?? 0) * DEG2RAD;
  const c = Math.cos(yaw) * a;
  const s = Math.sin(yaw) * a;
  m.set(-s, 0, c, pos[0], c, 0, s, pos[1], 0, a, 0, pos[2], 0, 0, 0, 1);

  // 从 root 起更新世界矩阵（root.matrixAutoUpdate=false，须手动）：
  // root → scene → bones 的 matrixWorld 全链路刷新，供 SkinnedMesh 骨骼渲染
  body.root.updateMatrixWorld(true);
}

export function disposeCharacters() {
  characters = null;
}
