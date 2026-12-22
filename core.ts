// 18mh.net 页面解析。只提取内容本身的链接（/detail/、章节、阅读图），
// 广告横幅、弹窗、外链推广因为不带这些链接结构，天然不会被带进来。

export type Kind = "comic" | "novel" | "cartoon" | "drama" | "mv"

export type Item = {
  kind: Kind
  id: string
  title: string
  cover: string
  badge: string
  meta: string
  path: string
}

export type Chapter = { n: number; label: string; path: string }

export type Detail = {
  title: string
  cover: string
  intro: string
  status: string
  updated: string
  author: string
  tags: string[]
  chapters: Chapter[]
  stream: string
  playScript: string
  episodes: { n: number; id: string; path: string }[]
  recommend: Item[]
  notFound: boolean
}

export const KIND_LABEL: Record<Kind, string> = {
  comic: "漫画", cartoon: "动漫", drama: "短剧", novel: "小说", mv: "视频",
}

export function decodeEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
}

export function stripTags(html: string): string {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h\d|span|a)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
}

export function absolute(url: string, base: string): string {
  const clean = decodeEntities(url).trim().replace(/\\\//g, "/")
  if (!clean) return ""
  if (/^https?:\/\//i.test(clean)) return clean
  if (clean.startsWith("//")) return `https:${clean}`
  return `${base.replace(/\/$/, "")}/${clean.replace(/^\//, "")}`
}

function attr(tag: string, name: string): string {
  const match = tag.match(new RegExp(`${name}\\s*=\\s*["']([^"']*)["']`, "i"))
  return match ? decodeEntities(match[1]).trim() : ""
}

function isJunkImage(url: string): boolean {
  return !url || /loading|logo|mascot|avatar|icon|qrcode|banner|static\/frontend/i.test(url)
}

function imageFromChunk(chunk: string, base: string): { cover: string; alt: string } {
  const tags = chunk.match(/<img\b[^>]*>/gi) ?? []
  for (const tag of tags) {
    // 真实地址可能藏在任意 data-* 属性里（站点懒加载后转 blob），
    // 所以扫 img 的全部属性值，挑第一个像图片地址且不是占位图的。
    const values = [...tag.matchAll(/[\w-]+\s*=\s*["']([^"']*)["']/g)]
      .map(match => decodeEntities(match[1]).trim())
    const cover = values.find(url =>
      !isJunkImage(url) &&
      (/^https?:\/\//i.test(url) || url.startsWith("//") || url.startsWith("/")) &&
      /\.(jpe?g|png|webp|gif|avif|bnc)(\?|$)/i.test(url))
    if (cover) return { cover: absolute(cover, base), alt: attr(tag, "alt") }
  }
  const styled = chunk.match(/url\(\s*["']?([^"')]+)["']?\s*\)/i)
  if (styled && !isJunkImage(styled[1])) {
    return { cover: absolute(styled[1], base), alt: "" }
  }
  return { cover: "", alt: "" }
}

const BADGE = /^(连载中|已完结|完结|更新中)$|^\d{1,2}:\d{2}(:\d{2})?$|^第\s*\d+\s*[集话章]$|^更新至第\s*\d+\s*[集话章]$/
const NOISE = /^[\d.,]+[MKmk万]?$|^\d+\s*(小时|分钟|天|周|个月|年)前$|^(喜欢|观看|收藏|分享|评论|评分|广告|热门|最新|全部)$/

function pickTitle(candidates: string[]): string {
  const usable = candidates
    .map(text => text.replace(/\s+/g, " ").trim())
    .filter(text => text.length >= 2 && !BADGE.test(text) && !NOISE.test(text) && !text.includes("广告"))
  usable.sort((a, b) => b.length - a.length)
  return usable[0] ?? ""
}

/** 从列表/首页/搜索页 HTML 里提取内容卡片，按出现顺序去重。 */
export function parseCards(html: string, base: string): Item[] {
  const anchorRe = /<a\b[^>]*href=["']([^"']*?\/(comic|novel|mv|cartoon|drama)\/detail\/(\d+)[^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi
  const matches = [...html.matchAll(anchorRe)]
  const order: string[] = []
  const byKey = new Map<string, Item & { titles: string[]; metas: string[]; cardTitle: string; cardMeta: string }>()

  matches.forEach((match, index) => {
    const [, href, kindRaw, id, inner] = match
    const kind = kindRaw as Kind
    const key = `${kind}/${id}`
    const start = match.index ?? 0
    // 卡片信息（封面、标题、标签）散布在指向同一详情的几个链接周围，
    // 取到下一个不同条目链接之前的一段作为这一张卡片的范围。
    let end = Math.min(html.length, start + 3000)
    for (let next = index + 1; next < matches.length; next++) {
      const nextKey = `${matches[next][2]}/${matches[next][3]}`
      if (nextKey !== key) {
        end = Math.min(end, matches[next].index ?? end)
        break
      }
    }
    const chunk = html.slice(start, end)
    let item = byKey.get(key)
    if (!item) {
      item = {
        kind, id, title: "", cover: "", badge: "", meta: "",
        path: `/${kind}/detail/${id}`, titles: [], metas: [], cardTitle: "", cardMeta: "",
      }
      byKey.set(key, item)
      order.push(key)
    }
    // 原站卡片结构：jm-card__title 是作品名，jm-card__badge 是状态，
    // jm-card__cat 是作者|分类。优先按结构取，取不到再走下面的猜测。
    const titleBlock = chunk.match(/jm-(?:card|rrow)__title[^>]*>([\s\S]*?)<\/(?:h3|span)>/i)
    if (titleBlock && !item.cardTitle) {
      item.cardTitle = stripTags(titleBlock[1]).replace(/\s+/g, " ").trim()
    }
    const badgeBlock = chunk.match(/jm-card__badge[^>]*>([\s\S]*?)<\/span>/i)
    if (badgeBlock && !item.badge) {
      item.badge = stripTags(badgeBlock[1]).replace(/\s+/g, " ").trim()
    }
    const catBlock = chunk.match(/jm-card__cat[^>]*>([\s\S]*?)<\/div>/i)
    if (catBlock && !item.cardMeta) {
      item.cardMeta = stripTags(catBlock[1]).split("\n").join(" · ")
        .replace(/\s*·\s*\|\s*/g, " · ").replace(/^·\s*|\s*·$/g, "").trim()
    }
    const { cover, alt } = imageFromChunk(chunk, base)
    if (cover && !item.cover) item.cover = cover
    if (alt) item.titles.push(alt)
    const titleAttr = attr(match[0].slice(0, match[0].indexOf(">") + 1), "title")
    if (titleAttr) item.titles.push(titleAttr)
    for (const line of stripTags(chunk).split("\n")) {
      if (BADGE.test(line)) {
        if (!item.badge) item.badge = line
      } else if (line.length >= 2 && line.length <= 60 && !NOISE.test(line)) {
        item.titles.push(line)
        if (line.length <= 12) item.metas.push(line)
      }
    }
    void href
    void inner
  })

  return order
    .map(key => byKey.get(key)!)
    .map(item => {
      const title = item.cardTitle || pickTitle(item.titles)
      const meta = item.cardMeta || [...new Set(item.metas)]
        .filter(line => line !== title && !title.includes(line))
        .slice(0, 3)
        .join(" · ")
      return {
        kind: item.kind, id: item.id, title: title || `${KIND_LABEL[item.kind]} ${item.id}`,
        cover: item.cover, badge: item.badge, meta, path: item.path,
      }
    })
    .filter(item => item.title && !item.title.includes("广告"))
}

/** 首页按网站顺序分区块：漫画 → 小说 → 视频（动漫/短剧有则随后）。 */
export function parseHome(html: string, base: string): { kind: Kind; items: Item[] }[] {
  const cards = parseCards(html, base)
  const order: Kind[] = ["comic", "novel", "mv", "cartoon", "drama"]
  return order
    .map(kind => ({ kind, items: cards.filter(card => card.kind === kind).slice(0, 12) }))
    .filter(section => section.items.length > 0)
}

export function parseTotalPages(html: string): number {
  let total = 1
  for (const match of html.matchAll(/\/page\/(\d+)/g)) {
    total = Math.max(total, Number(match[1]))
  }
  return total
}

function metaContent(html: string, property: string): string {
  const tag = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${property}["'][^>]*>`, "i"))?.[0]
  return tag ? attr(tag, "content") : ""
}

export function parseDetail(html: string, base: string, self: Item): Detail {
  const notFound = /页面不存在|404/.test(stripTags(html.slice(0, 4000)))
  const h1 = stripTags(html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i)?.[1] ?? "")
  const ogTitle = metaContent(html, "og:title").split("|")[0].trim()
  const title = h1 || ogTitle || self.title
  const cover = absolute(metaContent(html, "og:image"), base) || self.cover

  let intro = ""
  const introIndex = html.indexOf("作品简介")
  if (introIndex >= 0) {
    const rest = html.slice(introIndex + 4, introIndex + 6000)
    const cut = rest.search(/展开|开始阅读|评论评分|章节目录|评论区|相关推荐|热门推荐|目录/)
    intro = stripTags(cut > 0 ? rest.slice(0, cut) : rest)
      .replace(/^[:：\s]+/, "")
      .slice(0, 800)
  }
  if (!intro) intro = metaContent(html, "description").slice(0, 800)

  const text = stripTags(html.slice(0, 20000))
  const status = text.match(/连载中|已完结/)?.[0] ?? self.badge
  const updated = text.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? ""

  const tags: string[] = []
  for (const match of html.matchAll(/<a\b[^>]*href=["'][^"']*\/tag\/[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const tag = stripTags(match[1]).trim()
    if (tag && tag.length <= 16 && !tags.includes(tag)) tags.push(tag)
    if (tags.length >= 12) break
  }

  // 目录链接文字有两行：小说第一行已是完整章节名，第二行是变体重复，只取第一行；
  // 漫画第一行只有「第X话」，第二行才是章节名，两行拼起来
  const chapterLabel = (lines: string[], n: number, kind: string) => {
    if (!lines.length) return kind === "novel" ? `第 ${n} 章` : `第 ${n} 话`
    if (/^第.+[章话回]/.test(lines[0]) && lines[0].length > 8) return lines[0]
    return lines.slice(0, 2).join(" ")
  }
  const chapters: Chapter[] = []
  const seen = new Set<number>()
  const chapterRe = self.kind === "novel"
    ? /<a\b[^>]*href=["']([^"']*\/novel_chapter\/\d+\/(\d+)\.html)["'][^>]*>([\s\S]*?)<\/a>/gi
    : /<a\b[^>]*href=["']([^"']*\/comic\/chapter\/\d+\/(\d+))["'][^>]*>([\s\S]*?)<\/a>/gi
  for (const match of html.matchAll(chapterRe)) {
    const n = Number(match[2])
    if (seen.has(n)) {
      const existing = chapters.find(chapter => chapter.n === n)
      const lines = stripTags(match[3]).split("\n").map(line => line.trim())
        .filter(line => line && !/^\d{4}-\d{2}-\d{2}$/.test(line))
      if (existing && !/^第/.test(existing.label) && lines.length) {
        existing.label = chapterLabel(lines, n, self.kind)
      }
      continue
    }
    seen.add(n)
    const lines = stripTags(match[3]).split("\n").map(line => line.trim())
      .filter(line => line && !/^\d{4}-\d{2}-\d{2}$/.test(line))
    const label = chapterLabel(lines, n, self.kind)
    chapters.push({ n, label, path: absolute(match[1], base).replace(base, "") })
  }
  chapters.sort((a, b) => a.n - b.n)

  const streamMatch = html
    .replace(/\\\//g, "/")
    .match(/https?:\/\/[^\s"'<>]+\.(?:m3u8|mp4)(?:\?[^\s"'<>]*)?/i)
  const stream = streamMatch ? decodeEntities(streamMatch[0]) : ""
  // 视频播放地址藏在混淆脚本里：解包后是 /videos/detail_play.js?id=..&img=..&u=..
  let playScript = ""
  for (const packed of html.matchAll(/eval\(function\(p,a,c,k,e,d\)[\s\S]*?\.split\('\|'\)[^)]*\)\)/g)) {
    const code = unpackPacked(packed[0])
    const found = code.match(/\/videos\/detail_play\.js\?[^"']+/)
    if (found) {
      playScript = decodeEntities(found[0])
      // u 参数是拼接的：&u=" + encodeURIComponent("token") + "&t=" + 时间窗
      const uToken = code.match(/encodeURIComponent\("([^"]+)"\)/)?.[1]
      if (uToken && playScript.endsWith("u=")) {
        playScript += `${encodeURIComponent(uToken)}&t=${Math.floor(Date.now() / 1800000)}`
      }
      break
    }
  }

  // 短剧/动漫选集：每一集是独立详情页，链接文字「第N集」
  const episodes: { n: number; id: string; path: string }[] = []
  if (self.kind === "drama" || self.kind === "cartoon" || self.kind === "mv") {
    const seenEp = new Set<number>()
    for (const match of html.matchAll(
      /<a\b[^>]*href=["']([^"']*\/(?:drama|cartoon|mv)\/detail\/(\d+))["'][^>]*>([\s\S]*?)<\/a>/gi)) {
      const label = stripTags(match[3]).replace(/\s+/g, "")
      const ep = label.match(/^第(\d+)集/)
      if (!ep) continue
      const n = Number(ep[1])
      if (seenEp.has(n)) continue
      seenEp.add(n)
      episodes.push({ n, id: match[2], path: absolute(match[1], base).replace(base, "") })
    }
    episodes.sort((a, b) => a.n - b.n)
  }

  const recommend = parseCards(html, base)
    .filter(card => !(card.kind === self.kind && card.id === self.id))
    .slice(0, 9)

  const author = html.match(/"author"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"/)?.[1]?.trim() ?? ""
  return { title, cover, intro, status, updated, author, tags, chapters, stream, playScript, episodes, recommend, notFound }
}

/** 漫画阅读页：竖向连续图片，过滤站内静态图与广告图。 */
export function parseComicImages(html: string, base: string): string[] {
  const images: string[] = []
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const candidates = ["data-src", "data-original", "data-lazy-src", "src"]
      .map(name => attr(tag, name))
      .filter(Boolean)
    const url = candidates.find(candidate =>
      !isJunkImage(candidate) && /\.(jpe?g|png|webp|gif)(\?|$)/i.test(candidate))
    if (!url) continue
    const full = absolute(url, base)
    if (!images.includes(full)) images.push(full)
  }
  return images
}

/** 小说阅读页：正文段落，过滤导航与推广文字。 */
export function parseNovelText(html: string): string {
  const paragraphs: string[] = []
  for (const match of html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const line = stripTags(match[1]).replace(/\n+/g, " ").trim()
    if (line.length < 2) continue
    if (/广告|上一章|下一章|返回目录|禁漫天堂|添加到主屏幕|APP下载|精彩内容|收藏追更|暂无数据|加载中|只有您本人可以看到|成人二次元|永久地址|域名被墙/.test(line)) continue
    if (/^(浏览|我的|更多|首页|漫画|动漫|短剧|小说|视频|搜索)$/.test(line)) continue
    paragraphs.push(line)
  }
  if (paragraphs.length) return paragraphs.join("\n\n")
  return stripTags(html).slice(0, 20000)
}

export type FilterOption = { label: string; href?: string; key?: string; value?: string }
export type FilterRow = { name: string; label: string; options: FilterOption[] }

/** 解析列表页顶部筛选框（分类/标签/状态/字数/排序等，行数随栏目不同）。 */
export function parseFilters(html: string): FilterRow[] {
  const start = html.indexOf("data-filter-bar")
  if (start < 0) return []
  let seg = html.slice(start, start + 30000)
  const sumAt = seg.indexOf("jm-filter__sum")
  if (sumAt >= 0) seg = seg.slice(0, sumAt)
  const rows: FilterRow[] = []
  const parts = seg.split('data-filter-row="').slice(1)
  for (const part of parts) {
    const name = part.split('"')[0]
    const chunk = part.slice(0, 6000)
    const options: FilterOption[] = []
    const re = /<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|data-filter-key="([^"]+)" data-filter-value="([^"]*)"[^>]*>([^<]+)/g
    let m: RegExpExecArray | null
    while ((m = re.exec(chunk))) {
      if (m[1]) {
        const label = stripTags(m[2]).trim()
        if (!label || label.length > 12 || m[1].includes("/detail/") || m[1].endsWith("/tags")) continue
        if (options.some(o => o.label === label)) continue
        options.push({ label, href: m[1] })
      } else {
        const label = m[5].trim()
        if (!label || options.some(o => o.label === label)) continue
        options.push({ label, key: m[3], value: m[4] })
      }
    }
    if (options.length > 1) {
      const labelMap: Record<string, string> = {
        category: "分类", tag: "标签", status: "状态", length: "字数", sort: "排序",
        duration: "时长", subtitle: "字幕",
      }
      rows.push({ name, label: labelMap[name] ?? name, options: options.slice(0, 30) })
    }
    if (name === "sort") break
  }
  return rows
}

export type TagOption = { label: string; href: string; count: string }
export type TagGroup = { title: string; tags: TagOption[] }

/** 解析标签页：热门标签 / 其他标签两组，带数量。 */
export function parseTagGroups(html: string, kind: string): TagGroup[] {
  const groups: TagGroup[] = []
  const titles = ["热门标签", "其他标签"]
  for (let i = 0; i < titles.length; i++) {
    const start = html.indexOf(titles[i])
    if (start < 0) continue
    const end = i + 1 < titles.length ? html.indexOf(titles[i + 1], start) : html.length
    const seg = html.slice(start, end > start ? end : html.length)
    const tags: TagOption[] = []
    const re = new RegExp(`href="(/` + kind + `/tag/[^"]+)"[^>]*>([\\s\\S]*?)</a>`, "g")
    let m: RegExpExecArray | null
    while ((m = re.exec(seg))) {
      const text = stripTags(m[2]).replace(/\s+/g, " ").trim()
      const parts = text.split(" ").filter(Boolean)
      const label = parts.find(part => !/^\d+$/.test(part) && !/^[\d,]+$/.test(part)) ?? ""
      const count = parts.find(part => /^[\d,]+$/.test(part)) ?? ""
      if (label && !tags.some(tag => tag.href === m![1])) tags.push({ label, href: m[1], count })
    }
    if (tags.length) groups.push({ title: titles[i], tags })
  }
  return groups
}

/** 解 Dean Edwards packer 混淆（站点播放器脚本用），不执行代码，只做词表替换。 */
export function unpackPacked(source: string): string {
  const match = source.match(/\('((?:[^'\\]|\\.)*)',(\d+),(\d+),'((?:[^'\\]|\\.)*)'\.split\('\|'\)/)
  if (!match) return ""
  const unescape = (text: string) => text
    .replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  let payload = unescape(match[1])
  const radix = Number(match[2])
  let count = Number(match[3])
  const words = unescape(match[4]).split("|")
  const encode = (n: number): string =>
    (n < radix ? "" : encode(Math.floor(n / radix))) +
    ((n %= radix) > 35 ? String.fromCharCode(n + 29) : n.toString(36))
  while (count--) {
    if (words[count]) {
      payload = payload.replace(new RegExp(`\\b${encode(count)}\\b`, "g"), words[count])
    }
  }
  return payload
}

/** detail_play.js 解包后取 data-url（/media/m3u8?url=... 播放列表地址）。 */
export function parsePlayUrl(js: string): string {
  const code = unpackPacked(js)
  const match = code.match(/setAttribute\('data-url',\s*"([^"]+)"/)
    ?? code.match(/'data-url',\s*"([^"]+)"/)
  return match ? decodeEntities(match[1]) : ""
}
