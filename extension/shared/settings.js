// 扩展设置：默认值 + chrome.storage.local 读写（页面/SW 均可 import；Node 单测只使用纯常量）。

export const DEFAULT_SETTINGS = {
  // —— 存储 ——
  folderTemplate: '{date}_{handle}_{id}',
  mdNameTemplate: '{date}_{handle}_{id}',
  attachDirName: '附件',
  attachNameTemplate: '{seq}_{key}.{ext}',
  skipExisting: true,

  // —— 内容 ——
  saveImages: true,
  saveVideos: true,
  maxVideoHeight: 1080, // 0 = 不限制；仅影响 mp4 variant 选择
  saveQuotes: true,
  saveQuoteMedia: true,
  linkStyle: 'markdown', // 'markdown' | 'obsidian'
  includeFrontmatter: true,
  includeStats: true,
  maxTitleLength: 100,

  // —— 下载 ——
  downloadConcurrency: 2,
  downloadRetries: 1,
  maxVideoBytes: 0, // 0 = 不限制

  // —— 飞书多维表格（M3 使用） ——
  feishuEnabled: false,
  feishuAppId: '',
  feishuAppSecret: '',
  feishuAppToken: '',
  feishuTableId: '',
  feishuRetries: 3,
  feishuDateMode: 'text', // 'text' = ISO 文本；'timestamp' = 毫秒时间戳（多维表格日期列用）
  feishuApiBase: 'https://open.feishu.cn', // 仅测试/代理场景才需要修改
  feishuFieldMap: {
    title: '标题',
    author: '作者',
    handle: '账号',
    url: '链接',
    publishedAt: '发布时间',
    savedAt: '保存时间',
    likes: '点赞',
    retweets: '转发',
    replies: '回复',
    bookmarks: '收藏',
    views: '浏览',
    type: '类型',
    tweetId: '推文ID',
    localPath: '本地路径',
  },

  // —— 界面 ——
  theme: 'system',
};

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function mergeSettings(base, patch) {
  const out = { ...base };
  if (!isPlainObject(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (isPlainObject(v) && isPlainObject(base[k])) out[k] = { ...base[k], ...v };
    else if (v !== undefined) out[k] = v;
  }
  return out;
}

export async function getSettings() {
  if (typeof chrome === 'undefined' || !chrome.storage) return { ...DEFAULT_SETTINGS };
  const { settings } = await chrome.storage.local.get('settings');
  return mergeSettings(DEFAULT_SETTINGS, settings || {});
}

export async function updateSettings(patch) {
  const current = await getSettings();
  const next = mergeSettings(current, patch);
  await chrome.storage.local.set({ settings: next });
  return next;
}

export async function resetSettings() {
  await chrome.storage.local.remove('settings');
  return { ...DEFAULT_SETTINGS };
}
