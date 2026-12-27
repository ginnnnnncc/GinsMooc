/* eslint-env node, es2021 */
const { parseHTML } = require("linkedom")
const { readFileSync } = require("node:fs")
const { runInNewContext } = require("node:vm")
const { createBroker } = require("../../.test-build/sources.cjs")
const {
    AbortController,
    Headers,
    Response,
    ReadableStream,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    queueMicrotask
} = globalThis

function serializeHeaders(headers) {
    const lines = []
    headers.forEach((value, key) => lines.push(`${key}: ${value}`))
    return lines.length ? `${lines.join("\r\n")}\r\n` : ""
}

function createBaseHarness(html, href, fetcher) {
    const { document, window: dom } = parseHTML(`<html><head></head><body>${html}</body></html>`)
    const location = {}
    const navigate = (value) => {
        const url = new URL(value)
        Object.assign(location, { href: url.href, origin: url.origin, hash: url.hash, search: url.search })
    }
    navigate(href)
    const requests = [],
        eventListeners = new Map(),
        intervals = new Set(),
        timeouts = new Set()
    const window = {
        confirm: () => false,
        addEventListener(name, fn) {
            if (!eventListeners.has(name)) eventListeners.set(name, [])
            eventListeners.get(name).push(fn)
        }
    }
    const dispatch = (name, event = {}) => (eventListeners.get(name) || []).forEach((fn) => fn(event))
    const storage = new Map()
    const localStorage = {
        getItem: (key) => (storage.has(String(key)) ? storage.get(String(key)) : null),
        setItem: (key, value) => storage.set(String(key), String(value)),
        removeItem: (key) => storage.delete(String(key))
    }
    const sharedContext = {
        document,
        window,
        location,
        localStorage,
        DOMParser: dom.DOMParser,
        MutationObserver: dom.MutationObserver,
        Event: dom.Event,
        URL,
        URLSearchParams,
        AbortController,
        TextDecoder,
        fetch: async (url, init) => {
            requests.push({ url, init })
            return fetcher(url, init)
        },
        setTimeout(fn, ms) {
            const id = setTimeout(() => {
                timeouts.delete(id)
                fn()
            }, ms)
            timeouts.add(id)
            return id
        },
        clearTimeout(id) {
            timeouts.delete(id)
            clearTimeout(id)
        },
        setInterval(fn, ms) {
            const id = setInterval(fn, ms)
            intervals.add(id)
            return id
        },
        clearInterval(id) {
            intervals.delete(id)
            clearInterval(id)
        }
    }
    return { document, location, navigate, requests, window, dispatch, sharedContext, intervals, timeouts }
}

exports.fixture = function fixture(html, href, fetcher, options = {}) {
    const base = createBaseHarness(html, href, fetcher)
    const { document, location, navigate, requests, window, dispatch, sharedContext, intervals, timeouts } = base
    const connectBroker = createBroker("synthetic-addon", async (url, init) => {
        requests.push({ url, init })
        return fetcher(url, init)
    })
    const runtime = {
        id: "synthetic-addon",
        connect({ name }) {
            const clientMessages = [],
                serverMessages = [],
                clientDisconnect = [],
                serverDisconnect = []
            let closed = false
            const disconnect = () => {
                if (!closed) {
                    closed = true
                    serverDisconnect.forEach((fn) => fn())
                    queueMicrotask(() => clientDisconnect.forEach((fn) => fn()))
                }
            }
            const client = {
                onMessage: { addListener: (fn) => clientMessages.push(fn) },
                onDisconnect: { addListener: (fn) => clientDisconnect.push(fn) },
                postMessage: (message) => serverMessages.forEach((fn) => fn(message)),
                disconnect
            }
            connectBroker({
                name,
                sender: { id: runtime.id, url: location.href, tab: { id: 1 }, frameId: 0 },
                onMessage: { addListener: (fn) => serverMessages.push(fn) },
                onDisconnect: { addListener: (fn) => serverDisconnect.push(fn) },
                postMessage: (message) => queueMicrotask(() => clientMessages.forEach((fn) => fn(message))),
                disconnect
            })
            return client
        }
    }
    const context = { ...sharedContext, chrome: { runtime } }
    const source = readFileSync("dist/firefox/content-scripts/main.js", "utf8")
    const execute = () => runInNewContext(source, context, { filename: "content-scripts/main.js" })
    if (!options.deferExecute) execute()
    return {
        document,
        context,
        requests,
        execute,
        window,
        navigate(url) {
            navigate(url)
            dispatch("hashchange")
        },
        // History API navigation changes the URL without dispatching hashchange/popstate.
        pushState(url) {
            navigate(url)
        },
        dispatch,
        click(id) {
            const node = document.getElementById(id)
            if (!node || node.disabled || node.hidden) throw new Error(`Unavailable button ${id}`)
            node.onclick()
        },
        close() {
            dispatch("pagehide")
            for (const id of intervals) clearInterval(id)
            for (const id of timeouts) clearTimeout(id)
        }
    }
}

exports.userscriptFixture = function userscriptFixture(html, href, fetcher, options = {}) {
    const base = createBaseHarness(html, href, fetcher)
    const { document, navigate, requests, window, dispatch, sharedContext, intervals, timeouts } = base
    const styles = []
    const gmRequests = []
    const GM_xmlhttpRequest = (details) => {
        gmRequests.push(details)
        const abortController = new AbortController()
        const fetchInit = {
            method: details.method || "GET",
            headers: details.headers,
            credentials: details.anonymous ? "omit" : "include",
            redirect: details.redirect,
            signal: abortController.signal,
            ...(details.data !== undefined ? { body: details.data } : {})
        }
        requests.push({ url: details.url, init: fetchInit })

        let cancelled = false
        let sourceReader
        let outController
        let outStream
        const cancelSource = () => {
            if (cancelled) return
            cancelled = true
            abortController.abort()
            if (sourceReader) {
                void sourceReader.cancel().catch(() => {})
            }
        }

        if (details.responseType === "stream") {
            outStream = new ReadableStream({
                start(controller) {
                    outController = controller
                },
                cancel() {
                    cancelSource()
                }
            })
            queueMicrotask(() => {
                if (cancelled) return
                details.onloadstart?.({
                    readyState: 1,
                    status: 0,
                    statusText: "",
                    responseHeaders: "",
                    finalUrl: details.url,
                    response: outStream
                })
            })
        }

        Promise.resolve()
            .then(() => fetcher(details.url, fetchInit))
            .then(async (res) => {
                if (cancelled) {
                    void res.body?.cancel?.().catch(() => {})
                    return
                }
                const rawHeaders = serializeHeaders(res.headers)
                const finalUrl = res.url || details.url
                if (details.responseType === "stream") {
                    details.onreadystatechange?.({
                        readyState: 2,
                        status: res.status,
                        statusText: res.statusText || "",
                        responseHeaders: rawHeaders,
                        finalUrl,
                        response: outStream
                    })
                    if (cancelled) {
                        void res.body?.cancel?.().catch(() => {})
                        return
                    }
                    if (res.body) {
                        sourceReader = res.body.getReader()
                        try {
                            while (!cancelled) {
                                const chunk = await sourceReader.read()
                                if (cancelled) return
                                if (chunk.done) break
                                outController.enqueue(chunk.value)
                            }
                        } finally {
                            try {
                                sourceReader.releaseLock()
                            } catch {
                                /* Ignore release errors. */
                            }
                        }
                    }
                    if (cancelled) return
                    try {
                        outController.close()
                    } catch {
                        /* Already closed. */
                    }
                    const doneRes = {
                        readyState: 4,
                        status: res.status,
                        statusText: res.statusText || "",
                        responseHeaders: rawHeaders,
                        finalUrl,
                        response: outStream
                    }
                    details.onreadystatechange?.(doneRes)
                    details.onload?.(doneRes)
                    details.onloadend?.(doneRes)
                    return
                }

                details.onreadystatechange?.({
                    readyState: 2,
                    status: res.status,
                    statusText: res.statusText || "",
                    responseHeaders: rawHeaders,
                    finalUrl
                })
                const text = await res.text()
                if (cancelled) return
                const doneRes = {
                    readyState: 4,
                    status: res.status,
                    statusText: res.statusText || "",
                    responseHeaders: rawHeaders,
                    responseText: text,
                    finalUrl
                }
                details.onreadystatechange?.(doneRes)
                details.onload?.(doneRes)
                details.onloadend?.(doneRes)
            })
            .catch((err) => {
                if (cancelled) return
                details.onerror?.(err)
                details.onloadend?.({ readyState: 4, status: 0, finalUrl: details.url })
            })

        return {
            abort() {
                if (cancelled) return
                cancelSource()
                try {
                    outController?.error(new Error("aborted"))
                } catch {
                    /* Already closed or errored. */
                }
                details.onabort?.()
            }
        }
    }

    const context = {
        ...sharedContext,
        Headers,
        Response,
        ReadableStream,
        TextEncoder,
        GM_addStyle: (css) => styles.push(css),
        GM_xmlhttpRequest
    }
    const source = readFileSync("dist/userscript/ginsmooc.user.js", "utf8")
    const execute = () => runInNewContext(source, context, { filename: "ginsmooc.user.js" })
    if (!options.deferExecute) execute()
    return {
        document,
        context,
        requests,
        gmRequests,
        styles,
        execute,
        window,
        navigate(url) {
            navigate(url)
            dispatch("hashchange")
        },
        pushState(url) {
            navigate(url)
        },
        dispatch,
        click(id) {
            const node = document.getElementById(id)
            if (!node || node.disabled || node.hidden) throw new Error(`Unavailable button ${id}`)
            node.onclick()
        },
        close() {
            dispatch("pagehide")
            for (const id of intervals) clearInterval(id)
            for (const id of timeouts) clearTimeout(id)
        }
    }
}

exports.waitUntil = async function waitUntil(check, timeout = 2000) {
    const end = Date.now() + timeout
    while (!check()) {
        if (Date.now() >= end) throw new Error("Synthetic assertion timed out")
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}
