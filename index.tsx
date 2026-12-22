import {
  Button, GeometryReader, HStack, Image, LazyVGrid, LazyVStack, Navigation,
  NavigationStack, ProgressView, Rectangle, Script, ScrollView,
  AVPlayerView, Label, Spacer, TabView, Text, TextField, VStack, WebView, ZStack,
  useEffect, useMemo, useObservable, useRef, useState,
} from "scripting"

// 文档示例里 Animation / Transition / withAnimation / AVPlayer 都是运行时全局，
// 不从 scripting 导入（导入得到 undefined，渲染时调用就会白屏）。
type Anim = unknown
type ThumbImage = {
  width: number; height: number
  preparingThumbnail?(size: { width: number; height: number }): ThumbImage | null
}
const runtime = globalThis as {
  Animation?: { easeOut(duration?: number): Anim }
  Transition?: { opacity(): unknown; move(edge: string): { combined(other: unknown): unknown } }
  withAnimation?: (animation: Anim, body: () => void) => Promise<void>
  AVPlayer?: new () => {
    setSource(url: string): boolean
    play(): void
    pause(): void
    stop(): void
    dispose(): void
    rate: number
    onReadyToPlay?: () => void
    onError?: (message: string) => void
  }
  UIImage?: { fromData(data: unknown): { width: number; height: number } | null; fromFile?(path: string): ThumbImage | null }
  Data?: { fromUint8Array(bytes: Uint8Array): { toBase64String(): string }; fromBase64String?(b64: string): { toUint8Array(): Uint8Array | null } | null; fromJPEG?(image: ThumbImage, quality?: number): { toUint8Array(): Uint8Array | null } | null }
  Device?: { screen: { width: number } }
  Thread?: { runInBackground<T>(execute: () => T | Promise<T>): Promise<T> }
  FileManager?: {
    documentsDirectory: string
    exists(path: string): Promise<boolean>
    existsSync?(path: string): boolean
    createDirectory(path: string, intermediate?: boolean): Promise<void>
    readAsData(path: string): Promise<unknown>
    writeAsBytes(path: string, bytes: Uint8Array): Promise<void>
    remove(path: string): Promise<void>
  }
}
const easeOut = (duration: number): Anim | undefined => {
  try { return runtime.Animation?.easeOut(duration) } catch { return undefined }
}
function animate(body: () => void) {
  try {
    const anim = easeOut(0.25)
    if (runtime.withAnimation && anim) { void runtime.withAnimation(anim, body); return }
  } catch { /* fall through to plain update */ }
  body()
}
const fadeTransition = () => {
  try { return runtime.Transition?.opacity() } catch { return undefined }
}
import {
  Chapter, Detail, Item, Kind, KIND_LABEL,
  parseCards, parseComicImages, parseFilters, parseTagGroups, parseDetail, parseHome, parseNovelText,
  parsePlayUrl, parseTotalPages,
} from "./core"
import { decodeSiteImageAsync } from "./aes"
import { decryptorHtml, readerHtml } from "./reader"

const ACCENT = "#e93d82"
const BASE_KEY = "18mh.base.v1"
const HISTORY_KEY = "18mh.searchHistory.v1"

let BASE = (() => {
  try {
    const saved = Storage.get<string>(BASE_KEY)
    if (saved && /^https?:\/\//.test(saved)) return saved.replace(/\/$/, "")
  } catch { /* use default */ }
  return "https://18mh.net"
})()

function hideKeyboard() {
  try {
    const keyboard = (globalThis as { Keyboard?: { hide(): void } }).Keyboard
    keyboard?.hide()
  } catch { /* never let keyboard handling break an action */ }
}

const REQUEST_HEADERS = {
  "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  "Accept-Language": "zh-CN,zh;q=0.9",
}

async function fetchHtml(path: string): Promise<string> {
  const url = path.startsWith("http") ? path : `${BASE}${path}`
  const response = await fetch(url, {
    headers: { ...REQUEST_HEADERS, "Referer": `${BASE}/` },
  })
  if (!response.ok) throw new Error(`站点返回 ${response.status}，稍后再试`)
  const data = await (response as {
    data(): Promise<{ toRawString(enc?: string): string | null; toDecodedString(enc?: string): string }>
  }).data().catch(() => null)
  const text = data?.toRawString("utf-8") ?? data?.toDecodedString("utf8") ?? ""
  return text || await response.text()
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "加载失败，检查网络后重试"

type TabKey = "home" | Kind
const TABS: { key: TabKey; title: string; icon: string; path: string; cols: number }[] = [
  { key: "home", title: "首页", icon: "house.fill", path: "/", cols: 3 },
  { key: "comic", title: "漫画", icon: "book.fill", path: "/comic/all", cols: 3 },
  { key: "cartoon", title: "动漫", icon: "play.tv.fill", path: "/cartoon/all", cols: 2 },
  { key: "drama", title: "短剧", icon: "film.fill", path: "/drama/all", cols: 3 },
  { key: "novel", title: "小说", icon: "text.book.closed.fill", path: "/novel/all", cols: 3 },
  { key: "mv", title: "视频", icon: "play.rectangle.fill", path: "/mv/all", cols: 2 },
]

const pageCache = new Map<string, { items: Item[]; page: number; total: number; filters?: ReturnType<typeof parseFilters>; selected?: Record<string, string>; basePath?: string; query?: Record<string, string>; rowSel?: Record<string, { label: string; href?: string; key?: string; value?: string }> }>()
const homeCache: { sections: { kind: Kind; items: Item[] }[] } = { sections: [] }

// 参考 Pix-Scripting 的做法：解密后落盘，显示走 Image filePath 让系统原生解码，
// 不在 JS 侧 UIImage.fromData 逐张解码；占位用纯色骨架块，不用一堆转圈。
type LoadedImage = { path: string; width: number; height: number; image?: ThumbImage }
const imageCache = new Map<string, LoadedImage>()
const imageInflight = new Map<string, Promise<LoadedImage | null>>()
let imageActive = 0
const imageWaiters: { url: string; resolve: () => void }[] = []
function boostImage(url: string) {
  const index = imageWaiters.findIndex(waiter => waiter.url === url)
  if (index > 0) imageWaiters.unshift(imageWaiters.splice(index, 1)[0])
}

function cacheDir(): string | null {
  const docs = runtime.FileManager?.documentsDirectory
  return docs ? `${docs}/18mh-image-cache` : null
}
function cacheBase(url: string): string | null {
  const dir = cacheDir()
  if (!dir) return null
  let hash = 5381
  for (let i = 0; i < url.length; i++) hash = ((hash << 5) + hash + url.charCodeAt(i)) >>> 0
  return `${dir}/${hash.toString(16)}-${url.length}`
}
const IMAGE_EXTS = ["png", "jpg", "webp", "gif"]
const diskMiss = new Set<string>()
function sniffExt(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png"
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg"
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "gif"
  return "webp"
}
/** 同步查本地缓存，命中首帧直接显示（Image 需要正确扩展名识别类型）。 */
function cachedFilePath(url: string): string | null {
  if (diskMiss.has(url)) return null
  const base = cacheBase(url)
  if (!base || !runtime.FileManager?.existsSync) return null
  for (const ext of IMAGE_EXTS) {
    const path = `${base}.${ext}`
    try { if (runtime.FileManager.existsSync(path)) return path } catch { /* ignore */ }
  }
  diskMiss.add(url)
  return null
}
function loadedFromPath(path: string, needSize = false): LoadedImage {
  let width = 0, height = 0
  if (needSize) {
    try {
      const image = runtime.UIImage?.fromFile?.(path)
      if (image) { width = image.width; height = image.height }
    } catch { /* size only needed for reader aspect ratio */ }
  }
  return { path, width, height }
}
let cacheDirReady: Promise<void> | null = null
function ensureCacheDir(): Promise<void> {
  if (!cacheDirReady) {
    cacheDirReady = (async () => {
      const dir = cacheDir()
      if (dir && runtime.FileManager && !(await runtime.FileManager.exists(dir))) {
        await runtime.FileManager.createDirectory(dir, true)
      }
    })().catch(() => {})
  }
  return cacheDirReady
}
async function clearImageCache(): Promise<void> {
  imageCache.clear()
  diskMiss.clear()
  thumbQueued.clear()
  const dir = cacheDir()
  if (dir && runtime.FileManager) {
    try { await runtime.FileManager.remove(dir) } catch { /* already gone */ }
  }
  cacheDirReady = null
}

// 隐藏网页解密器：封面解密交给网页 JS（有 JIT），不占原生主线程。
type WebController = {
  addScriptMessageHandler(name: string, handler: (params: unknown) => unknown): Promise<void>
  loadHTML(html: string, baseURL?: string): Promise<boolean>
  evaluateJavaScript(js: string): Promise<unknown>
  dispose(): void
}
const decryptors = new Set<WebController>()
const decryptorReadySet = new Set<WebController>()
let decryptorRound = 0
let decryptSeq = 0
const decryptPending = new Map<string, (plain: Uint8Array | null) => void>()
function decryptViaWeb(url: string, bytes: Uint8Array): Promise<Uint8Array | null> {
  const pool = [...decryptorReadySet]
  if (!pool.length || !runtime.Data) return Promise.resolve(null)
  const decryptor = pool[decryptorRound++ % pool.length]
  const id = `d${++decryptSeq}`
  return new Promise(resolve => {
    const timer = setTimeout(() => { decryptPending.delete(id); resolve(null) }, 8000)
    decryptPending.set(id, plain => { clearTimeout(timer); resolve(plain) })
    try {
      const b64 = runtime.Data!.fromUint8Array(bytes).toBase64String()
      void decryptor.evaluateJavaScript(
        `window.__decrypt(${JSON.stringify(id)}, ${JSON.stringify(url)}, ${JSON.stringify(b64)}); return true`)
        .catch(() => { decryptPending.delete(id); clearTimeout(timer); resolve(null) })
    } catch {
      decryptPending.delete(id); clearTimeout(timer); resolve(null)
    }
  })
}
function DecryptorHost() {
  const controller = useMemo(() => {
    try {
      return new (globalThis as { WebViewController: new () => WebController }).WebViewController()
    } catch { return null }
  }, [])
  useEffect(() => {
    if (!controller) return
    decryptors.add(controller)
    void (async () => {
      await controller.addScriptMessageHandler("decryptor", (raw: unknown) => {
        const msg = raw as { id?: string; data?: string; error?: string; ready?: boolean }
        if (msg.ready) { decryptorReadySet.add(controller); return true }
        if (msg.id) {
          const resolve = decryptPending.get(msg.id)
          decryptPending.delete(msg.id)
          if (resolve) {
            let plain: Uint8Array | null = null
            if (msg.data && runtime.Data?.fromBase64String) {
              try { plain = runtime.Data.fromBase64String(msg.data)?.toUint8Array() ?? null }
              catch { plain = null }
            }
            resolve(plain)
          }
        }
        return true
      })
      await controller.loadHTML(decryptorHtml())
    })()
    return () => {
      decryptorReadySet.delete(controller)
      decryptors.delete(controller)
      try { controller.dispose() } catch { /* ignore */ }
    }
  }, [])
  if (!controller) return null
  return <WebView controller={controller} opacity={0}
    frame={{ width: 1, height: 1 }} />
}

let decryptActive = 0
const decryptWaiters: (() => void)[] = []
async function decryptImage(url: string, bytes: Uint8Array): Promise<Uint8Array> {
  const viaWeb = await decryptViaWeb(url, bytes)
  if (viaWeb) return viaWeb
  if (decryptActive >= 1) await new Promise<void>(resolve => decryptWaiters.push(resolve))
  decryptActive++
  try {
    return decodeSiteImageAsync(url, bytes)
  } finally {
    decryptActive--
    decryptWaiters.shift()?.()
  }
}

function thumbPath(url: string): string | null {
  const base = cacheBase(url)
  return base ? `${base}.thumb.jpg` : null
}
function existingThumb(url: string): string | null {
  const thumb = thumbPath(url)
  if (!thumb) return null
  try { return runtime.FileManager?.existsSync?.(thumb) ? thumb : null } catch { return null }
}
// 缩略图生成（fromFile 解码 + preparingThumbnail + JPEG 编码）是主线程同步工作，
// 不能挡在图片显示前面：原图先显示，缩略图排低优先级串行队列慢慢生成，
// 每张之间让出 150ms，下次打开直接用小图。
let thumbChain: Promise<void> = Promise.resolve()
const thumbQueued = new Set<string>()
function scheduleThumb(url: string, plainPath: string): void {
  if (thumbQueued.has(url) || existingThumb(url)) return
  thumbQueued.add(url)
  thumbChain = thumbChain
    .then(() => new Promise<void>(resolve => setTimeout(resolve, 150)))
    .then(() => ensureThumb(url, plainPath))
    .then(() => { thumbQueued.delete(url) }, () => { thumbQueued.delete(url) })
}
async function ensureThumb(url: string, plainPath: string): Promise<string> {
  const thumb = thumbPath(url)
  if (!thumb || !runtime.FileManager) return plainPath
  try {
    if (runtime.FileManager.existsSync?.(thumb)) return thumb
    const image = runtime.UIImage?.fromFile?.(plainPath)
    if (!image?.preparingThumbnail) return plainPath
    const longest = Math.max(image.width, image.height)
    if (longest <= 360) return plainPath
    const k = 360 / longest
    const small = image.preparingThumbnail({
      width: Math.round(image.width * k), height: Math.round(image.height * k),
    })
    const data = small ? runtime.Data?.fromJPEG?.(small, 0.8) : null
    const bytes = data?.toUint8Array()
    if (!bytes) return plainPath
    await runtime.FileManager.writeAsBytes(thumb, bytes)
    return thumb
  } catch { return plainPath }
}

function memoryThumb(image: ThumbImage | null | undefined): ThumbImage | null {
  return image ?? null
}

async function loadImage(url: string, needSize = false): Promise<LoadedImage | null> {
  const cached = imageCache.get(url)
  if (cached && (!needSize || cached.width > 0)) return cached
  if (cached && needSize) {
    const sized = loadedFromPath(cached.path, true)
    imageCache.set(url, sized)
    return sized
  }
  const onDisk = cachedFilePath(url)
  if (onDisk) {
    const loaded = loadedFromPath(onDisk, needSize)
    if (!needSize) {
      loaded.image = memoryThumb(runtime.UIImage?.fromFile?.(onDisk)) ?? undefined
    }
    imageCache.set(url, loaded)
    return loaded
  }
  const inflight = imageInflight.get(url)
  if (inflight) return inflight
  const task = (async () => {
    if (imageActive >= 6) await new Promise<void>(resolve => imageWaiters.push({ url, resolve }))
    imageActive++
    try {
      const response = await fetch(url, {
        headers: { ...REQUEST_HEADERS, "Referer": `${BASE}/` },
      })
      if (!response.ok) return null
      const data = await (response as {
        data(): Promise<{ toUint8Array(): Uint8Array | null }>
      }).data()
      const bytes = data.toUint8Array()
      if (!bytes) return null
      // 解密是纯计算，放后台线程，不占主线程；并发封顶 3，避免抢满 CPU。
      const plain = await decryptImage(url, bytes)
      const base = cacheBase(url)
      if (!base || !runtime.FileManager) return null
      const path = `${base}.${sniffExt(plain)}`
      void ensureCacheDir()
        .then(() => runtime.FileManager!.writeAsBytes(path, plain))
        .catch(() => {})
      diskMiss.delete(url)
      const loaded = loadedFromPath(path, false)
      const plainData = runtime.Data?.fromUint8Array(plain)
      const image = plainData ? runtime.UIImage?.fromData(plainData) as ThumbImage | null : null
      loaded.image = image ?? undefined
      if (image) { loaded.width = image.width; loaded.height = image.height }
      imageCache.set(url, loaded)
      return loaded
    } catch {
      return null
    } finally {
      imageActive--
      imageWaiters.shift()?.resolve()
      imageInflight.delete(url)
    }
  })()
  imageInflight.set(url, task)
  return task
}

function ImagePlaceholder({ height, failed }: { height: number; failed?: boolean }) {
  return <ZStack frame={{ maxWidth: "infinity", height, alignment: "center" }}
    clipShape={{ type: "rect", cornerRadius: 8 }}>
    <Rectangle fill="secondarySystemBackground"
      frame={{ maxWidth: "infinity", height, alignment: "center" }} />
    <VStack spacing={4}>
      {failed
        ? <Image systemName="photo" foregroundStyle="secondaryLabel" font="title3" />
        : <ProgressView />}
      <Text font={10} foregroundStyle="secondaryLabel">
        {failed ? "加载失败，点按重试" : "加载中"}
      </Text>
    </VStack>
  </ZStack>
}

/** 懒加载图片：滑到眼前才下，本地有缓存首帧直接显示，显示走 filePath。 */
function RemoteImage({ url, height, enabled = true }: { url: string; height?: number; enabled?: boolean }) {
  const initial = useMemo(() => imageCache.get(url)
    ?? (() => {
      const path = (height ? existingThumb(url) : null) ?? cachedFilePath(url)
      if (!path) return null
      const loaded = loadedFromPath(path, !height)
      imageCache.set(url, loaded)
      return loaded
    })(), [url])
  const image = useObservable<LoadedImage | null>(initial)
  const failed = useObservable(false)
  const started = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 真懒加载：停留在眼前 250ms 才开始下，快速滑过去的不加载。
  function startLoad() {
    if (!enabled || started.current || image.value || timer.current) return
    timer.current = setTimeout(() => {
      timer.current = null
      if (started.current) return
      started.current = true
      void loadImage(url, !height).then(loaded => {
        if (loaded) image.setValue(loaded)
        else failed.setValue(true)
      })
    }, 250)
  }
  function cancelLoad() {
    if (timer.current) {
      clearTimeout(timer.current)
      timer.current = null
    }
  }

  useEffect(() => {
    const fallback = setTimeout(() => startLoad(), 900)
    return () => clearTimeout(fallback)
  }, [])
  if (!image.value && failed.value) {
    return <Button buttonStyle="plain" action={() => {
      failed.setValue(false)
      void loadImage(url, !height).then(loaded => {
        if (loaded) image.setValue(loaded)
        else failed.setValue(true)
      })
    }}>
      <ImagePlaceholder height={height ?? 240} failed />
    </Button>
  }
  if (!image.value) return <ZStack onScrollVisibilityChange={{
      threshold: 0.1,
      onChanged: (visible: boolean) => { if (visible) { boostImage(url); startLoad() } else cancelLoad() },
    }}>
    <ImagePlaceholder height={height ?? 240} />
  </ZStack>
  if (height) {
    return image.value.image
      ? <Image image={image.value.image} resizable scaleToFit
          frame={{ maxWidth: "infinity", height, alignment: "center" }}
          clipShape={{ type: "rect", cornerRadius: 8 }} />
      : <Image key={image.value.path} filePath={image.value.path} resizable scaleToFit
          frame={{ maxWidth: "infinity", height, alignment: "center" }}
          clipShape={{ type: "rect", cornerRadius: 8 }} />
  }
  const ratio = image.value.height > 0 ? image.value.width / image.value.height : 0.75
  return <Image key={image.value.path} filePath={image.value.path} resizable
    aspectRatio={{ value: ratio, contentMode: "fit" }}
    frame={{ maxWidth: "infinity" }} />
}

function coverHeight(kind: Kind): number {
  return kind === "mv" || kind === "cartoon" ? 96 : 148
}

function Cover({ item, height, enabled }: { item: Item; height: number; enabled?: boolean }) {
  if (!item.cover) return <ImagePlaceholder height={height} failed />
  return <RemoteImage url={item.cover} height={height} enabled={enabled} />
}

/** 内容卡片：按下整块变暗 + 轻微缩小，松手打开详情。 */
function Card({ item, showKind, width, enabled, onOpen }: {
  item: Item; showKind?: boolean; width?: number; enabled?: boolean; onOpen: (item: Item) => void
}) {
  const pressed = useObservable(false)
  const meta = [showKind ? KIND_LABEL[item.kind] : "", item.badge, item.meta]
    .filter(Boolean).join(" · ")
  return <Button buttonStyle="plain" action={() => {
    pressed.setValue(true)
    setTimeout(() => {
      pressed.setValue(false)
      onOpen(item)
    }, 140)
  }}>
    <VStack alignment="center" spacing={5} padding={6}
      frame={{ width, maxWidth: width ? undefined : "infinity", alignment: "center" }}
      background={pressed.value ? "rgba(120,120,128,0.25)" : "systemBackground"}
      clipShape={{ type: "rect", cornerRadius: 10 }}
      scaleEffect={pressed.value ? 0.96 : 1}
      opacity={pressed.value ? 0.75 : 1}
      animation={{ animation: easeOut(0.15), value: pressed.value }}>
      <Cover item={item} height={coverHeight(item.kind)} enabled={enabled} />
      <Text font="footnote" lineLimit={1} foregroundStyle="primary"
        frame={{ maxWidth: "infinity", alignment: "center" }}>{item.title}</Text>
      {meta ? <Text font="caption" lineLimit={1} foregroundStyle="secondaryLabel"
        frame={{ maxWidth: "infinity", alignment: "center" }}>{meta}</Text> : null}
    </VStack>
  </Button>
}

function Grid({ items, cols, showKind, settledY = 0, topOffset = 0, onOpen }: {
  items: Item[]; cols: number; showKind?: boolean; settledY?: number; topOffset?: number; onOpen: (item: Item) => void
}) {
  // 手工分行，行是 LazyVStack 直接子级，滑到才创建（官方文档结构）。
  const screenW = runtime.Device?.screen?.width ?? 390
  const cardW = Math.floor((screenW - 24 - (cols - 1) * 10) / cols)
  const rows: Item[][] = []
  for (let i = 0; i < items.length; i += cols) rows.push(items.slice(i, i + cols))
  return <>
    {rows.map((row, index) =>
      <HStack key={`row-${index}-${row[0].kind}/${row[0].id}`} spacing={10} alignment="top">
        {row.map(item =>
          <Card key={`${item.kind}/${item.id}`} item={item} showKind={showKind}
            width={cardW}
            enabled={topOffset + index * 210 < settledY + 1000 && topOffset + index * 210 > settledY - 500}
            onOpen={onOpen} />)}
      </HStack>)}
  </>
}

function StateView({ loading, error, empty, onRetry }: {
  loading: boolean; error: string; empty: boolean; onRetry: () => void
}) {
  if (loading && empty) {
    return <VStack spacing={12} padding={32} frame={{ maxWidth: "infinity" }}>
      <ProgressView />
      <Text foregroundStyle="secondaryLabel">正在加载…</Text>
    </VStack>
  }
  if (error && empty) {
    return <VStack spacing={12} padding={32} frame={{ maxWidth: "infinity" }}>
      <Image systemName="wifi.exclamationmark" font="largeTitle" foregroundStyle="secondaryLabel" />
      <Text foregroundStyle="secondaryLabel">{error}</Text>
      <Button title="重试" buttonStyle="bordered" action={onRetry} />
    </VStack>
  }
  if (empty) {
    return <VStack spacing={12} padding={32} frame={{ maxWidth: "infinity" }}>
      <Image systemName="tray" font="largeTitle" foregroundStyle="secondaryLabel" />
      <Text foregroundStyle="secondaryLabel">这里暂时没有内容</Text>
    </VStack>
  }
  return null
}

function LoadMore({ loading, hasMore, onLoad }: {
  loading: boolean; hasMore: boolean; onLoad: () => void
}) {
  if (!hasMore) return <Text font="footnote" foregroundStyle="secondaryLabel"
    padding={{ vertical: 12 }}>已经到底了</Text>
  return <HStack spacing={8} padding={{ vertical: 12 }}
    onAppear={() => { if (!loading) onLoad() }}>
    <ProgressView />
    <Text font="footnote" foregroundStyle="secondaryLabel">正在加载下一页…</Text>
  </HStack>
}

let tagJumpHandler: ((kind: string, label: string) => void) | null = null
let pendingTag: { kind: string; label: string } | null = null

let openDetailHandler: ((item: Item) => void) | null = null
let closeDetailHandler: (() => void) | null = null
function openDetail(item: Item) {
  openDetailHandler?.(item)
}

const tagCache = new Map<string, ReturnType<typeof parseTagGroups>>()

function TagPickerView({ kind, title, onPick }: {
  kind: string; title: string; onPick: (label: string, href: string) => void
}) {
  const dismiss = Navigation.useDismiss()
  const groups = useObservable<ReturnType<typeof parseTagGroups>>(tagCache.get(kind) ?? [])
  const loading = useObservable(false)
  useEffect(() => {
    if (groups.value.length) return
    loading.setValue(true)
    void fetchHtml(`/${kind}/tags`).then(html => {
      const parsed = parseTagGroups(html, kind)
      tagCache.set(kind, parsed)
      groups.setValue(parsed)
    }).catch(() => {}).finally(() => loading.setValue(false))
  }, [])
  return <NavigationStack>
    <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationTitle={`${title}标签`}
      navigationBarTitleDisplayMode="inline"
      toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} /> }}>
      <LazyVStack alignment="leading" spacing={14}
        padding={{ top: 12, leading: 12, trailing: 12, bottom: 40 }}>
        {loading.value && !groups.value.length
          ? <HStack spacing={8}><ProgressView /><Text font="footnote">正在加载标签…</Text></HStack>
          : null}
        {groups.value.map(group => <>
          <Text key={`g-${group.title}`} font="headline">{group.title}</Text>
          {Array.from({ length: Math.ceil(group.tags.length / 4) }, (_, r) =>
            <HStack key={`${group.title}-${r}`} spacing={8} alignment="top">
              {group.tags.slice(r * 4, r * 4 + 4).map(tag =>
                <Button key={tag.href} buttonStyle="plain" action={() => {
                  onPick(tag.label, tag.href)
                  dismiss()
                }}>
                  <VStack spacing={2} padding={{ horizontal: 8, vertical: 8 }}
                    frame={{ width: Math.floor((screenWidth() - 24 - 24) / 4) }}
                    background="secondarySystemBackground"
                    clipShape={{ type: "rect", cornerRadius: 10 }}>
                    <Text font="footnote" lineLimit={1}>{tag.label}</Text>
                    {tag.count ? <Text font="caption" foregroundStyle="secondaryLabel">{tag.count}</Text> : null}
                  </VStack>
                </Button>)}
            </HStack>)}
        </>)}
      </LazyVStack>
    </ScrollView>
  </NavigationStack>
}

function ListPage({ tab, active, epoch, resetSignal }: {
  tab: (typeof TABS)[number]; active: boolean; epoch: number; resetSignal: number
}) {
  const cached = pageCache.get(tab.key)
  const items = useObservable<Item[]>(cached?.items ?? [])
  const loading = useObservable(false)
  const settledY = useObservable(0)
  const error = useObservable("")
  const page = useObservable(cached?.page ?? 0)
  const total = useObservable(cached?.total ?? 1)
  const started = useRef(!!cached)
  const lastEpoch = useRef(epoch)
  const filters = useObservable<ReturnType<typeof parseFilters>>(cached?.filters ?? [])
  const pending = pendingTag?.kind === tab.key ? pendingTag : null
  if (pending) pendingTag = null
  const basePath = useRef(pending
    ? `/${tab.key}/tag/${encodeURIComponent(pending.label)}`
    : cached?.basePath ?? tab.path)
  const query = useRef<Record<string, string>>(cached?.query ?? {})
  const currentUrl = useRef(cached?.basePath ?? tab.path)
  const rowSel = useRef<Record<string, { label: string; href?: string; key?: string; value?: string }>>(pending ? { tag: { label: pending.label, href: `/${tab.key}/tag/${encodeURIComponent(pending.label)}` } } : cached?.rowSel ?? {})
  function rebuildFilterUrl() {
    // 同一行后选替换先选，不同行组合；每次从各行当前选择重建网址
    const hrefOf = (row: string) => {
      const o = rowSel.current[row]
      return o?.href && o.label !== "全部" ? o.href : ""
    }
    basePath.current = hrefOf("tag") || hrefOf("category") || hrefOf("sort") || tab.path
    const nextQuery: Record<string, string> = {}
    for (const o of Object.values(rowSel.current)) {
      if (o.key && o.value) nextQuery[o.key] = o.value
    }
    query.current = nextQuery
  }
  // 分类/标签/排序的链接选项在原站是整页跳转、互斥（服务端不认组合）：
  // 点了其中一行的链接选项，其它链接行的高亮复位到默认，避免亮着却不生效；
  // 状态/字数/时长/字幕等参数行可与链接行任意组合，不受影响。
  function applyPick(rowName: string, option: { label: string; href?: string; key?: string; value?: string }) {
    const nextSelected = { ...selected.value, [rowName]: option.label }
    const nextRowSel = { ...rowSel.current, [rowName]: option }
    const isPathPick = !!option.href && option.label !== "全部"
    if (isPathPick) {
      for (const row of filters.value) {
        if (row.name === rowName) continue
        if (nextRowSel[row.name]?.href) {
          delete nextRowSel[row.name]
          nextSelected[row.name] = row.options[0].label
        }
      }
    }
    rowSel.current = nextRowSel
    selected.setValue(nextSelected)
    rebuildFilterUrl()
  }
  const selected = useObservable<Record<string, string>>(pending ? { tag: pending.label } : cached?.selected ?? {})

  const reloadPending = useRef(false)
  async function load(nextPage: number, append: boolean) {
    if (loading.value) {
      if (!append) reloadPending.current = true
      return
    }
    loading.setValue(true)
    error.setValue("")
    try {
      const qs = Object.entries(query.current).filter(([, v]) => v)
        .map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")
      const rawPath = nextPage <= 1 ? basePath.current : /^\/(comic|mv|novel|drama|cartoon)\/all$/.test(basePath.current) ? `${basePath.current}/page/${nextPage}` : `${basePath.current}/${nextPage}`
      // 状态/排序等前端筛选要带 _feed=1，站点才按条件组合取数，否则只认路径那一个
      const path = qs ? `${rawPath}?${qs}&_feed=1` : rawPath
      currentUrl.current = path
      const html = await fetchHtml(path)
      let wallHtml = html
      let feedTotal = 0
      if (qs) {
        try {
          const feed = JSON.parse(html) as { data?: { wall_html?: string; total_page?: number } }
          if (feed.data?.wall_html) {
            wallHtml = feed.data.wall_html
            feedTotal = feed.data.total_page ?? 0
          }
        } catch { /* 不是 JSON 就按整页解析 */ }
      }
      if (!filters.value.length && !qs) filters.setValue(parseFilters(html))
      const cards = parseCards(wallHtml, BASE)
        .filter(card => tab.key === "home" || card.kind === tab.key)
      total.setValue(feedTotal || parseTotalPages(html))
      page.setValue(nextPage)
      if (append) {
        const seen = new Set(items.value.map(item => `${item.kind}/${item.id}`))
        items.setValue([...items.value, ...cards.filter(card => !seen.has(`${card.kind}/${card.id}`))])
      } else {
        items.setValue(cards)
      }
      pageCache.set(tab.key, { items: items.value, page: page.value, total: total.value, filters: filters.value, selected: selected.value, basePath: basePath.current, query: query.current, rowSel: rowSel.current })
      if (!cards.length && !append) error.setValue("没有解析到内容，站点可能改版了")
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
      if (reloadPending.current) {
        reloadPending.current = false
        void load(1, false)
      }
    }
  }

  useEffect(() => {
    if (active && !started.current) {
      started.current = true
      void load(1, false)
    }
  }, [active])

  const lastReset = useRef(resetSignal)
  useEffect(() => {
    if (resetSignal !== lastReset.current) {
      lastReset.current = resetSignal
      selected.setValue({})
      rowSel.current = {}
      basePath.current = tab.path
      query.current = {}
      void load(1, false)
    }
  }, [resetSignal])

  useEffect(() => {
    if (epoch !== lastEpoch.current) {
      lastEpoch.current = epoch
      if (pendingTag?.kind === tab.key) {
        basePath.current = `/${tab.key}/tag/${encodeURIComponent(pendingTag.label)}`
        selected.setValue({ tag: pendingTag.label })
        rowSel.current = { tag: { label: pendingTag.label, href: basePath.current } }
        query.current = {}
        pendingTag = null
      }
      started.current = true
      void load(1, false)
    }
  }, [epoch])

  return <ScrollView scrollDismissesKeyboard="immediately"
    onScrollPhaseChange={(_old: unknown, _next: unknown, ctx: { geometry: { contentOffset: { y: number } } }) => settledY.setValue(ctx.geometry.contentOffset.y)}
    frame={{ maxWidth: "infinity", maxHeight: "infinity" }} background="systemBackground">
    <LazyVStack alignment="leading" spacing={12} padding={{ top: 12, leading: 12, trailing: 12, bottom: 110 }}>
      {filters.value.map(row =>
        <HStack key={row.name} spacing={8} alignment="center">
          <Text font="footnote" foregroundStyle="secondaryLabel"
            frame={{ width: 36 }}>{row.label}</Text>
          <ScrollView axes="horizontal" scrollIndicator="never">
            <HStack spacing={8}>
              {row.options.map(option => {
                const activeOption = (selected.value[row.name] ?? row.options[0].label) === option.label
                return <Button key={option.label} buttonStyle="plain" action={() => {
                  applyPick(row.name, option)
                  pageCache.set(tab.key, { items: items.value, page: page.value, total: total.value, filters: filters.value, selected: selected.value, basePath: basePath.current, query: query.current, rowSel: rowSel.current })
                  void load(1, false)
                }}>
                  <Text font="footnote" padding={{ horizontal: 12, vertical: 6 }}
                    foregroundStyle={activeOption ? "white" : "primary"}
                    background={activeOption ? ACCENT : "secondarySystemBackground"}
                    clipShape={{ type: "rect", cornerRadius: 14 }}>{option.label}</Text>
                </Button>
              })}
              {row.name === "tag" ? <Button buttonStyle="plain" action={() => {
                void Navigation.present({
                  element: <TagPickerView kind={tab.key} title={tab.title}
                    onPick={(label, href) => {
                      applyPick("tag", { label, href })
                      void load(1, false)
                    }} />,
                  modalPresentationStyle: "fullScreen",
                })
              }}>
                <Text font="footnote" foregroundStyle={ACCENT}
                  padding={{ horizontal: 12, vertical: 6 }}>查看更多 ›</Text>
              </Button> : null}
            </HStack>
          </ScrollView>
        </HStack>)}
      <StateView loading={loading.value} error={error.value}
        empty={!items.value.length} onRetry={() => void load(1, false)} />
      {items.value.length ? <>
        <Grid items={items.value} cols={tab.cols} settledY={settledY.value} onOpen={item => void openDetail(item)} />
        <LoadMore loading={loading.value} hasMore={page.value < total.value}
          onLoad={() => void load(page.value + 1, true)} />
      </> : null}
    </LazyVStack>
  </ScrollView>
}

function HomePage({ active, epoch }: { active: boolean; epoch: number }) {
  const sections = useObservable<{ kind: Kind; items: Item[] }[]>(homeCache.sections)
  const loading = useObservable(false)
  const settledY = useObservable(0)
  const error = useObservable("")
  const started = useRef(homeCache.sections.length > 0)
  const lastEpoch = useRef(epoch)

  async function load() {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const html = await fetchHtml("/")
      sections.setValue(parseHome(html, BASE))
      homeCache.sections = sections.value
      if (!sections.value.length) error.setValue("没有解析到内容，站点可能改版了")
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
      if (reloadPending.current) {
        reloadPending.current = false
        void load(1, false)
      }
    }
  }

  useEffect(() => {
    if (active && !started.current) {
      started.current = true
      void load()
    }
  }, [active])

  useEffect(() => {
    if (epoch !== lastEpoch.current) {
      lastEpoch.current = epoch
      if (started.current) void load()
    }
  }, [epoch])

  return <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
    onScrollPhaseChange={(_old: unknown, _next: unknown, ctx: { geometry: { contentOffset: { y: number } } }) => settledY.setValue(ctx.geometry.contentOffset.y)}
    background="systemBackground">
    <LazyVStack alignment="leading" spacing={18} padding={{ top: 12, leading: 12, trailing: 12, bottom: 110 }}>
      <StateView loading={loading.value} error={error.value}
        empty={!sections.value.length} onRetry={() => void load()} />
      {sections.value.map((section, sectionIndex) => <>
          <HStack key={`head-${section.kind}`} spacing={6}>
            <Rectangle fill={ACCENT} frame={{ width: 4, height: 18 }}
              clipShape={{ type: "rect", cornerRadius: 2 }} />
            <Text font="headline">{KIND_LABEL[section.kind]}</Text>
            <Spacer />
          </HStack>
          <Grid items={section.items} settledY={settledY.value} topOffset={sectionIndex * 950}
            cols={section.kind === "comic" || section.kind === "novel" ? 3 : 2}
            onOpen={item => void openDetail(item)} />
        </>)}
    </LazyVStack>
  </ScrollView>
}

function FullscreenPlayer({ player, pipStatus }: { player: unknown; pipStatus: unknown }) {
  const dismiss = Navigation.useDismiss()
  return <NavigationStack>
    <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }} background="black"
      navigationTitle="播放" navigationBarTitleDisplayMode="inline"
      toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} /> }}>
      <AVPlayerView player={player} pipStatus={pipStatus}
        renderingMode="layer"
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />
    </ZStack>
  </NavigationStack>
}

// 播放方式照 JavBus 的 PlayerCard：layer 模式只画画面，setSource 成功后才把
// player 放进 state 挂视图，控制条自绘（播放/暂停 + 全屏）。
function VideoBlock({ item, detail }: { item: Item; detail: Detail }) {
  const pipStatus = useObservable()
  const stream = useObservable(detail.stream)
  const resolving = useObservable(!!detail.playScript && !detail.stream)
  const diag = useObservable(detail.playScript ? "" : "详情页没解析到播放脚本")
  const [player, setPlayer] = useState<InstanceType<NonNullable<typeof runtime.AVPlayer>> | null>(null)
  const [playing, setPlaying] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    let alive = true
    if (!detail.stream && detail.playScript) {
      void (async () => {
        try {
          const response = await fetch(`${BASE}${detail.playScript}`, {
            headers: { ...REQUEST_HEADERS, "Referer": `${BASE}${item.path}` },
          })
          if (!response.ok) throw new Error(`站点返回 ${response.status}`)
          const data = await (response as {
            data(): Promise<{ toRawString(enc?: string): string | null; toDecodedString(enc?: string): string }>
          }).data()
          const js = data.toRawString("utf-8") ?? data.toDecodedString("utf8") ?? ""
          const playUrl = parsePlayUrl(js)
          if (alive && playUrl) stream.setValue(`${BASE}${playUrl}#video.m3u8`)
          else if (alive) diag.setValue(`播放脚本已拿到（${js.length} 字节）但没解析到地址`)
        } catch (caught) {
          if (alive) diag.setValue(`播放脚本请求失败：${errorText(caught)}`)
        }
        if (alive) resolving.setValue(false)
      })()
    }
    return () => { alive = false }
  }, [detail.playScript])

  useEffect(() => {
    if (!stream.value || !runtime.AVPlayer) return
    let alive = true
    const av = new runtime.AVPlayer()
    av.onReadyToPlay = () => {
      if (!alive) return
      setPlaying(false)
    }
    av.onError = message => { if (alive) setError(message || "播放失败") }
    void (async () => {
      try {
        const audio = (globalThis as { SharedAudioSession?: {
          setCategory(c: string, o: string[]): Promise<void>; setActive(a: boolean): Promise<void>
        } }).SharedAudioSession
        await audio?.setCategory("playback", [])
        await audio?.setActive(true)
      } catch { /* ignore */ }
      if (!alive) return
      if (!av.setSource(stream.value)) {
        setError("没有可播放的地址")
        return
      }
      setPlayer(av)
    })()
    return () => {
      alive = false
      setPlayer(null)
      try { av.stop(); av.dispose() } catch { /* ignore */ }
    }
  }, [stream.value])

  const togglePlay = () => {
    if (!player) return
    if (player.rate > 0) { player.pause(); setPlaying(false) }
    else { player.play(); setPlaying(true) }
  }

  return <ZStack frame={{ width: (runtime.Device?.screen.width ?? 390) - 28, height: 220 }}
    background={{ style: "black", shape: { type: "rect", cornerRadius: 10 } }}
    clipShape={{ type: "rect", cornerRadius: 10 }}>
    {player
      ? <AVPlayerView player={player} pipStatus={pipStatus}
          renderingMode="controller" showsPlaybackControls
          frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />
      : <VStack spacing={8} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
          {resolving.value ? <ProgressView progressViewStyle="circular" tint="white" /> : null}
          <Text foregroundStyle="white">
            {error || (resolving.value ? "正在拉播放地址…" : "拉不到播放地址")}
          </Text>
          {!resolving.value && diag.value
            ? <Text font="caption" foregroundStyle="rgba(255,255,255,0.75)">{diag.value}</Text>
            : null}
        </VStack>}
  </ZStack>
}

const PROGRESS_KEY = "18mh.progress.v1"
function saveProgress(item: Item, chapter: Chapter) {
  try {
    const all = JSON.parse(Storage.get(PROGRESS_KEY) ?? "{}")
    all[`${item.kind}:${item.id}`] = chapter.n
    Storage.set(PROGRESS_KEY, JSON.stringify(all))
  } catch { /* ignore */ }
}
function readProgress(item: Item): number {
  try {
    const all = JSON.parse(Storage.get(PROGRESS_KEY) ?? "{}")
    return Number(all[`${item.kind}:${item.id}`] ?? 0)
  } catch { return 0 }
}

function NovelReaderView({ item, chapters, chapter, onChapter }: {
  item: Item
  chapters: Chapter[]
  chapter: Chapter
  onChapter: (chapter: Chapter) => void
}) {
  const images = useObservable<string[]>([])
  const text = useObservable("")
  const loading = useObservable(false)
  const settledY = useObservable(0)
  const error = useObservable("")

  async function load() {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    images.setValue([])
    text.setValue("")
    try {
      const html = await fetchHtml(chapter.path)
      if (item.kind === "novel") {
        text.setValue(parseNovelText(html))
        if (!text.value) error.setValue("没有解析到正文")
      } else {
        images.setValue(parseComicImages(html, BASE))
        if (!images.value.length) error.setValue("没有解析到图片")
      }
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  useEffect(() => { saveProgress(item, chapter); void load() }, [chapter.path])

  const index = chapters.findIndex(entry => entry.n === chapter.n)
  const prev = index > 0 ? chapters[index - 1] : null
  const next = index >= 0 && index < chapters.length - 1 ? chapters[index + 1] : null

  return <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
    background="systemBackground">
    <VStack alignment="leading" spacing={0} padding={item.kind === "novel" ? 16 : 0}>
      <StateView loading={loading.value} error={error.value}
        empty={!images.value.length && !text.value} onRetry={() => void load()} />
      {images.value.map(url =>
        <RemoteImage key={url} url={url} />)}
      {text.value
        ? <Text font="headline" frame={{ maxWidth: "infinity", alignment: "leading" }}>
            {text.value}
          </Text>
        : null}
      {(images.value.length || text.value) ? <VStack spacing={10} padding={14}>
        {next ? null
          : <Text font="footnote" foregroundStyle="secondaryLabel"
            frame={{ maxWidth: "infinity", alignment: "center" }}>已经是最后一章</Text>}
        <HStack spacing={10}>
          <Button title="上一章" buttonStyle="bordered" disabled={!prev}
            frame={{ maxWidth: "infinity", height: 42 }}
            action={() => { if (prev) onChapter(prev) }} />
          <Button title="目录" buttonStyle="bordered"
            frame={{ maxWidth: "infinity", height: 42 }}
            action={() => {
              void Navigation.present({
                element: <CatalogView chapters={chapters} current={chapter}
                  onPick={entry => onChapter(entry)} />,
                modalPresentationStyle: "fullScreen",
              })
            }} />
          <Button title="下一章" buttonStyle="borderedProminent" disabled={!next}
            frame={{ maxWidth: "infinity", height: 42 }}
            action={() => { if (next) onChapter(next) }} />
        </HStack>
      </VStack> : null}
    </VStack>
  </ScrollView>
}


function ReaderView(props: {
  item: Item
  chapters: Chapter[]
  chapter: Chapter
  onChapter: (chapter: Chapter) => void
  onBack: () => void
}) {
  return <WebReaderView {...props} />
}

function WebReaderView({ item, chapters, chapter, onBack }: {
  item: Item
  chapters: Chapter[]
  chapter: Chapter
  onChapter: (chapter: Chapter) => void
  onBack: () => void
}) {
  const controller = useMemo(() => new (globalThis as {
    WebViewController: new () => WebController
  }).WebViewController(), [])
  useEffect(() => {
    let alive = true
    void (async () => {
      await controller.addScriptMessageHandler("reader", async (raw: unknown) => {
        const msg = raw as { id?: string; op?: string; n?: number }
        let result: unknown = { ok: true }
        try {
          if (msg.op === "chapter") {
            const target = chapters.find(entry => entry.n === msg.n)
            if (!target) throw new Error("章节不存在")
            const html = await fetchHtml(target.path)
            result = item.kind === "novel"
              ? { text: parseNovelText(html) }
              : { urls: parseComicImages(html, BASE) }
          } else if (msg.op === "progress") {
            const target = chapters.find(entry => entry.n === msg.n)
            if (target) saveProgress(item, target)
          } else if (msg.op === "close") {
            onBack()
          }
        } catch (caught) {
          result = { error: errorText(caught) }
        }
        if (alive && msg.id) {
          try {
            await controller.evaluateJavaScript(
              `window.__reply(${JSON.stringify(msg.id)}, ${JSON.stringify(result)}); return true`)
          } catch { /* page gone */ }
        }
        return true
      })
      const current = Math.max(0, chapters.findIndex(entry => entry.n === chapter.n))
      await controller.loadHTML(readerHtml({
        title: item.title,
        kind: item.kind,
        chapters: chapters.map(entry => ({ n: entry.n, label: entry.label })),
        current,
      }), BASE)
    })()
    return () => { alive = false; try { controller.dispose() } catch { /* ignore */ } }
  }, [])
  return <WebView controller={controller} background="#ffffff"
    frame={{ maxWidth: "infinity", maxHeight: "infinity" }} />
}

function CatalogView({ chapters, current, onPick }: {
  chapters: Chapter[]; current: Chapter; onPick: (chapter: Chapter) => void
}) {
  const dismiss = Navigation.useDismiss()
  return <NavigationStack>
    <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationTitle="目录"
      navigationBarTitleDisplayMode="inline"
      toolbar={{ cancellationAction: <Button title="关闭" action={() => dismiss()} /> }}>
      <LazyVStack alignment="leading" spacing={8}
        padding={{ top: 12, leading: 12, trailing: 12, bottom: 40 }}>
        {chapters.map(entry =>
          <Button key={entry.n} buttonStyle="plain" frame={{ maxWidth: "infinity" }}
            action={() => { onPick(entry); dismiss() }}>
            <HStack spacing={8} padding={{ horizontal: 12, vertical: 11 }}
              frame={{ maxWidth: "infinity" }}
              background={entry.n === current.n ? "rgba(244,63,94,0.12)" : "secondarySystemBackground"}
              clipShape={{ type: "rect", cornerRadius: 10 }}>
              <Text font="subheadline" lineLimit={1}
                foregroundStyle={entry.n === current.n ? "#F43F5E" : "primary"}>
                {entry.n === current.n ? `▶ ${entry.label}` : entry.label}
              </Text>
              <Spacer />
            </HStack>
          </Button>)}
      </LazyVStack>
    </ScrollView>
  </NavigationStack>
}

function DetailView({ initial }: { initial: Item }) {
  const dismiss = Navigation.useDismiss()
  const item = useObservable<Item>(initial)
  const detail = useObservable<Detail | null>(null)
  const loading = useObservable(false)
  const settledY = useObservable(0)
  const error = useObservable("")
  const chapter = useObservable<Chapter | null>(null)
  const range = useObservable(0)
  const pressedChapter = useObservable<string | null>(null)
  const epId = useObservable<string | null>(null)
  const epBusy = useObservable(false)

  // 切集只换播放地址，不重载整个详情页，标题保持第一集的
  async function switchEpisode(ep: { n: number; id: string; path: string }) {
    if (epBusy.value || !detail.value) return
    epBusy.setValue(true)
    try {
      const target = { ...item.value, id: ep.id, path: ep.path }
      const html = await fetchHtml(ep.path)
      const parsed = parseDetail(html, BASE, target)
      item.setValue(target)
      epId.setValue(ep.id)
      detail.setValue({
        ...detail.value,
        stream: parsed.stream,
        playScript: parsed.playScript,
        episodes: parsed.episodes.length ? parsed.episodes : detail.value.episodes,
      })
    } catch { /* keep current episode */ }
    epBusy.setValue(false)
  }

  async function load(target: Item) {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    detail.setValue(null)
    animate(() => chapter.setValue(null))
    range.setValue(0)
    try {
      const html = await fetchHtml(target.path)
      const parsed = parseDetail(html, BASE, target)
      if (parsed.notFound) throw new Error("这个条目在原站已经不存在了")
      detail.setValue(parsed)
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  useEffect(() => { void load(initial) }, [])

  const current = item.value
  const data = detail.value
  const isReader = !!chapter.value
  const chapters = data?.chapters ?? []
  const ranges = Math.ceil(chapters.length / 100)
  const visibleChapters = chapters.slice(range.value * 100, range.value * 100 + 100)
  const chapterColumns = Array.from({ length: 4 }, () => ({
    size: { type: "flexible" as const, min: 0, max: "infinity" as const },
  }))

  return <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle={KIND_LABEL[current.kind]}
      navigationBarTitleDisplayMode="inline"
      navigationDestination={{
        isPresented: isReader && !!data,
        onChanged: (value: boolean) => { if (!value) chapter.setValue(null) },
        content: isReader && data
          ? <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
              background="white"
              navigationTitle={chapter.value!.label}
              navigationBarTitleDisplayMode="inline"
              toolbarVisibility={{ visibility: "hidden", bars: ["navigationBar"] }}
              statusBarHidden
              persistentSystemOverlays="hidden"
              ignoresSafeArea>
              <ReaderView key={chapter.value!.path} item={current} chapters={chapters}
                chapter={chapter.value!}
                onChapter={next => {
                  animate(() => chapter.setValue(next))
                }}
                onBack={() => animate(() => chapter.setValue(null))} />
            </VStack>
          : <Text>加载中…</Text>,
      }}>
      {<ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
            <VStack alignment="leading" spacing={14} padding={14}>
              <StateView loading={loading.value} error={error.value} empty={!data}
                onRetry={() => void load(current)} />
              {data ? <>
                {current.kind === "comic" || current.kind === "novel"
                  ? <HStack alignment="top" spacing={14}>
                      <VStack frame={{ width: 118 }}>
                        <Cover item={{ ...current, cover: data.cover }} height={158} />
                      </VStack>
                      <VStack alignment="leading" spacing={6}>
                        <Text font="headline">{data.title}</Text>
                        {data.author
                          ? <Text font="subheadline" foregroundStyle={ACCENT}>{data.author}</Text>
                          : null}
                        {data.status
                          ? <Text font="caption" foregroundStyle="secondaryLabel">{data.status}</Text>
                          : null}
                        {data.updated
                          ? <Text font="caption" foregroundStyle="secondaryLabel">
                              {`${data.updated} 更新`}
                            </Text>
                          : null}
                        {chapters.length
                          ? <Text font="caption" foregroundStyle={ACCENT} lineLimit={2}>
                              {chapters[chapters.length - 1].label}
                            </Text>
                          : null}
                      </VStack>
                      <Spacer />
                    </HStack>
                  : <VStack alignment="leading" spacing={10}>
                      <VideoBlock key={current.id} item={current} detail={data} />
                      {data.episodes.length > 1 ? <VStack alignment="leading" spacing={8}>
                        <Text font="subheadline">{`选集（共 ${data.episodes.length} 集）`}</Text>
                        {Array.from(
                          { length: Math.ceil(data.episodes.length / 5) },
                          (_, row) => data.episodes.slice(row * 5, row * 5 + 5),
                        ).map((rowItems, row) =>
                          <HStack key={row} spacing={8}>
                            {[...rowItems, ...Array.from({ length: 5 - rowItems.length }, () => null)].map(ep => ep === null
                              ? <HStack frame={{ maxWidth: "infinity", height: 38 }}><Spacer /></HStack>
                              :
                              <Button key={ep.n} buttonStyle="plain"
                                frame={{ maxWidth: "infinity" }}
                                action={() => { void switchEpisode(ep) }}>
                                <HStack frame={{ maxWidth: "infinity", height: 38 }}
                                  background={(epId.value ?? (data.episodes.some(e => e.id === current.id) ? current.id : data.episodes[0]?.id)) === ep.id ? ACCENT : "rgba(120,120,128,0.16)"}
                                  clipShape={{ type: "rect", cornerRadius: 10 }}>
                                  <Spacer />
                                  <Text font="footnote"
                                    foregroundStyle={(epId.value ?? (data.episodes.some(e => e.id === current.id) ? current.id : data.episodes[0]?.id)) === ep.id ? "white" : "primary"}>
                                    {`第${ep.n}集`}
                                  </Text>
                                  <Spacer />
                                </HStack>
                              </Button>)}
                          </HStack>)}
                      </VStack> : null}
                      <Text font="headline">{data.title}</Text>
                      {data.updated
                        ? <Text font="caption" foregroundStyle="secondaryLabel">
                            {`更新 ${data.updated}`}
                          </Text>
                        : null}
                    </VStack>}

                {data.tags.length ? <ScrollView axes="horizontal">
                  <HStack spacing={8}>
                    {data.tags.map(tag =>
                      <Button key={tag} buttonStyle="plain" action={() => {
                        closeDetailHandler?.()
                        setTimeout(() => tagJumpHandler?.(current.kind, tag), 350)
                      }}>
                        <HStack spacing={4} padding={{ horizontal: 14, vertical: 7 }}
                          background="secondarySystemBackground" clipShape="capsule">
                          <Image systemName="tag" font="caption" foregroundStyle="secondaryLabel" />
                          <Text font="footnote">{tag}</Text>
                        </HStack>
                      </Button>)}
                  </HStack>
                </ScrollView> : null}

                {data.intro ? <VStack alignment="leading" spacing={8}
                  padding={14} frame={{ maxWidth: "infinity" }}
                  background="systemBackground"
                  clipShape={{ type: "rect", cornerRadius: 14 }}>
                  <HStack spacing={8}><Rectangle fill="#F43F5E" frame={{ width: 4, height: 18 }} clipShape="capsule" /><Text font="headline">作品简介</Text></HStack>
                  <Text font="subheadline" foregroundStyle="secondaryLabel">{data.intro}</Text>
                </VStack> : null}

                {chapters.length ? <Button buttonStyle="plain" action={() => {
                  const saved = readProgress(current)
                  animate(() => chapter.setValue(
                    chapters.find(entry => entry.n === saved) ?? chapters[0]))
                }}>
                  <HStack spacing={8} frame={{ maxWidth: "infinity", height: 50 }}
                    background="#F43F5E" clipShape={{ type: "rect", cornerRadius: 14 }}>
                    <Spacer />
                    <Image systemName="play.fill" foregroundStyle="white" />
                    <Text font="headline" foregroundStyle="white">{readProgress(current)
                      ? `继续阅读 · ${chapters.find(entry => entry.n === readProgress(current))?.label ?? `第 ${readProgress(current)} ${current.kind === "novel" ? "章" : "话"}`}`
                      : "开始阅读"}</Text>
                    <Spacer />
                  </HStack>
                </Button> : null}

                {chapters.length ? <VStack alignment="leading" spacing={10}>
                  <HStack>
                    <Text font="subheadline">
                      {`章节目录（共 ${chapters.length} ${current.kind === "novel" ? "章" : "话"}）`}
                    </Text>
                  </HStack>
                  {ranges > 1 ? <ScrollView axes="horizontal">
                    <HStack spacing={8}>
                      {Array.from({ length: ranges }, (_, index) =>
                        <Button key={index} buttonStyle="plain" action={() => {
                          range.setValue(index)
                        }}>
                          <Text font="caption" padding={{ horizontal: 10, vertical: 6 }}
                            foregroundStyle={range.value === index ? "white" : "primary"}
                            background={range.value === index ? ACCENT : "secondarySystemBackground"}
                            clipShape={{ type: "rect", cornerRadius: 12 }}>
                            {`${index * 100 + 1}–${Math.min(chapters.length, index * 100 + 100)}`}
                          </Text>
                        </Button>)}
                    </HStack>
                  </ScrollView> : null}
                  <VStack alignment="leading" spacing={8}>
                    {visibleChapters.map(entry =>
                      <Button key={entry.n} buttonStyle="plain"
                        frame={{ maxWidth: "infinity" }} action={() => {
                        pressedChapter.setValue(entry.path)
                        setTimeout(() => {
                          pressedChapter.setValue(null)
                          animate(() => chapter.setValue(entry))
                        }, 120)
                      }}>
                        <HStack spacing={8} padding={{ horizontal: 12, vertical: 11 }}
                          frame={{ maxWidth: "infinity" }}
                          background={pressedChapter.value === entry.path
                            ? "rgba(120,120,128,0.3)" : "secondarySystemBackground"}
                          clipShape={{ type: "rect", cornerRadius: 10 }}>
                          <Text font="subheadline" lineLimit={1}>{entry.label}</Text>
                          <Spacer />
                          <Image systemName="chevron.right" font="caption"
                            foregroundStyle="secondaryLabel" />
                        </HStack>
                      </Button>)}
                  </VStack>
                </VStack> : null}

              </> : null}
            </VStack>
          </ScrollView>}
    </VStack>
}

function SearchView() {
  const dismiss = Navigation.useDismiss()
  const searchDetail = useObservable<Item | null>(null)
  const [keyword, setKeyword] = useState("")
  const kind = useObservable<Kind | "all">("all")
  const items = useObservable<Item[]>([])
  const loading = useObservable(false)
  const settledY = useObservable(0)
  const error = useObservable("")
  const page = useObservable(0)
  const total = useObservable(1)
  const searched = useObservable("")
  const history = useObservable<string[]>(() => {
    try {
      const saved = Storage.get<string[]>(HISTORY_KEY)
      return Array.isArray(saved) ? saved.slice(0, 10) : []
    } catch { return [] }
  })

  async function search(word: string, targetKind: Kind | "all", nextPage: number) {
    const clean = word.trim()
    if (!clean || loading.value) return
    hideKeyboard()
    loading.setValue(true)
    error.setValue("")
    try {
      const encoded = encodeURIComponent(clean)
      const basePath = targetKind === "all" ? `/search/${encoded}` : `/${targetKind}/search/${encoded}`
      const path = nextPage <= 1 ? basePath : `${basePath}/page/${nextPage}`
      const html = await fetchHtml(path)
      const cards = parseCards(html, BASE)
      total.setValue(parseTotalPages(html))
      page.setValue(nextPage)
      searched.setValue(clean)
      if (nextPage <= 1) {
        items.setValue(cards)
        const nextHistory = [clean, ...history.value.filter(entry => entry !== clean)].slice(0, 10)
        history.setValue(nextHistory)
        try { Storage.set(HISTORY_KEY, nextHistory) } catch { /* history is optional */ }
      } else {
        const seen = new Set(items.value.map(item => `${item.kind}/${item.id}`))
        items.setValue([...items.value, ...cards.filter(card => !seen.has(`${card.kind}/${card.id}`))])
      }
      if (!cards.length && nextPage <= 1) error.setValue("没有找到相关内容")
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  const chips: { key: Kind | "all"; title: string }[] = [
    { key: "all", title: "全部" },
    { key: "comic", title: "漫画" },
    { key: "cartoon", title: "动漫" },
    { key: "drama", title: "短剧" },
    { key: "novel", title: "小说" },
    { key: "mv", title: "视频" },
  ]

  return <NavigationStack>
    <VStack spacing={10} padding={12}
      frame={{ maxWidth: "infinity", maxHeight: "infinity", alignment: "top" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle="搜索" navigationBarTitleDisplayMode="inline"
      navigationDestination={{
        isPresented: searchDetail.value != null,
        onChanged: (value: boolean) => { if (!value) searchDetail.setValue(null) },
        content: searchDetail.value
          ? <DetailView key={searchDetail.value.path} initial={searchDetail.value} />
          : <Text>加载中…</Text>,
      }}
      toolbar={{
        cancellationAction: <Button title="取消" action={() => dismiss()} />,
      }}>
      <HStack spacing={8} padding={{ horizontal: 12 }} frame={{ height: 42 }}
        background="secondarySystemBackground" clipShape={{ type: "rect", cornerRadius: 10 }}>
        <Image systemName="magnifyingglass" foregroundStyle="secondaryLabel" />
        <TextField title="搜索" prompt="搜索漫画、小说、视频..."
          value={keyword} onChanged={setKeyword}
          onSubmit={() => void search(keyword, kind.value, 1)} />
        {keyword ? <Button accessibilityLabel="清空" buttonStyle="plain"
          action={() => setKeyword("")}>
          <Image systemName="xmark.circle.fill" foregroundStyle="secondaryLabel" />
        </Button> : null}
      </HStack>

      <ScrollView axes="horizontal" frame={{ height: 34 }}>
        <HStack spacing={8}>
          {chips.map(chip =>
            <Button key={chip.key} buttonStyle="plain" action={() => {
              kind.setValue(chip.key)
              if (searched.value) void search(searched.value, chip.key, 1)
            }}>
              <Text font="footnote" padding={{ horizontal: 14, vertical: 7 }}
                foregroundStyle={kind.value === chip.key ? "white" : "primary"}
                background={kind.value === chip.key ? ACCENT : "secondarySystemBackground"}
                clipShape={{ type: "rect", cornerRadius: 14 }}>
                {chip.title}
              </Text>
            </Button>)}
        </HStack>
      </ScrollView>

      <ScrollView scrollDismissesKeyboard="immediately"
        onScrollPhaseChange={(_old: unknown, _next: unknown, ctx: { geometry: { contentOffset: { y: number } } }) => settledY.setValue(ctx.geometry.contentOffset.y)}
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <LazyVStack alignment="leading" spacing={12}>
          {!searched.value && history.value.length ? <VStack alignment="leading" spacing={8}>
            <Text font="subheadline">历史记录</Text>
            <HStack spacing={8}>
              {history.value.slice(0, 5).map(word =>
                <Button key={word} buttonStyle="plain" action={() => {
                  setKeyword(word)
                  void search(word, kind.value, 1)
                }}>
                  <Text font="caption" padding={{ horizontal: 10, vertical: 6 }}
                    background="secondarySystemBackground"
                    clipShape={{ type: "rect", cornerRadius: 12 }}>{word}</Text>
                </Button>)}
            </HStack>
          </VStack> : null}
          <StateView loading={loading.value} error={error.value}
            empty={!items.value.length && !!searched.value}
            onRetry={() => void search(searched.value, kind.value, 1)} />
          {items.value.length ? <>
            <Grid items={items.value} cols={3} showKind settledY={settledY.value}
              onOpen={item => searchDetail.setValue(item)} />
            <LoadMore loading={loading.value} hasMore={page.value < total.value}
              onLoad={() => void search(searched.value, kind.value, page.value + 1)} />
          </> : null}
        </LazyVStack>
      </ScrollView>
    </VStack>
  </NavigationStack>
}

function screenWidth(): number {
  try { return runtime.Device?.screen.width ?? 390 } catch { return 390 }
}

function RootView() {
  const dismiss = Navigation.useDismiss()
  const selection = useObservable<TabKey>("home")
  const tabIndex = useObservable(0)
  const moreKind = useObservable<TabKey | null>(null)
  const dragIndex = useObservable<number | null>(null)
  const pressedTab = useObservable<TabKey | null>(null)
  const epoch = useObservable(0)
  const resetSignal = useObservable(0)
  const notice = useObservable("")

  async function openSettings() {
    const choice = await Dialog.actionSheet({
      title: "设置 · 版本 1.25.8",
      actions: [
        { label: "修改站点域名" },
        { label: "清理图片缓存", destructive: true },
      ],
    })
    if (choice === 0) await editBase()
    else if (choice === 1) {
      await clearImageCache()
      epoch.setValue(epoch.value + 1)
      notice.setValue("图片缓存已清理，正在重新加载")
    }
  }

  async function editBase() {
    const value = await Dialog.prompt({
      title: "站点域名",
      message: "站点换域名时改这里，例如 https://18mh.net",
      defaultValue: BASE,
      confirmLabel: "保存",
      cancelLabel: "取消",
    })
    if (value == null) return
    const clean = value.trim().replace(/\/$/, "")
    if (!/^https?:\/\/[^\s/]+/.test(clean)) {
      notice.setValue("域名格式不对，没有保存")
      return
    }
    BASE = clean
    try { Storage.set(BASE_KEY, clean) } catch { /* still applies this run */ }
    epoch.setValue(epoch.value + 1)
    notice.setValue("域名已保存，正在重新加载")
  }

  const detailItem = useObservable<Item | null>(null)
  openDetailHandler = item => detailItem.setValue(item)
  closeDetailHandler = () => detailItem.setValue(null)
  tagJumpHandler = (kind, label) => {
    pendingTag = { kind, label }
    pageCache.delete(kind)
    selection.setValue(kind as TabKey)
    epoch.setValue(epoch.value + 1)
  }
  const activeTab = TABS.find(tab => tab.key === selection.value) ?? TABS[0]

  const toolbarFor = (tab: (typeof TABS)[number]) => ({
    cancellationAction: <Button title="退出" action={() => dismiss()} />,
    primaryAction: <HStack spacing={16}>
      {tab.key !== "home" ? <Button accessibilityLabel="重置筛选" buttonStyle="plain"
        action={() => resetSignal.setValue(resetSignal.value + 1)}>
        <Image systemName="arrow.counterclockwise" />
      </Button> : null}
      <Button accessibilityLabel="站点域名" buttonStyle="plain"
        action={() => void openSettings()}>
        <Image systemName="gearshape" />
      </Button>
      <Button accessibilityLabel="搜索" buttonStyle="plain" action={() => {
        void Navigation.present({
          element: <SearchView />,
          modalPresentationStyle: "fullScreen",
        })
      }}>
        <Image systemName="magnifyingglass" />
      </Button>
    </HStack>,
  })
  const pageFor = (tab: (typeof TABS)[number]) => <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle={tab.key === "home" ? "禁漫天堂" : tab.title}
      navigationBarTitleDisplayMode="inline"
      navigationDestination={{
        isPresented: detailItem.value != null,
        onChanged: (value: boolean) => { if (!value) detailItem.setValue(null) },
        content: detailItem.value
          ? <DetailView key={detailItem.value.path} initial={detailItem.value} />
          : <Text>加载中…</Text>,
      }}
      toolbar={toolbarFor(tab)}>
      <DecryptorHost /><DecryptorHost />
      {notice.value ? <Text font="caption" foregroundStyle="secondaryLabel"
        padding={{ horizontal: 12, vertical: 6 }}>{notice.value}</Text> : null}
      {tab.key === "home"
        ? <HomePage active epoch={epoch.value} />
        : <ListPage key={tab.key} tab={tab} active epoch={epoch.value} resetSignal={resetSignal.value} />}
    </VStack>
  </NavigationStack>
  const mainTabs = ["home", "comic", "novel"]
    .map(key => TABS.find(tab => tab.key === key)!)
  const moreTabs = ["cartoon", "drama", "mv"]
    .map(key => TABS.find(tab => tab.key === key)!)
  const moreActive = moreTabs.find(tab => tab.key === moreKind.value)

  async function openMoreMenu() {
    const choice = await Dialog.actionSheet({
      title: "更多",
      actions: moreTabs.map(tab => ({ label: tab.title })),
    })
    if (choice == null || choice < 0 || choice >= moreTabs.length) return
    selection.setValue(moreTabs[choice].key)
    moreKind.setValue(moreTabs[choice].key)
  }
  const barItems = TABS
  const barWidth = screenWidth() - 20
  const cellWidth = barWidth / barItems.length
  const activeIndex = Math.max(0, TABS.findIndex(tab => tab.key === selection.value))
  const shownIndex = dragIndex.value ?? activeIndex
  function pickBar(index: number) {
    moreKind.setValue(null)
    selection.setValue(TABS[index].key)
  }
  const activePageTab = TABS[activeIndex]

  return <ZStack alignment="bottom"
    frame={{ width: screenWidth(), maxHeight: "infinity" }}>
    {pageFor(activePageTab)}
    {detailItem.value ? null : <ZStack alignment="leading"
      frame={{ width: barWidth, height: 56 }}
      padding={{ bottom: 6 }}
      background="rgba(255,255,255,0.82)" clipShape="capsule"
      shadow={{ color: "rgba(0,0,0,0.14)", radius: 14, x: 0, y: 5 }}
      onTapGesture={() => {}}
      onDragGesture={{
        minDistance: 0,
        onChanged: (details: { location: { x: number } }) => {
          const index = Math.min(5, Math.max(0, Math.floor(details.location.x / cellWidth)))
          dragIndex.setValue(index)
        },
        onEnded: (details: { location: { x: number } }) => {
          const index = Math.min(5, Math.max(0, Math.floor(details.location.x / cellWidth)))
          dragIndex.setValue(null)
          pickBar(index)
        },
      }}>
      <Rectangle fill={ACCENT} opacity={0.16}
        frame={{ width: cellWidth - 8, height: 46 }}
        clipShape="capsule"
        offset={{ x: shownIndex * cellWidth + 4, y: 0 }}
        animation={{ animation: easeOut(0.18), value: shownIndex }} />
      <HStack spacing={0} frame={{ width: barWidth, height: 56 }}>
        {barItems.map((tab, index) =>
          <Button key={tab.key} buttonStyle="plain"
            frame={{ width: cellWidth, height: 56 }}
            action={() => pickBar(index)}>
            <VStack spacing={2} frame={{ width: cellWidth, height: 56 }}>
              <Image systemName={tab.icon} font="body"
                foregroundStyle={shownIndex === index ? ACCENT : "secondaryLabel"} />
              <Text font={11}
                foregroundStyle={shownIndex === index ? ACCENT : "secondaryLabel"}>
                {tab.title}
              </Text>
            </VStack>
          </Button>)}
      </HStack>
    </ZStack>}
  </ZStack>
}

async function main() {
  try {
    await Navigation.present({
      element: <RootView />,
      modalPresentationStyle: "fullScreen",
    })
  } catch {
    await Dialog.alert({
      title: "禁漫天堂",
      message: "脚本界面启动失败，请更新 Scripting 后重试。",
      buttonLabel: "好",
    })
  } finally {
    Script.exit()
  }
}

void main()
