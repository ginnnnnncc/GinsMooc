/* eslint-env node, es2021 */
const { parseHTML } = require("linkedom")
const { readFileSync } = require("node:fs")
const { runInNewContext } = require("node:vm")
const { createBroker } = require("../../.test-build/sources.cjs")
const { AbortController, URL, URLSearchParams, queueMicrotask } = globalThis

exports.fixture = function fixture(html, href, fetcher) {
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
    const window = {
        confirm: () => false,
        addEventListener(name, fn) {
            if (!eventListeners.has(name)) eventListeners.set(name, [])
            eventListeners.get(name).push(fn)
        }
    }
    const dispatch = (name, event = {}) => (eventListeners.get(name) || []).forEach((fn) => fn(event))
    const context = {
        document,
        window,
        location,
        chrome: { runtime },
        MutationObserver: dom.MutationObserver,
        Event: dom.Event,
        URL,
        URLSearchParams,
        AbortController,
        TextDecoder: globalThis.TextDecoder,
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
    const source = readFileSync("dist/firefox/content-scripts/main.js", "utf8")
    const execute = () => runInNewContext(source, context, { filename: "content-scripts/main.js" })
    execute()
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
exports.waitUntil = async function waitUntil(check, timeout = 2000) {
    const end = Date.now() + timeout
    while (!check()) {
        if (Date.now() >= end) throw new Error("Synthetic assertion timed out")
        await new Promise((resolve) => setTimeout(resolve, 10))
    }
}
