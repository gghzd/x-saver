// 用 IndexedDB 持久化 FileSystemDirectoryHandle（结构化克隆支持句柄）。
// 扩展页面（options）写入，offscreen 文档读取，两者同源 chrome-extension://<id>。
const DB_NAME = 'xs-handles';
const STORE = 'handles';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) {
        req.result.createObjectStore(STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withStore(mode, fn) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      const out = fn(store);
      tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

export async function putHandle(key, handle) {
  await withStore('readwrite', (store) => {
    store.put(handle, key);
  });
}

export async function getHandle(key) {
  return withStore('readonly', (store) => {
    const req = store.get(key);
    const box = {};
    req.onsuccess = () => {
      box.result = req.result;
    };
    return box;
  });
}

export async function deleteHandle(key) {
  await withStore('readwrite', (store) => {
    store.delete(key);
  });
}
