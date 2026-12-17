// 图标 / 纹章加载与缓存。所有资源位于 public/art/，相对路径以支持 GitHub Pages 子路径。
// 若某个文件缺失，轮盘绘制与 DOM 都应有优雅回退，不阻塞游戏。

const BASE = import.meta.env?.BASE_URL ?? './';

/** 轮盘与 UI 使用的图标名 → public/art/icon-<name>.svg */
export const ICON_NAMES = [
  'coin',
  'cat',
  'lantern',
  'fox',
  'rabbit',
  'eye',
  'skull',
  'void',
  'vip',
  'gild',
  'charm',
  'incense',
];

const ART_NAMES = [...ICON_NAMES.map((n) => `icon-${n}`), 'crest', 'ornament-corner', 'favicon'];

const cache = new Map();
let loadPromise = null;

/** 相对资源 URL（兼容 Vite base './' 与 Pages 子目录） */
export function artUrl(file) {
  return `${BASE}art/${file}`;
}

export function iconUrl(name) {
  return artUrl(`icon-${name}.svg`);
}

export function crestUrl() {
  return artUrl('crest.svg');
}

export function ornamentUrl() {
  return artUrl('ornament-corner.svg');
}

export function faviconUrl() {
  return artUrl('favicon.svg');
}

function loadImage(url) {
  return new Promise((resolve) => {
    if (typeof Image === 'undefined') return resolve(null);
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

/** 预加载所有图标与纹章；失败不报错，缓存 null。 */
export function preloadArt() {
  if (loadPromise) return loadPromise;
  const tasks = ART_NAMES.map(async (name) => {
    const img = await loadImage(artUrl(`${name}.svg`));
    cache.set(name, img);
    return img;
  });
  loadPromise = Promise.all(tasks).then(() => cache);
  return loadPromise;
}

/** 获取已加载的 Image（未加载/缺失返回 null） */
export function getArt(name) {
  return cache.get(name) || null;
}

export function getIcon(name) {
  return cache.get(`icon-${name}`) || null;
}

export function getCrest() {
  return cache.get('crest') || null;
}

/** 供 DOM 使用的 img 标签；onerror 自动隐藏图片并给容器加回退样式 */
export function iconImg(name, alt = '', className = 'art-img') {
  return `<img class="${className}" src="${iconUrl(name)}" alt="${alt}" draggable="false" onerror="this.classList.add('is-missing');this.closest('[data-icon]')?.classList.add('icon-fallback');">`;
}

export function artImg(file, alt = '', className = 'art-img') {
  return `<img class="${className}" src="${artUrl(file)}" alt="${alt}" draggable="false" onerror="this.classList.add('is-missing');">`;
}

export { BASE as ART_BASE };
