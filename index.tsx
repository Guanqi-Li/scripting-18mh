import {
  Button, GeometryReader, HStack, Image, LazyVGrid, Navigation,
  NavigationStack, ProgressView, Rectangle, Script, ScrollView,
  Spacer, Text, TextField, VideoPlayer, VStack, ZStack,
  useEffect, useMemo, useObservable, useRef, useState,
} from "scripting"

// 文档示例里 Animation / Transition / withAnimation / AVPlayer 都是运行时全局，
// 不从 scripting 导入（导入得到 undefined，渲染时调用就会白屏）。
type Anim = unknown
const runtime = globalThis as {
  Animation?: { easeOut(duration?: number): Anim }
  Transition?: { opacity(): unknown; move(edge: string): { combined(other: unknown): unknown } }
  withAnimation?: (animation: Anim, body: () => void) => Promise<void>
  AVPlayer?: new () => {
    setSource(url: string): boolean
    dispose(): void
  }
  UIImage?: { fromData(data: unknown): { width: number; height: number } | null; fromFile?(path: string): { width: number; height: number } | null }
  Data?: { fromUint8Array(bytes: Uint8Array): unknown }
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
  parseCards, parseComicImages, parseDetail, parseHome, parseNovelText,
  parseTotalPages,
} from "./core"
import { decodeSiteImage } from "./aes"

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
  return await response.text()
}

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "加载失败，检查网络后重试"

type TabKey = "home" | Kind
const TABS: { key: TabKey; title: string; icon: string; path: string; cols: number }[] = [
  { key: "home", title: "首页", icon: "house.fill", path: "/", cols: 3 },
  { key: "comic", title: "漫画", icon: "book.fill", path: "/comic/all", cols: 3 },
  { key: "cartoon", title: "动漫", icon: "play.tv.fill", path: "/cartoon/all", cols: 2 },
  { key: "drama", title: "短剧", icon: "film.fill", path: "/drama/all", cols: 2 },
  { key: "novel", title: "小说", icon: "text.book.closed.fill", path: "/novel/all", cols: 3 },
  { key: "mv", title: "视频", icon: "play.rectangle.fill", path: "/mv/all", cols: 2 },
]

const pageCache = new Map<string, { items: Item[]; page: number; total: number }>()
const homeCache: { sections: { kind: Kind; items: Item[] }[] } = { sections: [] }

// 参考 Pix-Scripting 的做法：解密后落盘，显示走 Image filePath 让系统原生解码，
// 不在 JS 侧 UIImage.fromData 逐张解码；占位用纯色骨架块，不用一堆转圈。
type LoadedImage = { path: string; width: number; height: number }
const imageCache = new Map<string, LoadedImage>()
const imageInflight = new Map<string, Promise<LoadedImage | null>>()
let imageActive = 0
const imageWaiters: (() => void)[] = []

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
function sniffExt(bytes: Uint8Array): string {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png"
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg"
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "gif"
  return "webp"
}
/** 同步查本地缓存，命中首帧直接显示（Image 需要正确扩展名识别类型）。 */
function cachedFilePath(url: string): string | null {
  const base = cacheBase(url)
  if (!base || !runtime.FileManager?.existsSync) return null
  for (const ext of IMAGE_EXTS) {
    const path = `${base}.${ext}`
    try { if (runtime.FileManager.existsSync(path)) return path } catch { /* ignore */ }
  }
  return null
}
function loadedFromPath(path: string): LoadedImage {
  let width = 0, height = 0
  try {
    const image = runtime.UIImage?.fromFile?.(path)
    if (image) { width = image.width; height = image.height }
  } catch { /* size only needed for reader aspect ratio */ }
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
  const dir = cacheDir()
  if (dir && runtime.FileManager) {
    try { await runtime.FileManager.remove(dir) } catch { /* already gone */ }
  }
  cacheDirReady = null
}

async function loadImage(url: string): Promise<LoadedImage | null> {
  const cached = imageCache.get(url)
  if (cached) return cached
  const onDisk = cachedFilePath(url)
  if (onDisk) {
    const loaded = loadedFromPath(onDisk)
    imageCache.set(url, loaded)
    return loaded
  }
  const inflight = imageInflight.get(url)
  if (inflight) return inflight
  const task = (async () => {
    if (imageActive >= 10) await new Promise<void>(resolve => imageWaiters.push(resolve))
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
      // 解密是纯计算，放后台线程，不占主线程。
      const plain = runtime.Thread
        ? await runtime.Thread.runInBackground(() => decodeSiteImage(url, bytes))
        : decodeSiteImage(url, bytes)
      const base = cacheBase(url)
      if (!base || !runtime.FileManager) return null
      const path = `${base}.${sniffExt(plain)}`
      await ensureCacheDir()
      await runtime.FileManager.writeAsBytes(path, plain)
      const loaded = loadedFromPath(path)
      imageCache.set(url, loaded)
      return loaded
    } catch {
      return null
    } finally {
      imageActive--
      imageWaiters.shift()?.()
      imageInflight.delete(url)
    }
  })()
  imageInflight.set(url, task)
  return task
}

function ImagePlaceholder({ height, failed }: { height: number; failed?: boolean }) {
  return <ZStack frame={{ maxWidth: "infinity", height }}
    clipShape={{ type: "rect", cornerRadius: 8 }}>
    <Rectangle fill="secondarySystemBackground"
      frame={{ maxWidth: "infinity", height }} />
    {failed
      ? <Image systemName="photo" foregroundStyle="secondaryLabel" font="title3" />
      : null}
  </ZStack>
}

/** 懒加载图片：滑到眼前才下，本地有缓存首帧直接显示，显示走 filePath。 */
function RemoteImage({ url, height }: { url: string; height?: number }) {
  const initial = imageCache.get(url)
    ?? (() => { const path = cachedFilePath(url); return path ? loadedFromPath(path) : null })()
  const image = useObservable<LoadedImage | null>(initial)
  const failed = useObservable(false)
  useEffect(() => {
    if (image.value) return
    let alive = true
    const timer = setTimeout(() => {
      if (!alive) return
      void loadImage(url).then(loaded => {
        if (!alive) return
        if (loaded) image.setValue(loaded)
        else failed.setValue(true)
      })
    }, 60)
    return () => { alive = false; clearTimeout(timer) }
  }, [url])

  if (!image.value) return <ImagePlaceholder height={height ?? 240} failed={failed.value} />
  if (height) {
    return <Image key={image.value.path} filePath={image.value.path} resizable scaleToFill
      frame={{ maxWidth: "infinity", height }}
      clipShape={{ type: "rect", cornerRadius: 8 }} />
  }
  const ratio = image.value.height > 0 ? image.value.width / image.value.height : 0.75
  return <Image key={image.value.path} filePath={image.value.path} resizable
    aspectRatio={{ value: ratio, contentMode: "fit" }}
    frame={{ maxWidth: "infinity" }} />
}

function coverHeight(kind: Kind): number {
  return kind === "comic" || kind === "novel" ? 148 : 96
}

function Cover({ item, height }: { item: Item; height: number }) {
  if (!item.cover) return <ImagePlaceholder height={height} failed />
  return <RemoteImage url={item.cover} height={height} />
}

/** 内容卡片：按下整块变暗 + 轻微缩小，松手打开详情。 */
function Card({ item, showKind, onOpen }: {
  item: Item; showKind?: boolean; onOpen: (item: Item) => void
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
    <VStack alignment="leading" spacing={5} padding={6}
      frame={{ maxWidth: "infinity", alignment: "leading" }}
      background={pressed.value ? "rgba(120,120,128,0.25)" : "systemBackground"}
      clipShape={{ type: "rect", cornerRadius: 10 }}
      scaleEffect={pressed.value ? 0.96 : 1}
      opacity={pressed.value ? 0.75 : 1}
      animation={{ animation: easeOut(0.15), value: pressed.value }}>
      <Cover item={item} height={coverHeight(item.kind)} />
      <Text font="footnote" lineLimit={1} foregroundStyle="primary"
        frame={{ maxWidth: "infinity", alignment: "leading" }}>{item.title}</Text>
      {meta ? <Text font="caption" lineLimit={1} foregroundStyle="secondaryLabel"
        frame={{ maxWidth: "infinity", alignment: "leading" }}>{meta}</Text> : null}
    </VStack>
  </Button>
}

function Grid({ items, cols, showKind, onOpen }: {
  items: Item[]; cols: number; showKind?: boolean; onOpen: (item: Item) => void
}) {
  const columns = Array.from({ length: cols }, () => ({
    size: { type: "flexible" as const, min: 0, max: "infinity" as const },
  }))
  return <LazyVGrid columns={columns} alignment="leading" spacing={10}>
    {items.map(item =>
      <Card key={`${item.kind}/${item.id}`} item={item} showKind={showKind} onOpen={onOpen} />)}
  </LazyVGrid>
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
  const pressed = useObservable(false)
  if (!hasMore) {
    return <Text font="caption" foregroundStyle="secondaryLabel"
      frame={{ maxWidth: "infinity", alignment: "center" }} padding={{ vertical: 14 }}>
      已经到底了
    </Text>
  }
  return <Button buttonStyle="plain" disabled={loading} action={() => {
    pressed.setValue(true)
    setTimeout(() => pressed.setValue(false), 200)
    onLoad()
  }}>
    <HStack spacing={8} frame={{ maxWidth: "infinity", height: 44 }}
      background={pressed.value ? "rgba(120,120,128,0.25)" : "secondarySystemBackground"}
      clipShape={{ type: "rect", cornerRadius: 10 }}>
      <Spacer />
      {loading ? <ProgressView /> : null}
      <Text foregroundStyle={ACCENT}>{loading ? "正在加载…" : "加载更多"}</Text>
      <Spacer />
    </HStack>
  </Button>
}

async function openDetail(item: Item) {
  await Navigation.present({
    element: <DetailView initial={item} />,
    modalPresentationStyle: "fullScreen",
  })
}

function ListPage({ tab, active, epoch }: {
  tab: (typeof TABS)[number]; active: boolean; epoch: number
}) {
  const cached = pageCache.get(tab.key)
  const items = useObservable<Item[]>(cached?.items ?? [])
  const loading = useObservable(false)
  const error = useObservable("")
  const page = useObservable(cached?.page ?? 0)
  const total = useObservable(cached?.total ?? 1)
  const started = useRef(!!cached)
  const lastEpoch = useRef(epoch)

  async function load(nextPage: number, append: boolean) {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const path = nextPage <= 1 ? tab.path : `${tab.path}/page/${nextPage}`
      const html = await fetchHtml(path)
      const cards = parseCards(html, BASE)
        .filter(card => tab.key === "home" || card.kind === tab.key)
      total.setValue(parseTotalPages(html))
      page.setValue(nextPage)
      if (append) {
        const seen = new Set(items.value.map(item => `${item.kind}/${item.id}`))
        items.setValue([...items.value, ...cards.filter(card => !seen.has(`${card.kind}/${card.id}`))])
      } else {
        items.setValue(cards)
      }
      pageCache.set(tab.key, { items: items.value, page: page.value, total: total.value })
      if (!cards.length && !append) error.setValue("没有解析到内容，站点可能改版了")
    } catch (caught) {
      error.setValue(errorText(caught))
    } finally {
      loading.setValue(false)
    }
  }

  useEffect(() => {
    if (active && !started.current) {
      started.current = true
      void load(1, false)
    }
  }, [active])

  useEffect(() => {
    if (epoch !== lastEpoch.current) {
      lastEpoch.current = epoch
      if (started.current) void load(1, false)
    }
  }, [epoch])

  return <ScrollView scrollDismissesKeyboard="immediately"
    frame={{ maxWidth: "infinity", maxHeight: "infinity" }} background="systemBackground">
    <VStack alignment="leading" spacing={12} padding={12}>
      <StateView loading={loading.value} error={error.value}
        empty={!items.value.length} onRetry={() => void load(1, false)} />
      {items.value.length ? <>
        <Grid items={items.value} cols={tab.cols} onOpen={item => void openDetail(item)} />
        <LoadMore loading={loading.value} hasMore={page.value < total.value}
          onLoad={() => void load(page.value + 1, true)} />
      </> : null}
    </VStack>
  </ScrollView>
}

function HomePage({ active, epoch }: { active: boolean; epoch: number }) {
  const sections = useObservable<{ kind: Kind; items: Item[] }[]>(homeCache.sections)
  const loading = useObservable(false)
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
    background="systemBackground">
    <VStack alignment="leading" spacing={18} padding={12}>
      <StateView loading={loading.value} error={error.value}
        empty={!sections.value.length} onRetry={() => void load()} />
      {sections.value.map(section =>
        <VStack key={section.kind} alignment="leading" spacing={10}>
          <HStack spacing={6}>
            <Rectangle fill={ACCENT} frame={{ width: 4, height: 18 }}
              clipShape={{ type: "rect", cornerRadius: 2 }} />
            <Text font="headline">{KIND_LABEL[section.kind]}</Text>
            <Spacer />
          </HStack>
          <Grid items={section.items}
            cols={section.kind === "comic" || section.kind === "novel" ? 3 : 2}
            onOpen={item => void openDetail(item)} />
        </VStack>)}
    </VStack>
  </ScrollView>
}

function VideoBlock({ item, detail }: { item: Item; detail: Detail }) {
  const player = useMemo(() => (runtime.AVPlayer ? new runtime.AVPlayer() : null), [])
  useEffect(() => {
    if (detail.stream && player) player.setSource(detail.stream)
    return () => { try { player?.dispose() } catch { /* already gone */ } }
  }, [detail.stream])

  if (detail.stream && player) {
    return <VideoPlayer player={player} frame={{ maxWidth: "infinity", height: 220 }}
      background="black" clipShape={{ type: "rect", cornerRadius: 10 }} />
  }
  return <Button buttonStyle="plain" action={() => {
    const safari = (globalThis as { Safari?: { present(url: string): Promise<void> } }).Safari
    if (safari) void safari.present(`${BASE}${item.path}`)
  }}>
    <VStack frame={{ maxWidth: "infinity", height: 220 }} background="black"
      clipShape={{ type: "rect", cornerRadius: 10 }}>
      <VStack spacing={8}>
        <Image systemName="play.circle.fill" font="largeTitle" foregroundStyle="white" />
        <Text foregroundStyle="white">在原站播放</Text>
        <Text font="caption" foregroundStyle="rgba(255,255,255,0.75)">
          没探到直连流地址，点开用站内播放器看
        </Text>
      </VStack>
    </VStack>
  </Button>
}

function ReaderView({ item, chapters, chapter, onChapter }: {
  item: Item
  chapters: Chapter[]
  chapter: Chapter
  onChapter: (chapter: Chapter) => void
}) {
  const images = useObservable<string[]>([])
  const text = useObservable("")
  const loading = useObservable(false)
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

  useEffect(() => { void load() }, [chapter.path])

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
      {(images.value.length || text.value) ? <HStack spacing={10} padding={14}>
        <Button title="上一章" buttonStyle="bordered" disabled={!prev}
          frame={{ maxWidth: "infinity", height: 42 }}
          action={() => { if (prev) onChapter(prev) }} />
        <Button title="下一章" buttonStyle="borderedProminent" disabled={!next}
          frame={{ maxWidth: "infinity", height: 42 }}
          action={() => { if (next) onChapter(next) }} />
      </HStack> : null}
    </VStack>
  </ScrollView>
}

function DetailView({ initial }: { initial: Item }) {
  const dismiss = Navigation.useDismiss()
  const item = useObservable<Item>(initial)
  const detail = useObservable<Detail | null>(null)
  const loading = useObservable(false)
  const error = useObservable("")
  const chapter = useObservable<Chapter | null>(null)
  const range = useObservable(0)
  const pressedChapter = useObservable<string | null>(null)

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

  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle={isReader ? chapter.value!.label : KIND_LABEL[current.kind]}
      navigationBarTitleDisplayMode="inline"
      toolbar={{
        cancellationAction: <Button
          title={isReader ? "返回目录" : "关闭"}
          action={() => {
            if (isReader) {
              animate(() => chapter.setValue(null))
            } else {
              dismiss()
            }
          }} />,
      }}>
      {isReader && data
        ? <ReaderView key={chapter.value!.path} item={current} chapters={chapters}
            chapter={chapter.value!}
            onChapter={next => {
              animate(() => chapter.setValue(next))
            }} />
        : <ScrollView frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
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
                        {data.status
                          ? <Text font="caption" foregroundStyle={ACCENT}>{data.status}</Text>
                          : null}
                        {data.updated
                          ? <Text font="caption" foregroundStyle="secondaryLabel">
                              {`更新 ${data.updated}`}
                            </Text>
                          : null}
                        {chapters.length
                          ? <Text font="caption" foregroundStyle="secondaryLabel">
                              {`共 ${chapters.length} ${current.kind === "novel" ? "章" : "话"}`}
                            </Text>
                          : null}
                      </VStack>
                      <Spacer />
                    </HStack>
                  : <VStack alignment="leading" spacing={10}>
                      <VideoBlock item={current} detail={data} />
                      <Text font="headline">{data.title}</Text>
                      {data.updated
                        ? <Text font="caption" foregroundStyle="secondaryLabel">
                            {`更新 ${data.updated}`}
                          </Text>
                        : null}
                    </VStack>}

                {data.tags.length ? <Text font="caption" foregroundStyle="secondaryLabel">
                  {data.tags.join(" · ")}
                </Text> : null}

                {data.intro ? <VStack alignment="leading" spacing={6}>
                  <Text font="subheadline">作品简介</Text>
                  <Text font="subheadline" foregroundStyle="secondaryLabel">{data.intro}</Text>
                </VStack> : null}

                {chapters.length ? <VStack alignment="leading" spacing={10}>
                  <HStack>
                    <Text font="subheadline">
                      {`章节目录（共 ${chapters.length} ${current.kind === "novel" ? "章" : "话"}）`}
                    </Text>
                    <Spacer />
                    <Button title="开始阅读" buttonStyle="borderedProminent"
                      action={() => {
                        animate(() => chapter.setValue(chapters[0]))
                      }} />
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
                  <LazyVGrid columns={chapterColumns} alignment="leading" spacing={8}>
                    {visibleChapters.map(entry =>
                      <Button key={entry.n} buttonStyle="plain"
                        frame={{ maxWidth: "infinity" }} action={() => {
                        pressedChapter.setValue(entry.path)
                        setTimeout(() => {
                          pressedChapter.setValue(null)
                          animate(() => chapter.setValue(entry))
                        }, 120)
                      }}>
                        <Text font="caption" lineLimit={1} padding={{ vertical: 9 }}
                          frame={{ maxWidth: "infinity", alignment: "center" }}
                          background={pressedChapter.value === entry.path
                            ? "rgba(120,120,128,0.3)" : "secondarySystemBackground"}
                          clipShape={{ type: "rect", cornerRadius: 8 }}>
                          {entry.label}
                        </Text>
                      </Button>)}
                  </LazyVGrid>
                </VStack> : null}

                {data.recommend.length ? <VStack alignment="leading" spacing={10}>
                  <Text font="subheadline">热门推荐</Text>
                  <Grid items={data.recommend} cols={3} showKind
                    onOpen={next => {
                      item.setValue(next)
                      void load(next)
                    }} />
                </VStack> : null}
              </> : null}
            </VStack>
          </ScrollView>}
    </VStack>
  </NavigationStack>
}

function SearchView() {
  const dismiss = Navigation.useDismiss()
  const [keyword, setKeyword] = useState("")
  const kind = useObservable<Kind | "all">("all")
  const items = useObservable<Item[]>([])
  const loading = useObservable(false)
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
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <VStack alignment="leading" spacing={12}>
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
            <Grid items={items.value} cols={3} showKind
              onOpen={item => void openDetail(item)} />
            <LoadMore loading={loading.value} hasMore={page.value < total.value}
              onLoad={() => void search(searched.value, kind.value, page.value + 1)} />
          </> : null}
        </VStack>
      </ScrollView>
    </VStack>
  </NavigationStack>
}

function RootView() {
  const dismiss = Navigation.useDismiss()
  const selection = useObservable<TabKey>("home")
  const pressedTab = useObservable<TabKey | null>(null)
  const barWidth = useObservable(0)
  const epoch = useObservable(0)
  const notice = useObservable("")

  async function openSettings() {
    const choice = await Dialog.actionSheet({
      title: "设置",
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

  const activeTab = TABS.find(tab => tab.key === selection.value) ?? TABS[0]

  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle={activeTab.key === "home" ? "禁漫天堂 1.4.0" : activeTab.title}
      navigationBarTitleDisplayMode="inline"
      toolbar={{
        cancellationAction: <Button title="退出" action={() => dismiss()} />,
        primaryAction: <HStack spacing={16}>
          <Button accessibilityLabel="刷新" buttonStyle="plain"
            action={() => epoch.setValue(epoch.value + 1)}>
            <Image systemName="arrow.clockwise" />
          </Button>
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
      }}>
      {notice.value ? <Text font="caption" foregroundStyle="secondaryLabel"
        padding={{ horizontal: 12, vertical: 6 }}>{notice.value}</Text> : null}
      <VStack key={activeTab.key} spacing={0}
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
        transition={fadeTransition()}>
        {activeTab.key === "home"
          ? <HomePage active epoch={epoch.value} />
          : <ListPage tab={activeTab} active epoch={epoch.value} />}
      </VStack>

      <ZStack alignment="leading"
        frame={{ maxWidth: "infinity", height: 52 }}
        padding={{ horizontal: 14, vertical: 4 }}
        background={<GeometryReader>{proxy => {
          const width = proxy.size.width
          if (width > 0 && Math.abs(width - barWidth.value) > 1) {
            setTimeout(() => barWidth.setValue(width), 0)
          }
          return <Rectangle fill="clear" frame={{ width, height: 52 }} />
        }}</GeometryReader>}>
        <HStack spacing={0} frame={{ maxWidth: "infinity", height: 44 }}
          glassEffect="capsule">
          {TABS.map(tab => {
            const selected = selection.value === tab.key
            const pressed = pressedTab.value === tab.key
            return <Button key={tab.key} buttonStyle="plain"
              frame={{ maxWidth: "infinity", height: 44 }}
              action={() => {
                pressedTab.setValue(tab.key)
                setTimeout(() => pressedTab.setValue(null), 220)
                animate(() => selection.setValue(tab.key))
              }}>
              <VStack spacing={1} frame={{ maxWidth: "infinity", height: 44 }}
                scaleEffect={pressed ? 0.88 : 1}
                opacity={pressed ? 0.6 : 1}
                animation={{ animation: easeOut(0.15), value: pressed }}>
                <Image systemName={tab.icon} font="footnote" imageScale="small"
                  foregroundStyle={selected ? ACCENT : "secondaryLabel"} />
                <Text font={9} foregroundStyle={selected ? ACCENT : "secondaryLabel"}>
                  {tab.title}
                </Text>
              </VStack>
            </Button>
          })}
        </HStack>
        {barWidth.value > 0 ? <Rectangle fill={ACCENT} opacity={0.16}
          frame={{ width: (barWidth.value - 28) / TABS.length - 8, height: 36 }}
          clipShape="capsule"
          offset={{
            x: Math.max(0, TABS.findIndex(tab => tab.key === selection.value))
              * ((barWidth.value - 28) / TABS.length) + 4,
            y: 0,
          }}
          animation={{
            animation: easeOut(0.28),
            value: TABS.findIndex(tab => tab.key === selection.value),
          }} /> : null}
      </ZStack>
    </VStack>
  </NavigationStack>
}

function SearchView() {
  const dismiss = Navigation.useDismiss()
  const [keyword, setKeyword] = useState("")
  const kind = useObservable<Kind | "all">("all")
  const items = useObservable<Item[]>([])
  const loading = useObservable(false)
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
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <VStack alignment="leading" spacing={12}>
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
            <Grid items={items.value} cols={3} showKind
              onOpen={item => void openDetail(item)} />
            <LoadMore loading={loading.value} hasMore={page.value < total.value}
              onLoad={() => void search(searched.value, kind.value, page.value + 1)} />
          </> : null}
        </VStack>
      </ScrollView>
    </VStack>
  </NavigationStack>
}

function RootView() {
  const dismiss = Navigation.useDismiss()
  const selection = useObservable<TabKey>("home")
  const pressedTab = useObservable<TabKey | null>(null)
  const barWidth = useObservable(0)
  const epoch = useObservable(0)
  const notice = useObservable("")

  async function openSettings() {
    const choice = await Dialog.actionSheet({
      title: "设置",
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

  const activeTab = TABS.find(tab => tab.key === selection.value) ?? TABS[0]

  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle={activeTab.key === "home" ? "禁漫天堂 1.4.0" : activeTab.title}
      navigationBarTitleDisplayMode="inline"
      toolbar={{
        cancellationAction: <Button title="退出" action={() => dismiss()} />,
        primaryAction: <HStack spacing={16}>
          <Button accessibilityLabel="刷新" buttonStyle="plain"
            action={() => epoch.setValue(epoch.value + 1)}>
            <Image systemName="arrow.clockwise" />
          </Button>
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
      }}>
      {notice.value ? <Text font="caption" foregroundStyle="secondaryLabel"
        padding={{ horizontal: 12, vertical: 6 }}>{notice.value}</Text> : null}
      <VStack key={activeTab.key} spacing={0}
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
        transition={fadeTransition()}>
        {activeTab.key === "home"
          ? <HomePage active epoch={epoch.value} />
          : <ListPage tab={activeTab} active epoch={epoch.value} />}
      </VStack>

      <Rectangle fill="separator" frame={{ height: 0.5 }} />
      <GeometryReader frame={{ height: 46 }}>
        {proxy => {
          const itemWidth = proxy.size.width / TABS.length
          const selectedIndex = Math.max(0,
            TABS.findIndex(tab => tab.key === selection.value))
          return <ZStack alignment="topLeading"
            frame={{ width: proxy.size.width, height: 46 }}
            background="systemBackground">
            <Rectangle fill={ACCENT} opacity={0.14}
              frame={{ width: itemWidth - 12, height: 38 }}
              clipShape={{ type: "rect", cornerRadius: 12 }}
              offset={{ x: selectedIndex * itemWidth + 6, y: 4 }}
              animation={{ animation: easeOut(0.28), value: selectedIndex }} />
            <HStack spacing={0} padding={{ top: 4, bottom: 4 }}
              frame={{ width: proxy.size.width, height: 46 }}>
        {TABS.map(tab => {
          const selected = selection.value === tab.key
          const pressed = pressedTab.value === tab.key
          return <Button key={tab.key} buttonStyle="plain"
            frame={{ maxWidth: "infinity" }}
            action={() => {
              pressedTab.setValue(tab.key)
              setTimeout(() => pressedTab.setValue(null), 220)
              animate(() => selection.setValue(tab.key))
            }}>
            <VStack spacing={2} frame={{ maxWidth: "infinity", height: 38 }}
              scaleEffect={pressed ? 0.88 : 1}
              opacity={pressed ? 0.6 : 1}
              animation={{ animation: easeOut(0.15), value: pressed }}>
              <Image systemName={tab.icon} font="footnote" imageScale="small"
                foregroundStyle={selected ? ACCENT : "secondaryLabel"} />
              <Text font={10} foregroundStyle={selected ? ACCENT : "secondaryLabel"}>
                {tab.title}
              </Text>
            </VStack>
          </Button>
        })}
            </HStack>
          </ZStack>
        }}
      </GeometryReader>
    </VStack>
  </NavigationStack>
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
