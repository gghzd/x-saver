// 模板渲染与文件名清洗（纯函数，可在 Node 单测/Service Worker/页面中复用）。

export function pad2(n) {
  return String(n).padStart(2, '0');
}

// 本地时区的 YYYY-MM-DD（用于 {date} 占位符，和用户看到的日期一致）
export function formatDateLocal(date) {
  const d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

// 占位符：{date} {handle} {id} {title} {slug} {author}；附件额外有 {seq} {n} {key} {ext}
export function renderTemplate(template, vars) {
  return String(template ?? '').replace(/\{(\w+)\}/g, (_, key) => {
    if (vars && vars[key] !== undefined && vars[key] !== null) return String(vars[key]);
    return '';
  });
}

// 清洗单段文件名/目录名：去掉路径分隔符、控制字符、Windows 非法字符与保留名，压缩空白为下划线。
export function sanitizeName(input, fallback = 'untitled', maxLen = 80) {
  let s = String(input ?? '').normalize('NFC');
  s = s.replace(/[\u0000-\u001f\u007f]/g, '');
  s = s.replace(/[\/\\:*?"<>|()\[\]#%]/g, '_');
  s = s.replace(/\s+/g, '_');
  s = s.replace(/_+/g, '_');
  s = s.replace(/^[._]+|[._]+$/g, '');
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  if (s.length > maxLen) s = s.slice(0, maxLen);
  s = s.replace(/[._]+$/g, '');
  return s || fallback;
}

// 仅保留 ASCII 的短 slug，用于 {slug}
export function slugify(input, maxLen = 40) {
  return String(input ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/g, '');
}

export function cleanHandle(handle) {
  return String(handle ?? '').trim().replace(/^@+/, '');
}
