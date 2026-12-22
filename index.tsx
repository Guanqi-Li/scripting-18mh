import {
  Animation, AVPlayer, Button, HStack, Image, LazyVGrid, Navigation,
  NavigationStack, ProgressView, Rectangle, Script, ScrollView,
  Spacer, Text, TextField, Transition, VideoPlayer, VStack, ZStack,
  useEffect, useMemo, useObservable, useRef, useState, withAnimation,
} from "scripting"
import {
  Chapter, Detail, Item, Kind, KIND_LABEL,
  parseCards, parseComicImages, parseDetail, parseHome, parseNovelText,
  parseTotalPages,
} from "./core"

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

async function fetchHtml(path: string): Promise<string> {
  const url = path.startsWith("http") ? path : `${BASE}${path}`
  const response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
      "Referer": `${BASE}/`,
      "Accept-Language": "zh-CN,zh;q=0.9",
    },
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

function coverHeight(kind: Kind): number {
  return kind === "comic" || kind === "novel" ? 148 : 96
}

function Cover({ item, height }: { item: Item; height: number }) {
  if (!item.cover) {
    return <ZStack frame={{ maxWidth: "infinity", height }}
      background="secondarySystemBackground" clipShape={{ type: "rect", cornerRadius: 8 }}>
      <Image systemName="photo" foregroundStyle="secondaryLabel" font="title3" />
    </ZStack>
  }
  return <Image imageUrl={item.cover} resizable scaleToFill
    frame={{ maxWidth: "infinity", height }}
    clipShape={{ type: "rect", cornerRadius: 8 }}
    placeholder={
      <ZStack frame={{ maxWidth: "infinity", height }} background="secondarySystemBackground">
        <ProgressView />
      </ZStack>
    } />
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
      animation={{ animation: Animation.easeOut(0.15), value: pressed.value }}>
      <Cover item={item} height={coverHeight(item.kind)} />
      <Text fontSize={13} lineLimit={2} foregroundStyle="primary"
        frame={{ maxWidth: "infinity", alignment: "leading" }}>{item.title}</Text>
      {meta ? <Text fontSize={11} lineLimit={1} foregroundStyle="secondaryLabel"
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
    return <Text fontSize={12} foregroundStyle="secondaryLabel"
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
      clipShape={{ type: "rect", cornerRadius: 10 }}
      scaleEffect={pressed.value ? 0.98 : 1}
      animation={{ animation: Animation.easeOut(0.15), value: pressed.value }}>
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
  const items = useObservable<Item[]>([])
  const loading = useObservable(false)
  const error = useObservable("")
  const page = useObservable(0)
  const total = useObservable(1)
  const started = useRef(false)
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
  const sections = useObservable<{ kind: Kind; items: Item[] }[]>([])
  const loading = useObservable(false)
  const error = useObservable("")
  const started = useRef(false)
  const lastEpoch = useRef(epoch)

  async function load() {
    if (loading.value) return
    loading.setValue(true)
    error.setValue("")
    try {
      const html = await fetchHtml("/")
      sections.setValue(parseHome(html, BASE))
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
            <Text fontSize={17} fontWeight="bold">{KIND_LABEL[section.kind]}</Text>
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
  const player = useMemo(() => new AVPlayer(), [])
  useEffect(() => {
    if (detail.stream) player.setSource(detail.stream)
    return () => { try { player.dispose() } catch { /* already gone */ } }
  }, [detail.stream])

  if (detail.stream) {
    return <VideoPlayer player={player} frame={{ maxWidth: "infinity", height: 220 }}
      background="black" clipShape={{ type: "rect", cornerRadius: 10 }} />
  }
  return <Button buttonStyle="plain" action={() => {
    const safari = (globalThis as { Safari?: { present(url: string): Promise<void> } }).Safari
    if (safari) void safari.present(`${BASE}${item.path}`)
  }}>
    <ZStack frame={{ maxWidth: "infinity", height: 220 }} background="black"
      clipShape={{ type: "rect", cornerRadius: 10 }}>
      {detail.cover
        ? <Image imageUrl={detail.cover} resizable scaleToFill
            frame={{ maxWidth: "infinity", height: 220 }} opacity={0.55} />
        : null}
      <VStack spacing={8}>
        <Image systemName="play.circle.fill" font="largeTitle" foregroundStyle="white" />
        <Text foregroundStyle="white">在原站播放</Text>
        <Text fontSize={11} foregroundStyle="rgba(255,255,255,0.75)">
          没探到直连流地址，点开用站内播放器看
        </Text>
      </VStack>
    </ZStack>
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
        <Image key={url} imageUrl={url} resizable scaleToFit
          frame={{ maxWidth: "infinity" }}
          placeholder={
            <ZStack frame={{ maxWidth: "infinity", height: 240 }}
              background="secondarySystemBackground">
              <ProgressView />
            </ZStack>
          } />)}
      {text.value
        ? <Text fontSize={17} frame={{ maxWidth: "infinity", alignment: "leading" }}>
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
    chapter.setValue(null)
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
              void withAnimation(Animation.easeOut(0.25), () => chapter.setValue(null))
            } else {
              dismiss()
            }
          }} />,
      }}>
      {isReader && data
        ? <ReaderView key={chapter.value!.path} item={current} chapters={chapters}
            chapter={chapter.value!}
            onChapter={next => {
              void withAnimation(Animation.easeOut(0.25), () => chapter.setValue(next))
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
                        <Text fontSize={18} fontWeight="bold">{data.title}</Text>
                        {data.status
                          ? <Text fontSize={12} foregroundStyle={ACCENT}>{data.status}</Text>
                          : null}
                        {data.updated
                          ? <Text fontSize={12} foregroundStyle="secondaryLabel">
                              {`更新 ${data.updated}`}
                            </Text>
                          : null}
                        {chapters.length
                          ? <Text fontSize={12} foregroundStyle="secondaryLabel">
                              {`共 ${chapters.length} ${current.kind === "novel" ? "章" : "话"}`}
                            </Text>
                          : null}
                      </VStack>
                      <Spacer />
                    </HStack>
                  : <VStack alignment="leading" spacing={10}>
                      <VideoBlock item={current} detail={data} />
                      <Text fontSize={18} fontWeight="bold">{data.title}</Text>
                      {data.updated
                        ? <Text fontSize={12} foregroundStyle="secondaryLabel">
                            {`更新 ${data.updated}`}
                          </Text>
                        : null}
                    </VStack>}

                {data.tags.length ? <Text fontSize={12} foregroundStyle="secondaryLabel">
                  {data.tags.join(" · ")}
                </Text> : null}

                {data.intro ? <VStack alignment="leading" spacing={6}>
                  <Text fontSize={15} fontWeight="bold">作品简介</Text>
                  <Text fontSize={14} foregroundStyle="secondaryLabel">{data.intro}</Text>
                </VStack> : null}

                {chapters.length ? <VStack alignment="leading" spacing={10}>
                  <HStack>
                    <Text fontSize={15} fontWeight="bold">
                      {`章节目录（共 ${chapters.length} ${current.kind === "novel" ? "章" : "话"}）`}
                    </Text>
                    <Spacer />
                    <Button title="开始阅读" buttonStyle="borderedProminent"
                      action={() => {
                        void withAnimation(Animation.easeOut(0.25),
                          () => chapter.setValue(chapters[0]))
                      }} />
                  </HStack>
                  {ranges > 1 ? <ScrollView axes="horizontal" scrollIndicator="hidden">
                    <HStack spacing={8}>
                      {Array.from({ length: ranges }, (_, index) =>
                        <Button key={index} buttonStyle="plain" action={() => {
                          void withAnimation(Animation.easeOut(0.2),
                            () => range.setValue(index))
                        }}>
                          <Text fontSize={12} padding={{ horizontal: 10, vertical: 6 }}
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
                      <Button key={entry.n} buttonStyle="plain" action={() => {
                        pressedChapter.setValue(entry.path)
                        setTimeout(() => {
                          pressedChapter.setValue(null)
                          void withAnimation(Animation.easeOut(0.25),
                            () => chapter.setValue(entry))
                        }, 120)
                      }}>
                        <Text fontSize={12} lineLimit={1} padding={{ vertical: 9 }}
                          frame={{ maxWidth: "infinity", alignment: "center" }}
                          background={pressedChapter.value === entry.path
                            ? "rgba(120,120,128,0.3)" : "secondarySystemBackground"}
                          clipShape={{ type: "rect", cornerRadius: 8 }}
                          scaleEffect={pressedChapter.value === entry.path ? 0.95 : 1}
                          animation={{
                            animation: Animation.easeOut(0.15),
                            value: pressedChapter.value,
                          }}>
                          {entry.label}
                        </Text>
                      </Button>)}
                  </LazyVGrid>
                </VStack> : null}

                {data.recommend.length ? <VStack alignment="leading" spacing={10}>
                  <Text fontSize={15} fontWeight="bold">热门推荐</Text>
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

      <ScrollView axes="horizontal" scrollIndicator="hidden" frame={{ height: 34 }}>
        <HStack spacing={8}>
          {chips.map(chip =>
            <Button key={chip.key} buttonStyle="plain" action={() => {
              void withAnimation(Animation.easeOut(0.2), () => kind.setValue(chip.key))
              if (searched.value) void search(searched.value, chip.key, 1)
            }}>
              <Text fontSize={13} padding={{ horizontal: 14, vertical: 7 }}
                foregroundStyle={kind.value === chip.key ? "white" : "primary"}
                background={kind.value === chip.key ? ACCENT : "secondarySystemBackground"}
                clipShape={{ type: "rect", cornerRadius: 14 }}
                animation={{ animation: Animation.easeOut(0.2), value: kind.value }}>
                {chip.title}
              </Text>
            </Button>)}
        </HStack>
      </ScrollView>

      <ScrollView scrollDismissesKeyboard="immediately"
        frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        <VStack alignment="leading" spacing={12}>
          {!searched.value && history.value.length ? <VStack alignment="leading" spacing={8}>
            <Text fontSize={14} fontWeight="bold">历史记录</Text>
            <HStack spacing={8}>
              {history.value.slice(0, 5).map(word =>
                <Button key={word} buttonStyle="plain" action={() => {
                  setKeyword(word)
                  void search(word, kind.value, 1)
                }}>
                  <Text fontSize={12} padding={{ horizontal: 10, vertical: 6 }}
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
  const visited = useObservable<TabKey[]>(["home"])
  const pressedTab = useObservable<TabKey | null>(null)
  const epoch = useObservable(0)
  const toastPresented = useObservable(false)
  const toastMessage = useObservable("")

  function toast(message: string) {
    toastMessage.setValue(message)
    toastPresented.setValue(true)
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
      toast("域名格式不对，没有保存")
      return
    }
    BASE = clean
    try { Storage.set(BASE_KEY, clean) } catch { /* still applies this run */ }
    epoch.setValue(epoch.value + 1)
    toast("域名已保存，正在重新加载")
  }

  const activeTab = TABS.find(tab => tab.key === selection.value) ?? TABS[0]

  return <NavigationStack>
    <VStack spacing={0} frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
      background="systemBackground" navigationContainerBackground="systemBackground"
      navigationTitle={activeTab.key === "home" ? "禁漫天堂" : activeTab.title}
      navigationBarTitleDisplayMode="inline"
      toast={{ isPresented: toastPresented, message: toastMessage.value, duration: 3, position: "top" }}
      toolbar={{
        cancellationAction: <Button title="退出" action={() => dismiss()} />,
        primaryAction: <HStack spacing={16}>
          <Button accessibilityLabel="刷新" buttonStyle="plain"
            action={() => epoch.setValue(epoch.value + 1)}>
            <Image systemName="arrow.clockwise" />
          </Button>
          <Button accessibilityLabel="站点域名" buttonStyle="plain"
            action={() => void editBase()}>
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
      <ZStack frame={{ maxWidth: "infinity", maxHeight: "infinity" }}>
        {TABS.filter(tab => visited.value.includes(tab.key)).map(tab =>
          <VStack key={tab.key} spacing={0}
            frame={{ maxWidth: "infinity", maxHeight: "infinity" }}
            opacity={selection.value === tab.key ? 1 : 0}
            disabled={selection.value !== tab.key}
            animation={{ animation: Animation.easeOut(0.22), value: selection.value }}
            transition={Transition.opacity()}>
            {tab.key === "home"
              ? <HomePage active={selection.value === tab.key} epoch={epoch.value} />
              : <ListPage tab={tab} active={selection.value === tab.key} epoch={epoch.value} />}
          </VStack>)}
      </ZStack>

      <Rectangle fill="separator" frame={{ height: 0.5 }} />
      <HStack spacing={0} padding={{ top: 6, bottom: 8 }} background="systemBackground">
        {TABS.map(tab => {
          const selected = selection.value === tab.key
          const pressed = pressedTab.value === tab.key
          return <Button key={tab.key} buttonStyle="plain"
            frame={{ maxWidth: "infinity" }}
            action={() => {
              pressedTab.setValue(tab.key)
              setTimeout(() => pressedTab.setValue(null), 220)
              if (!visited.value.includes(tab.key)) {
                visited.setValue([...visited.value, tab.key])
              }
              void withAnimation(Animation.easeOut(0.22),
                () => selection.setValue(tab.key))
            }}>
            <VStack spacing={3} frame={{ maxWidth: "infinity", height: 46 }}
              scaleEffect={pressed ? 0.88 : 1}
              opacity={pressed ? 0.6 : 1}
              animation={{ animation: Animation.easeOut(0.15), value: pressed }}>
              <Image systemName={tab.icon} fontSize={20}
                foregroundStyle={selected ? ACCENT : "secondaryLabel"} />
              <Text fontSize={11} foregroundStyle={selected ? ACCENT : "secondaryLabel"}>
                {tab.title}
              </Text>
            </VStack>
          </Button>
        })}
      </HStack>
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
