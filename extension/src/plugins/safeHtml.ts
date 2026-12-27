export const MAX_HTML_INPUT_LENGTH = 256 * 1024
export const MAX_SANITIZED_NODES = 2000
export const MAX_SANITIZED_VISITS = 8000
const MAX_DEPTH = 32
const MAX_ANSWER_SEGMENTS = 200
const ANSWER_SEPARATOR = "##%_YZPRLFH_%##"
export const TRUNCATION_NOTICE = "…（内容过长已截断）"

type Field = "rich" | "stdAnswer" | "notice"
interface SanitizeBudget {
    nodes: number
    visits: number
    truncated: boolean
}

const DROP_CONTAINERS = new Set(
    (
        "script style iframe frameset object applet noscript template svg math head title " +
        "form button select option textarea audio video canvas xmp noembed noframes"
    ).split(" ")
)
const DROP = new Set([...DROP_CONTAINERS, "frame", "embed", "meta", "link", "base", "input", "source", "track"])
const FORMAT = new Set(
    (
        "p div span br hr strong b em i u s del ins sub sup code pre blockquote mark small big center " +
        "h1 h2 h3 h4 h5 h6 ul ol li table thead tbody tfoot tr th td caption"
    ).split(" ")
)

// Mixed fields have no format flag. Select a mode once per segment, never reinterpret individual attributes.
// Inline images/breaks lack end tags. Blocked containers must also go through the parser even when unclosed.
const INLINE_MARKUP = new RegExp("<(?:img|br|hr|" + [...DROP_CONTAINERS].join("|") + ")(?=[\\s/>])", "i")
function isHtml(raw: string, field: Field): boolean {
    if (!raw.includes("<")) return raw.includes("&")
    return field === "rich" || /^\s*</.test(raw) || raw.includes("</") || raw.includes("<!") || INLINE_MARKUP.test(raw)
}

function trimSpaces(raw: string): string {
    return raw.replace(/^ +| +$/g, "")
}

function httpUrl(raw: string): URL | null {
    const trimmed = trimSpaces(raw)
    if (!/^https?:\/\/[^/?#]/i.test(trimmed) || trimmed.includes("\\")) return null
    for (let i = 0; i < trimmed.length; i++) {
        const code = trimmed.charCodeAt(i)
        if (code < 32 || code === 127) return null
    }
    try {
        const url = new URL(trimmed)
        return url.username || url.password ? null : url
    } catch {
        return null
    }
}

export function sanitizeImageUrl(raw: string | null): string | null {
    if (!raw) return null
    const trimmed = trimSpaces(raw)
    if (/^data:/i.test(trimmed)) {
        const compact = trimmed.replace(/\s+/g, "")
        return compact.length <= 200 * 1024 &&
            /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,[a-z0-9+/]+={0,2}$/i.test(compact)
            ? compact
            : null
    }
    const candidate = trimmed.startsWith("//") ? `https:${trimmed}` : trimmed
    // URL normalizes away explicit default ports. Check the complete raw authority first.
    if (!/^https?:\/\/[a-z0-9.-]+(?=[/?#]|$)/i.test(candidate)) return null
    const url = httpUrl(candidate)
    if (!url) return null
    const host = url.hostname
    if (host.startsWith(".") || host.includes("..")) return null
    if (
        !host.endsWith(".127.net") &&
        !host.endsWith(".126.net") &&
        host !== "nos.netease.com" &&
        host !== "latex.codecogs.com"
    )
        return null
    url.protocol = "https:"
    return url.href
}

export function sanitizeLinkUrl(raw: string | null): string | null {
    return raw ? httpUrl(raw)?.href ?? null : null
}

function copyDimension(source: Element, target: Element, name: string, limit: number) {
    const value = source.getAttribute(name)?.trim()
    if (value && /^[1-9]\d{0,3}$/.test(value) && Number(value) <= limit) target.setAttribute(name, value)
}

function safeElement(doc: Document, tag: string, source: Element, inLink: boolean): HTMLElement | null {
    if (tag === "img") {
        const src = sanitizeImageUrl(source.getAttribute("src"))
        if (!src) return null
        const img = doc.createElement("img")
        img.setAttribute("referrerpolicy", "no-referrer")
        img.setAttribute("alt", source.getAttribute("alt") || "")
        copyDimension(source, img, "width", 4096)
        copyDimension(source, img, "height", 4096)
        img.setAttribute("src", src)
        return img
    }
    if (tag === "a") {
        const href = !inLink && sanitizeLinkUrl(source.getAttribute("href"))
        if (!href) return null
        const link = doc.createElement("a")
        link.setAttribute("href", href)
        link.setAttribute("target", "_blank")
        link.setAttribute("rel", "noopener noreferrer")
        return link
    }
    if (!FORMAT.has(tag)) return null
    const element = doc.createElement(tag)
    if (tag === "td" || tag === "th") {
        copyDimension(source, element, "colspan", 99)
        copyDimension(source, element, "rowspan", 99)
    } else if (tag === "ol") {
        const start = source.getAttribute("start")?.trim()
        if (start && /^-?\d{1,4}$/.test(start)) element.setAttribute("start", start)
    }
    return element
}

export function appendSafeHtml(parent: HTMLElement, raw: string, field: Field) {
    const doc = parent.ownerDocument
    // Reserve one output node for the indicator. All parts and their separators share this budget.
    const budget: SanitizeBudget = { nodes: MAX_SANITIZED_NODES - 1, visits: MAX_SANITIZED_VISITS, truncated: false }
    const fragment = doc.createDocumentFragment()

    function copyChildren(source: Node, target: Node, depth: number, inLink: boolean) {
        for (let node = source.firstChild; node; node = node.nextSibling) {
            if (!budget.nodes || !budget.visits || depth >= MAX_DEPTH) {
                budget.truncated = true
                return
            }
            budget.visits--
            if (node.nodeType === 3) {
                target.appendChild(doc.createTextNode(node.nodeValue || ""))
                budget.nodes--
            } else if (node.nodeType === 1) {
                const element = node as Element
                const tag = element.localName.toLowerCase()
                if (DROP.has(tag) || (tag === "img" && field === "notice")) continue
                const output = safeElement(doc, tag, element, inLink)
                if (output) {
                    target.appendChild(output)
                    budget.nodes--
                }
                // Unwrap unknown containers and rejected links. Never adopt a parsed node.
                if (tag !== "img")
                    copyChildren(element, output ?? target, depth + 1, inLink || output?.localName === "a")
            }
        }
    }

    function appendPart(part: string) {
        if (!part) return
        if (!isHtml(part, field)) {
            fragment.appendChild(doc.createTextNode(part))
            budget.nodes--
            budget.visits--
            return
        }
        const parsed = new DOMParser().parseFromString("<html><body>" + part, "text/html")
        copyChildren(parsed.body, fragment, 0, false)
    }

    if (raw.length > MAX_HTML_INPUT_LENGTH) {
        fragment.appendChild(doc.createTextNode(raw.slice(0, 4096)))
        budget.truncated = true
    } else if (field === "stdAnswer") {
        const parts = raw.split(ANSWER_SEPARATOR, MAX_ANSWER_SEGMENTS + 1)
        for (const [index, part] of parts.entries()) {
            if (index >= MAX_ANSWER_SEGMENTS || budget.nodes <= 1 || budget.visits <= 1) {
                budget.truncated = true
                break
            }
            if (index) appendPart(" / ")
            appendPart(part)
        }
    } else {
        appendPart(raw)
    }
    parent.appendChild(fragment)
    if (budget.truncated && (field !== "notice" || parent.textContent?.trim())) {
        parent.appendChild(doc.createTextNode(field === "notice" ? "…" : TRUNCATION_NOTICE))
    }
}
