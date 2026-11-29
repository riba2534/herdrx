// 测试用的内存 IndexedDB，只实现离线副本用到的部分：open 与升级、deleteDatabase、versionchange 与
// blocked、readwrite 事务里的 put / delete / clear / getAll / getAllKeys，以及索引的 getAllKeys 与
// openCursor(IDBKeyRange.only)。回调在宏任务里异步触发；同一事务的请求按发出顺序执行，
// 事务之间按创建顺序执行。只给 vitest 用，不进应用代码。

type Key = string | number | Key[]
type Entry = { key: Key; value: unknown }
type StoreData = { entries: Map<string, Entry>; indexes: Map<string, string | string[]> }
type DatabaseData = { version: number; stores: Map<string, StoreData> }
type Handler = ((event: unknown) => void) | null

const later = (work: () => void) => { setTimeout(work, 0) }
const id = (key: Key) => JSON.stringify(key)

function rank(key: Key) {
  return typeof key === 'number' ? 0 : typeof key === 'string' ? 1 : 2
}

function compare(a: Key, b: Key): number {
  if (Array.isArray(a) && Array.isArray(b)) {
    for (let index = 0; index < Math.min(a.length, b.length); index++) {
      const order = compare(a[index], b[index])
      if (order) return order
    }
    return a.length - b.length
  }
  if (rank(a) !== rank(b)) return rank(a) - rank(b)
  return a < b ? -1 : a > b ? 1 : 0
}

function indexKey(value: unknown, path: string | string[]): Key | undefined {
  const record = value as Record<string, unknown>
  const read = (field: string) => (typeof record?.[field] === 'string' || typeof record?.[field] === 'number' ? record[field] as Key : undefined)
  if (typeof path === 'string') return read(path)
  const parts = path.map(read)
  return parts.every((part) => part !== undefined) ? parts as Key[] : undefined
}

class FakeRequest {
  result: unknown = undefined
  error: unknown = null
  onsuccess: Handler = null
  onerror: Handler = null
  onblocked: Handler = null
  onupgradeneeded: Handler = null
  succeed(result: unknown) { this.result = result; this.onsuccess?.({ target: this }) }
}

class FakeTransaction {
  oncomplete: Handler = null
  onabort: Handler = null
  private readonly queue: Array<() => void> = []
  constructor(readonly data: StoreData) { later(() => this.run()) }
  objectStore() { return new FakeStore(this) }
  enqueue(work: (request: FakeRequest) => void) {
    const request = new FakeRequest()
    this.queue.push(() => work(request))
    return request
  }
  private run() {
    while (this.queue.length) this.queue.shift()!()
    this.oncomplete?.({ target: this })
  }
}

class FakeStore {
  constructor(private readonly transaction: FakeTransaction) {}
  private get entries() { return this.transaction.data.entries }
  private sorted() { return [...this.entries.values()].sort((a, b) => compare(a.key, b.key)) }
  put(value: unknown, key: Key) {
    return this.transaction.enqueue((request) => { this.entries.set(id(key), { key, value: structuredClone(value) }); request.succeed(key) })
  }
  delete(key: Key) {
    return this.transaction.enqueue((request) => { this.entries.delete(id(key)); request.succeed(undefined) })
  }
  clear() {
    return this.transaction.enqueue((request) => { this.entries.clear(); request.succeed(undefined) })
  }
  getAllKeys() {
    return this.transaction.enqueue((request) => request.succeed(this.sorted().map((entry) => entry.key)))
  }
  getAll() {
    return this.transaction.enqueue((request) => request.succeed(this.sorted().map((entry) => structuredClone(entry.value))))
  }
  index(name: string) {
    const path = this.transaction.data.indexes.get(name)
    if (!path) throw new DOMException(`没有索引 ${name}`, 'NotFoundError')
    const indexed = (only?: Key) => [...this.entries.values()]
      .map((entry) => ({ entry, key: indexKey(entry.value, path) }))
      .filter((item): item is { entry: Entry; key: Key } => item.key !== undefined && (only === undefined || compare(item.key, only) === 0))
      .sort((a, b) => compare(a.key, b.key) || compare(a.entry.key, b.entry.key))
      .map((item) => item.entry)
    return {
      getAllKeys: () => this.transaction.enqueue((request) => request.succeed(indexed().map((entry) => entry.key))),
      openCursor: (range: { only: Key }) => {
        let list: Entry[] | undefined
        let position = 0
        const step = (request: FakeRequest) => {
          list ??= indexed(range.only)
          const entry = list[position++]
          if (!entry) { request.succeed(null); return }
          request.succeed({
            primaryKey: entry.key,
            value: structuredClone(entry.value),
            delete: () => this.delete(entry.key),
            continue: () => { this.transaction.enqueue(() => step(request)) },
          })
        }
        return this.transaction.enqueue(step)
      },
    }
  }
}

class FakeConnection {
  closed = false
  onversionchange: Handler = null
  constructor(private readonly factory: FakeIndexedDB, readonly name: string) {}
  private get data() { return this.factory.databases.get(this.name)! }
  get objectStoreNames() { return { contains: (store: string) => this.data.stores.has(store) } }
  createObjectStore(store: string) {
    const data: StoreData = { entries: new Map(), indexes: new Map() }
    this.data.stores.set(store, data)
    return { createIndex: (index: string, path: string | string[]) => { data.indexes.set(index, path) } }
  }
  deleteObjectStore(store: string) { this.data.stores.delete(store) }
  transaction(store: string) {
    if (this.closed) throw new DOMException('连接已关闭', 'InvalidStateError')
    const data = this.data.stores.get(store)
    if (!data) throw new DOMException(`没有 ${store}`, 'NotFoundError')
    return new FakeTransaction(data)
  }
  close() {
    if (this.closed) return
    this.closed = true
    this.factory.closed()
  }
}

export class FakeIndexedDB {
  readonly databases = new Map<string, DatabaseData>()
  private readonly connections = new Set<FakeConnection>()
  private waiting: Array<{ name: string; proceed: () => void }> = []

  /** 交给 `vi.stubGlobal('IDBKeyRange', …)`。 */
  readonly keyRange = { only: (value: Key) => ({ only: value }) }

  open(name: string, version?: number) {
    const request = new FakeRequest()
    later(() => {
      const existing = this.databases.get(name)
      const current = existing?.version ?? 0
      const target = version ?? Math.max(current, 1)
      if (target < current) {
        request.error = new DOMException('库版本比请求的高', 'VersionError')
        request.onerror?.({ target: request })
        return
      }
      const connect = () => {
        const connection = new FakeConnection(this, name)
        this.connections.add(connection)
        request.result = connection
        return connection
      }
      if (target === current) { connect(); request.onsuccess?.({ target: request }); return }
      this.whenClosed(name, request, () => {
        const data = this.databases.get(name) ?? { version: 0, stores: new Map() }
        this.databases.set(name, data)
        const oldVersion = data.version
        data.version = target
        connect()
        request.onupgradeneeded?.({ target: request, oldVersion, newVersion: target })
        request.onsuccess?.({ target: request })
      })
    })
    return request
  }

  deleteDatabase(name: string) {
    const request = new FakeRequest()
    later(() => this.whenClosed(name, request, () => { this.databases.delete(name); request.succeed(undefined) }))
    return request
  }

  /** 像别的标签页删库那样，给所有开着的连接发 versionchange；不肯关的连接会留着。 */
  shutdown() {
    for (const connection of this.connections) connection.onversionchange?.({ target: connection })
    this.databases.clear()
  }

  /** 直接建一个库，模拟之前版本的页面留下的数据。 */
  seed(name: string, version: number, store: string, indexes: Record<string, string | string[]>, entries: Entry[]) {
    const data: StoreData = { entries: new Map(entries.map((entry) => [id(entry.key), { key: entry.key, value: structuredClone(entry.value) }])), indexes: new Map(Object.entries(indexes)) }
    this.databases.set(name, { version, stores: new Map([[store, data]]) })
  }

  /** 库不存在时是 undefined，store 不存在时是空数组。 */
  dump(name: string, store: string): Entry[] | undefined {
    const data = this.databases.get(name)
    if (!data) return undefined
    return [...(data.stores.get(store)?.entries.values() ?? [])].sort((a, b) => compare(a.key, b.key)).map((entry) => ({ key: entry.key, value: structuredClone(entry.value) }))
  }

  version(name: string) { return this.databases.get(name)?.version }

  closed() {
    for (const connection of this.connections) if (connection.closed) this.connections.delete(connection)
    const ready = this.waiting.filter((item) => !this.isOpen(item.name))
    this.waiting = this.waiting.filter((item) => this.isOpen(item.name))
    for (const item of ready) later(item.proceed)
  }

  private isOpen(name: string) {
    return [...this.connections].some((connection) => connection.name === name && !connection.closed)
  }

  private whenClosed(name: string, request: FakeRequest, proceed: () => void) {
    for (const connection of this.connections) {
      if (connection.name === name && !connection.closed) connection.onversionchange?.({ target: connection })
    }
    if (!this.isOpen(name)) { proceed(); return }
    request.onblocked?.({ target: request })
    this.waiting.push({ name, proceed })
  }
}
