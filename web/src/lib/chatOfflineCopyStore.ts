// 对话离线副本的 IndexedDB 存储和登录清理。auth.tsx 在应用启动时就订阅登录事件、调这里清库，
// 不等对话页加载过；副本的格式、剥离和读写在 chatOfflineCopy.ts，不带进首屏代码。
const DB_NAME = 'herdrx-chat-copy'
const STORE = 'copies'

/**
 * 副本格式版本，同时是库版本：升级时整个 store 删掉重建。版本 1 原样存了工具输入和输出，
 * 不能留到读到那个 pane 时才删；以后格式再变，旧副本也随升级一起清空。
 */
export const CHAT_COPY_SCHEMA = 2

export function chatCopyKey(login: string, hostID: string, sessionID: string) {
  return `${encodeURIComponent(login)}/${encodeURIComponent(hostID)}/${encodeURIComponent(sessionID)}`
}

/** 不属于这个登录会话的键；login 为空时是全部。 */
export function chatCopyKeysOutside<T>(keys: readonly T[], login: string): T[] {
  const prefix = `${encodeURIComponent(login)}/`
  return login ? keys.filter((key) => !String(key).startsWith(prefix)) : keys.slice()
}

let opening: Promise<IDBDatabase | undefined> | undefined
let warned = false

function warnOnce() {
  if (warned) return
  warned = true
  console.warn('无法读写对话的离线副本；重新打开页面时要等会话记录读回来才能看到对话。')
}

export function chatCopyDatabase() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(undefined)
  if (opening) return opening
  let settled = false
  const pending = new Promise<IDBDatabase | undefined>((resolve) => {
    const fail = (retry: boolean) => {
      if (settled) return
      settled = true
      if (retry && opening === pending) opening = undefined
      warnOnce()
      resolve(undefined)
    }
    try {
      const request = indexedDB.open(DB_NAME, CHAT_COPY_SCHEMA)
      request.onupgradeneeded = () => {
        const db = request.result
        if (db.objectStoreNames.contains(STORE)) db.deleteObjectStore(STORE)
        const store = db.createObjectStore(STORE)
        store.createIndex('pane', ['login', 'host', 'paneID'])
        store.createIndex('savedAt', 'savedAt')
      }
      request.onsuccess = () => {
        const db = request.result
        // 先被别的标签页挡住、已经按失败处理过：升级这时已经做完，这个连接不再用。
        if (settled) { db.close(); return }
        settled = true
        // 别的标签页要升级或删库时让出连接，下次用到时重新打开。
        db.onversionchange = () => { db.close(); if (opening === pending) opening = undefined }
        resolve(db)
      }
      request.onerror = () => fail(false)
      // 旧版本页面还开着库、挡住了升级：这次先不用副本，下次再试。
      request.onblocked = () => fail(true)
    } catch {
      fail(false)
    }
  })
  opening = pending
  return pending
}

export function runChatCopies(db: IDBDatabase, work: (store: IDBObjectStore) => void) {
  return new Promise<boolean>((resolve) => {
    try {
      const transaction = db.transaction(STORE, 'readwrite')
      transaction.oncomplete = () => resolve(true)
      transaction.onabort = () => { warnOnce(); resolve(false) }
      work(transaction.objectStore(STORE))
    } catch {
      warnOnce()
      resolve(false)
    }
  })
}

/** 换了登录会话：只留这个登录会话的副本。 */
export async function retainChatCopies(login: string) {
  if (!login) return clearChatCopies()
  const db = await chatCopyDatabase()
  if (!db) return
  await runChatCopies(db, (store) => {
    const keys = store.getAllKeys()
    keys.onsuccess = () => { for (const key of chatCopyKeysOutside(keys.result, login)) store.delete(key) }
  })
}

/**
 * 登出、登录失效或被撤销：整库删掉。库不存在时不会先建一个空库；本页开着的连接
 * 收到 versionchange 后让出，写到一半的事务先做完再删。
 */
export function clearChatCopies() {
  if (typeof indexedDB === 'undefined') return Promise.resolve()
  return new Promise<void>((resolve) => {
    try {
      const request = indexedDB.deleteDatabase(DB_NAME)
      request.onsuccess = () => resolve()
      request.onerror = () => { warnOnce(); resolve() }
      // 被旧版本页面挡住时请求不作废，那边关掉后照样删；这里不必等。
      request.onblocked = () => resolve()
    } catch {
      warnOnce()
      resolve()
    }
  })
}
