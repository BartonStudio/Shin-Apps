// =============================================================================
// watch-minimap.js —— 小地图弹窗（验证玩家世界坐标 → 地图位置用）
//
// ESC 菜单「MAP」打开：播放视图中间弹出小窗，铺当前地图的 overview 雷达图，
// 每拍把 snapshot.players 的位置画成带 ID 的点（T 橙 / CT 蓝 / 死亡灰）。
//
// 坐标映射（HLTV overview 约定，与原版 28-radar.js 同源）：
//   normX = (x - posX) / (imgW * scale)
//   normY = (posY - y) / (imgH * scale)
// posX/posY = overview 左上角世界坐标；scale = 每图片像素对应的世界单位数。
// 雷达图资源：webapp/public/radar/<地图名>.png（镜像自 csdemo.tv v1 radars）。
// =============================================================================

// overview 参数（镜像源 csdemo.tv v1 <map>/overview txt；rotate/zoom/inset 原版雷达同样未参与映射）
const MAP_META = {
  de_dust2:  { posX: -2476, posY: 3239, scale: 4.4 },
  de_mirage: { posX: -3230, posY: 1713, scale: 5.0 },
};

const TEAM_FILL = { 1: '#6db3f2', 2: '#e0a526' }; // 前端 Team 编码：1=CT 2=T
const DEAD_FILL = '#8a8f96';
const DOT_R = 8;      // 点半径（px）
const CANVAS = 500;   // 弹窗内画布边长（px）

let root = null;      // 弹窗容器
let canvas = null;
let ctx = null;
let titleEl = null;
let img = null;       // 当前地图的雷达图（Image）
let meta = null;      // 当前映射参数

function ensureDom() {
  if (root) return;
  root = document.createElement('div');
  root.className = 'minimap-window';
  root.hidden = true;
  root.innerHTML =
    '<div class="minimap-title">MINIMAP</div>' +
    '<button class="minimap-close" type="button" aria-label="close">&#10005;</button>' +
    `<canvas class="minimap-canvas" width="${CANVAS}" height="${CANVAS}"></canvas>`;
  document.body.appendChild(root);
  canvas = root.querySelector('canvas');
  ctx = canvas.getContext('2d');
  titleEl = root.querySelector('.minimap-title');
  root.querySelector('.minimap-close').addEventListener('click', closeMinimap);
}

async function loadImage(mapName) {
  const url = `/radar/${mapName}.png`;
  if (img && img.dataset.map === url) return img;
  const image = new Image();
  image.dataset.map = url;
  image.src = url;
  await new Promise((resolve, reject) => {
    image.onload = resolve;
    image.onerror = () => reject(new Error(`雷达图加载失败: ${url}`));
  });
  img = image;
  return image;
}

/** 打开小地图弹窗。mapName 缺失 / 无该图参数或雷达图时抛错（由调用方提示）。 */
export async function openMinimap(mapName) {
  ensureDom();
  if (!mapName) throw Error('缺少地图名（demo 未装载）');
  const m = MAP_META[mapName];
  if (!m) throw Error(`暂无该地图的雷达参数: ${mapName}`);
  meta = m;
  titleEl.textContent = `MINIMAP · ${mapName.replace(/^de_/i, '').toUpperCase()}`;
  await loadImage(mapName);
  root.hidden = false;
  redraw();
}

export function closeMinimap() {
  if (root) root.hidden = true;
}

export function isMinimapOpen() {
  return !!root && !root.hidden;
}

/** 播放节拍驱动：重画玩家位置点 + ID。弹窗关闭 / 图未就绪时静默跳过。 */
export function updateMinimap(snap) {
  if (!root || root.hidden || !img || !meta || !ctx) return;
  redraw(snap);
}

function redraw(snap) {
  const w = canvas.width;
  const h = canvas.height;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(img, 0, 0, w, h);

  for (const p of snap?.players ?? []) {
    if (!Array.isArray(p.pos) || p.pos.length < 2) continue;
    // HLTV overview 映射：世界坐标 → 图片归一化坐标（Y 轴翻转：世界 Y 向上 / 图片 Y 向下）
    const nx = (p.pos[0] - meta.posX) / (img.naturalWidth * meta.scale);
    const ny = (meta.posY - p.pos[1]) / (img.naturalHeight * meta.scale);
    if (!(nx >= -0.03 && nx <= 1.03 && ny >= -0.03 && ny <= 1.03)) continue;
    const x = nx * w;
    const y = ny * h;

    ctx.beginPath();
    ctx.arc(x, y, DOT_R, 0, Math.PI * 2);
    ctx.fillStyle = p.alive ? (TEAM_FILL[p.team] ?? DEAD_FILL) : DEAD_FILL;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(14, 14, 14, 0.85)';
    ctx.stroke();

    // 玩家 ID 标在点中央（深色描边 + 白字，深浅底图上都可读）
    ctx.font = 'bold 10px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(14, 14, 14, 0.9)';
    ctx.strokeText(String(p.id), x, y);
    ctx.fillStyle = '#ffffff';
    ctx.fillText(String(p.id), x, y);
  }
}
