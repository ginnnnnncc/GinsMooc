/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { Script, runInNewContext } = require("node:vm")
const { parseHTML } = require("linkedom")
const { userscriptFixture, waitUntil } = require("./fixtures/dom.cjs")
const {
    VERSION,
    MAX_RESPONSE_BYTES,
    performRequest,
    createGmFetcher,
    createUserscriptTransport
} = require("../.test-build/sources.cjs")

const {
    AbortController,
    DOMException,
    Headers,
    Response,
    ReadableStream,
    TextDecoder,
    TextEncoder,
    URL,
    URLSearchParams,
    queueMicrotask
} = globalThis

const flush = () => new Promise((resolve) => setImmediate(resolve))

function createStreamSseGm(
    chunks,
    { delayMs = 0, headers = "Content-Type: text/event-stream; charset=utf-8\r\n", closeOnEnd = true } = {}
) {
    let aborted = 0
    let streamCancelled = 0
    let ctrl
    let lastDetails
    let lastStream
    const gm = (details) => {
        lastDetails = details
        assert.equal(details.responseType, "stream")
        assert.equal(details.anonymous, true)
        assert.equal(details.redirect, "error")
        const nativeStream = new ReadableStream({
            start(c) {
                ctrl = c
            },
            cancel() {
                streamCancelled++
            }
        })
        lastStream = nativeStream
        // Mirror Tampermonkey 5.5.1: onloadstart fires at readyState 1 with status 0 & empty headers,
        // carrying the ReadableStream; headers arrive at readyState 2.
        queueMicrotask(() => {
            details.onloadstart?.({
                readyState: 1,
                status: 0,
                responseHeaders: "",
                finalUrl: details.url,
                response: nativeStream
            })
            queueMicrotask(() => {
                if (aborted) return
                details.onreadystatechange?.({
                    readyState: 2,
                    status: 200,
                    responseHeaders: headers,
                    finalUrl: details.url,
                    response: nativeStream
                })
                if (chunks) {
                    const encoder = new TextEncoder()
                    let idx = 0
                    const pump = () => {
                        if (aborted) return
                        if (idx >= chunks.length) {
                            if (closeOnEnd) {
                                try {
                                    ctrl.close()
                                } catch {
                                    /* already closed */
                                }
                            }
                            const doneRes = {
                                readyState: 4,
                                status: 200,
                                responseHeaders: headers,
                                finalUrl: details.url,
                                response: nativeStream
                            }
                            details.onreadystatechange?.(doneRes)
                            details.onload?.(doneRes)
                            details.onloadend?.(doneRes)
                            return
                        }
                        ctrl.enqueue(encoder.encode(chunks[idx++]))
                        if (delayMs > 0) setTimeout(pump, delayMs)
                        else queueMicrotask(pump)
                    }
                    if (delayMs > 0) setTimeout(pump, delayMs)
                    else queueMicrotask(pump)
                }
            })
        })
        return {
            abort() {
                aborted++
            }
        }
    }
    return {
        gm,
        getAborted: () => aborted,
        getStreamCancelled: () => streamCancelled,
        push: (text) => ctrl.enqueue(new TextEncoder().encode(text)),
        close: () => ctrl.close(),
        finish({ closeStream = true } = {}) {
            if (closeStream) {
                try {
                    ctrl.close()
                } catch {
                    /* already closed */
                }
            }
            const doneRes = {
                readyState: 4,
                status: 200,
                responseHeaders: headers,
                finalUrl: lastDetails.url,
                response: lastStream
            }
            lastDetails.onreadystatechange?.(doneRes)
            lastDetails.onload?.(doneRes)
            lastDetails.onloadend?.(doneRes)
        }
    }
}

test("userscript/build: metadata header, match parity, strict security hygiene, zero GM leakage in extension", async () => {
    const { manifestFor } = await import("../scripts/manifest.mjs")
    const source = readFileSync("dist/userscript/ginsmooc.user.js", "utf8")
    const headerMatch = source.match(/^\/\/ ==UserScript==\n([\s\S]*?)\n\/\/ ==\/UserScript==\n/)
    assert.notEqual(headerMatch, null, "Missing userscript metadata header")
    const header = headerMatch[1]
    assert.match(header, new RegExp(`^// @version\\s+${VERSION.replace(/\./g, "\\.")}$`, "m"))
    assert.match(header, /^\/\/ @run-at\s+document-end$/m)
    assert.match(header, /^\/\/ @noframes$/m)
    assert.equal(/^\/\/ @include\b/m.test(header), false)
    const actualMatches = [...header.matchAll(/^\/\/ @match\s+(.+)$/gm)].map((m) => m[1].trim())
    assert.deepEqual(actualMatches, manifestFor("chromium").content_scripts[0].matches)
    const actualGrants = [...header.matchAll(/^\/\/ @grant\s+(.+)$/gm)].map((m) => m[1].trim())
    assert.deepEqual(actualGrants, ["GM_xmlhttpRequest", "GM_addStyle"])
    const actualConnects = [...header.matchAll(/^\/\/ @connect\s+(.+)$/gm)].map((m) => m[1].trim())
    assert.deepEqual(actualConnects, ["ginnnnnn.top"])
    assert.doesNotThrow(() => new Script(source))
    assert.equal(/modulepreload|\beval\s*\(|\bimport\s*\(|innerHTML|wrappedJSObject|unsafeWindow/.test(source), false)
    // Extension bundles must remain completely free of userscript GM_* / GM.* / GM[...] hooks and metadata markers.
    const gmLeakRe =
        /\bGM_[A-Za-z0-9_]+\b|\bGM\s*\.\s*[A-Za-z_$][A-Za-z0-9_$]*|\bGM\s*\[\s*['"`]|==UserScript==|@grant\b|@connect\b/
    for (const file of [
        "dist/firefox/content-scripts/main.js",
        "dist/firefox/background.js",
        "dist/chromium/content-scripts/main.js",
        "dist/chromium/background.js"
    ]) {
        const extSource = readFileSync(file, "utf8")
        assert.equal(gmLeakRe.test(extSource), false, `GM token leaked in ${file}`)
        assert.equal(extSource.includes("innerHTML"), false, file)
        if (file.includes("/chromium/")) {
            assert.equal(extSource, readFileSync(file.replace("/chromium/", "/firefox/"), "utf8"), file)
        }
    }
})

test("userscript/gmFetch: anonymous JSON request, HTTP 503/403, redirect rejection, null-body/0 statuses and abort", async () => {
    const seen = []
    let aborted = 0
    const makeGm = (handler) =>
        createGmFetcher((details) => {
            seen.push(details)
            return handler(details)
        })

    // 1. Successful JSON request + anonymous/nocache/redirect flags
    const messages = []
    await performRequest(
        { operation: "getAnnouncement" },
        new AbortController().signal,
        (m) => messages.push(m),
        makeGm((d) => {
            queueMicrotask(() =>
                d.onload({
                    status: 200,
                    responseHeaders: "Content-Type: application/json\r\n",
                    responseText: JSON.stringify({ status: 200, data: "ok" }),
                    finalUrl: d.url
                })
            )
        })
    )
    assert.equal(messages[0].type, "result")
    assert.equal(messages[0].value.data, "ok")
    assert.equal(seen[0].anonymous, true)
    assert.equal(seen[0].nocache, true)
    assert.equal(seen[0].redirect, "error")

    // 2. Explicit HTTP 503 and 403 errors
    for (const code of [503, 403]) {
        await assert.rejects(
            performRequest(
                { operation: "getAnnouncement" },
                new AbortController().signal,
                () => {},
                makeGm((d) => {
                    queueMicrotask(() =>
                        d.onload({
                            status: code,
                            responseHeaders: "Content-Type: text/plain\r\n",
                            responseText: "err",
                            finalUrl: d.url
                        })
                    )
                })
            ),
            new RegExp(String(code))
        )
    }

    // 3. Null-body statuses (204, 205, 304), invalid status 0, and malformed statusText fail immediately
    for (const [code, statusText, pattern] of [
        [204, "", /响应为空/],
        [205, "", /响应为空/],
        [304, "", /304/],
        [0, "", /无效 HTTP 状态码/],
        [204, "Bad\r\nStatus", /statusText|响应构造失败|Invalid/i]
    ]) {
        await assert.rejects(
            performRequest(
                { operation: "getAnnouncement" },
                new AbortController().signal,
                () => {},
                makeGm((d) => {
                    queueMicrotask(() =>
                        d.onload({
                            status: code,
                            statusText,
                            responseHeaders: "Content-Type: application/json\r\n",
                            responseText: JSON.stringify({ status: 200, data: "should not pass" }),
                            finalUrl: d.url
                        })
                    )
                })
            ),
            pattern
        )
    }

    // 4. Redirect rejection via finalUrl mismatch
    await assert.rejects(
        performRequest(
            { operation: "getNotice", params: { version: `v${VERSION}` } },
            new AbortController().signal,
            () => {},
            makeGm((d) => {
                queueMicrotask(() =>
                    d.onload({
                        status: 200,
                        responseHeaders: "Content-Type: application/json\r\n",
                        responseText: JSON.stringify({ status: 200, data: { id: 1, content: "hi" } }),
                        finalUrl: "https://evil.invalid/redirected"
                    })
                )
            })
        ),
        /重定向/
    )

    // 5. Active abort invokes underlying handle.abort()
    const ctrl = new AbortController()
    const pending = performRequest(
        { operation: "checkTestExist", params: { tid: 1, type: "isExisting" } },
        ctrl.signal,
        () => {},
        makeGm(() => ({
            abort() {
                aborted++
            }
        }))
    )
    ctrl.abort()
    await assert.rejects(pending, /取消|超时/)
    assert.equal(aborted, 1)
})

test("userscript/gmFetch: 2 MiB early abort via Content-Length, late Content-Length, and onprogress loaded", async () => {
    for (const trigger of ["content-length", "progress-loaded"]) {
        let aborted = 0
        const fetcher = createGmFetcher((d) => {
            queueMicrotask(() => {
                if (trigger === "content-length") {
                    d.onreadystatechange?.({
                        readyState: 2,
                        status: 200,
                        responseHeaders: `Content-Length: ${MAX_RESPONSE_BYTES + 1}\r\n`,
                        finalUrl: d.url
                    })
                } else {
                    d.onprogress?.({
                        readyState: 3,
                        status: 200,
                        loaded: MAX_RESPONSE_BYTES + 1,
                        finalUrl: d.url
                    })
                }
            })
            return {
                abort() {
                    aborted++
                }
            }
        })
        await assert.rejects(
            performRequest({ operation: "getAnnouncement" }, new AbortController().signal, () => {}, fetcher),
            /响应过大/
        )
        assert.equal(aborted, 1, `expected early abort for ${trigger}`)
    }

    // Late oversized Content-Length after SSE stream resolved must still abort immediately
    let lateAborts = 0
    const lateFetcher = createGmFetcher((d) => {
        const stream = new ReadableStream({ start() {} })
        queueMicrotask(() => {
            d.onreadystatechange?.({
                readyState: 2,
                status: 200,
                responseHeaders: "Content-Type: text/event-stream\r\n",
                finalUrl: d.url,
                response: stream
            })
            queueMicrotask(() => {
                d.onprogress?.({
                    readyState: 3,
                    status: 200,
                    responseHeaders: `Content-Type: text/event-stream\r\nContent-Length: ${MAX_RESPONSE_BYTES + 1}\r\n`,
                    finalUrl: d.url,
                    response: stream
                })
            })
        })
        return {
            abort() {
                lateAborts++
            }
        }
    })
    await assert.rejects(
        performRequest(
            { operation: "refreshCourse", params: { tid: 21 } },
            new AbortController().signal,
            () => {},
            lateFetcher
        ),
        /响应过大/
    )
    assert.equal(lateAborts >= 1, true)
})

test("userscript/gmFetch: SSE via responseType stream handles 40s live progress, 30s true silence, mid-stream abort, and null-body/0", async (t) => {
    // 1. 40s continuous stream (8 events, 1 every 5s) succeeds with live progress using TM 5.5.1 stream lifecycle
    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
        const harness = createStreamSseGm(null)
        const progressTimes = []
        let now = 0
        const promise = performRequest(
            { operation: "refreshCourse", params: { tid: 17 } },
            new AbortController().signal,
            (m) => {
                if (m.type === "progress") progressTimes.push([now, m.value.finished])
            },
            createGmFetcher(harness.gm)
        )
        await flush()
        await flush()
        for (let i = 1; i <= 8; i++) {
            t.mock.timers.tick(5000)
            now += 5000
            harness.push(`data: ${JSON.stringify({ total: 8, finished: i })}\n\n`)
            await flush()
        }
        await promise
        assert.equal(progressTimes.length, 8)
        assert.deepEqual(progressTimes[0], [5000, 1])
        assert.deepEqual(progressTimes[5], [30000, 6])
        assert.deepEqual(progressTimes[7], [40000, 8])

        // 2. Truly silent 30s stream still times out and cancels underlying GM request
        const silent = createStreamSseGm(null)
        const silentPromise = performRequest(
            { operation: "refreshCourse", params: { tid: 18 } },
            new AbortController().signal,
            () => {},
            createGmFetcher(silent.gm)
        )
        const silentRejection = assert.rejects(silentPromise, /更新流等待超时/)
        await flush()
        await flush()
        t.mock.timers.tick(30_001)
        await silentRejection
        assert.equal(silent.getAborted() >= 1, true)
        assert.equal(silent.getStreamCancelled() >= 1, true)
    } finally {
        t.mock.timers.reset()
    }

    // 3. Active mid-stream abort cancels native stream and GM handle
    const mid = createStreamSseGm(null)
    const ctrl = new AbortController()
    const got = []
    const midPromise = performRequest(
        { operation: "refreshCourse", params: { tid: 19 } },
        ctrl.signal,
        (m) => got.push(m),
        createGmFetcher(mid.gm)
    )
    await flush()
    await flush()
    mid.push('data: {"total":4,"finished":1}\n\n')
    await waitUntil(() => got.length === 1)
    ctrl.abort()
    await assert.rejects(midPromise, /取消|超时/)
    assert.equal(mid.getAborted() >= 1, true)

    // 4. SSE null-body status (204/304), malformed statusText on 204, and status 0 reject immediately
    for (const [code, statusText, pattern] of [
        [204, "", /响应为空/],
        [204, "Bad\r\nStatus", /statusText|响应状态处理失败|Invalid/i],
        [304, "", /304/],
        [0, "", /无效 HTTP 状态码/]
    ]) {
        let aborts = 0
        const fetcher = createGmFetcher((d) => {
            queueMicrotask(() => {
                d.onreadystatechange?.({
                    readyState: 2,
                    status: code,
                    statusText,
                    responseHeaders: "Content-Type: text/event-stream\r\n",
                    finalUrl: d.url
                })
            })
            return {
                abort() {
                    aborts++
                }
            }
        })
        await assert.rejects(
            performRequest(
                { operation: "refreshCourse", params: { tid: 20 } },
                new AbortController().signal,
                () => {},
                fetcher
            ),
            pattern
        )
        assert.equal(aborts >= 1, true)
    }

    // 5. Partial headers at readyState 1 (onloadstart) must NOT prematurely reject before readyState 2
    const partialMessages = []
    const partialFetcher = createGmFetcher((d) => {
        let ctrl2
        const stream = new ReadableStream({
            start(c) {
                ctrl2 = c
            }
        })
        queueMicrotask(() => {
            d.onloadstart?.({
                readyState: 1,
                status: 200,
                responseHeaders: "Date: Fri, 26 Dec 2026 00:00:00 GMT\r\n",
                finalUrl: d.url,
                response: stream
            })
            queueMicrotask(() => {
                d.onreadystatechange?.({
                    readyState: 2,
                    status: 200,
                    responseHeaders: "Date: Fri, 26 Dec 2026 00:00:00 GMT\r\nContent-Type: text/event-stream\r\n",
                    finalUrl: d.url,
                    response: stream
                })
                ctrl2.enqueue(new TextEncoder().encode('data: {"total":1,"finished":1}\n\n'))
                ctrl2.close()
            })
        })
        return { abort() {} }
    })
    await performRequest(
        { operation: "refreshCourse", params: { tid: 22 } },
        new AbortController().signal,
        (m) => partialMessages.push(m),
        partialFetcher
    )
    assert.deepEqual(
        partialMessages.map((m) => m.type),
        ["progress", "done"]
    )
})

test("userscript/gmFetch: SSE native stream ends cleanly when manager finishes without closing ReadableStream (ScriptCat)", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
        // 1. Premature end WITHOUT closing native stream fails immediately (never waits 30s for idle timeout)
        for (const closeStream of [false, true]) {
            const harness = createStreamSseGm(null)
            const seen = []
            let outcome = "pending"
            const job = performRequest(
                { operation: "refreshCourse", params: { tid: 30 } },
                new AbortController().signal,
                (m) => {
                    if (m.type === "progress") seen.push(m.value.finished)
                },
                createGmFetcher(harness.gm)
            ).then(
                () => {
                    outcome = "ok"
                },
                (err) => {
                    outcome = err.message
                }
            )
            await flush()
            await flush()
            harness.push('data: {"total":2,"finished":1}\n\n')
            await flush()
            harness.finish({ closeStream })
            await flush()
            assert.deepEqual(seen, [1])
            assert.match(
                outcome,
                /更新流提前断开/,
                `expected immediate disconnect error when closeStream=${closeStream}`
            )
            await job
        }

        // 2. Final chunks enqueued in the SAME turn right before onload/onloadend (unclosed stream) are fully drained
        for (const closeStream of [false, true]) {
            const harness = createStreamSseGm(null)
            const events = []
            const job = performRequest(
                { operation: "refreshCourse", params: { tid: 31 } },
                new AbortController().signal,
                (m) => events.push(m),
                createGmFetcher(harness.gm)
            )
            await flush()
            await flush()
            harness.push('data: {"total":2,"finished":1}\n\n')
            harness.push('data: {"total":2,"finished":2}\n\n')
            harness.finish({ closeStream })
            await flush()
            await job
            assert.deepEqual(
                events.map((e) => (e.type === "progress" ? e.value.finished : e.type)),
                [1, 2, "done"]
            )
        }

        // 3. Active abort on unclosed stream cancels promptly
        const activeHarness = createStreamSseGm(null)
        const ctrl = new AbortController()
        const abortJob = performRequest(
            { operation: "refreshCourse", params: { tid: 32 } },
            ctrl.signal,
            () => {},
            createGmFetcher(activeHarness.gm)
        )
        const abortReject = assert.rejects(abortJob, /取消|超时/)
        await flush()
        await flush()
        ctrl.abort()
        await abortReject
        assert.equal(activeHarness.getAborted() >= 1, true)

        // 4. True silence (no onload/onloadend, no chunks) still hits 30s idle timeout
        const silentHarness = createStreamSseGm(null)
        const silentJob = performRequest(
            { operation: "refreshCourse", params: { tid: 33 } },
            new AbortController().signal,
            () => {},
            createGmFetcher(silentHarness.gm)
        )
        const silentReject = assert.rejects(silentJob, /更新流等待超时/)
        await flush()
        await flush()
        t.mock.timers.tick(29_999)
        await flush()
        assert.equal(silentHarness.getAborted(), 0)
        t.mock.timers.tick(2)
        await silentReject
        assert.equal(silentHarness.getAborted() >= 1, true)
    } finally {
        t.mock.timers.reset()
    }
})

test("userscript/gmFetch: SSE fallback retries once only on explicit unsupported-stream error before response activity", async () => {
    const emitCumulativeProgress = (details) => {
        let acc = ""
        queueMicrotask(() => {
            details.onreadystatechange?.({ readyState: 2, status: 200, responseHeaders: "", finalUrl: details.url })
            queueMicrotask(() => {
                acc += 'data: {"total":2,"finished":1}\r\n\r\n'
                details.onprogress?.({
                    readyState: 3,
                    status: 200,
                    responseHeaders: "Content-Type: text/event-stream\r\n",
                    responseText: acc,
                    finalUrl: details.url
                })
                queueMicrotask(() => {
                    acc += 'data: {"total":2,"finished":2}\r\n\r\n'
                    details.onprogress?.({
                        readyState: 3,
                        status: 200,
                        responseHeaders: "Content-Type: text/event-stream\r\n",
                        responseText: acc,
                        finalUrl: details.url
                    })
                    details.onload?.({
                        readyState: 4,
                        status: 200,
                        responseHeaders: "Content-Type: text/event-stream\r\n",
                        responseText: acc,
                        finalUrl: details.url
                    })
                })
            })
        })
        return { abort() {} }
    }

    // 1. Sync explicit unsupported-stream throw retries once, succeeds, and caches capability for subsequent calls
    let syncCalls = 0
    const syncFetcher = createGmFetcher((details) => {
        syncCalls++
        if (details.responseType === "stream") throw new Error("responseType 'stream' is not supported")
        return emitCumulativeProgress(details)
    })
    const syncMessages = []
    await performRequest(
        { operation: "refreshCourse", params: { tid: 42 } },
        new AbortController().signal,
        (m) => syncMessages.push(m),
        syncFetcher
    )
    assert.equal(syncCalls, 2)
    assert.deepEqual(
        syncMessages.map((m) => m.type),
        ["progress", "progress", "done"]
    )
    await performRequest(
        { operation: "refreshCourse", params: { tid: 43 } },
        new AbortController().signal,
        () => {},
        syncFetcher
    )
    assert.equal(syncCalls, 3, "cached streamUnsupported skips redundant stream attempt on next call")

    // 2. Unrelated sync throw (auth/network/runtime) MUST NOT retry
    for (const msg of ["Permission denied", "@connect denied", "Network disabled"]) {
        let unrelatedCalls = 0
        const unrelatedFetcher = createGmFetcher(() => {
            unrelatedCalls++
            throw new Error(msg)
        })
        await assert.rejects(
            performRequest(
                { operation: "refreshCourse", params: { tid: 44 } },
                new AbortController().signal,
                () => {},
                unrelatedFetcher
            ),
            new RegExp(msg)
        )
        assert.equal(unrelatedCalls, 1, `unrelated sync error "${msg}" must not retry`)
    }

    // 3. Async onerror BEFORE response activity with explicit unsupported-stream error retries once and succeeds
    let asyncFallbackCalls = 0
    const asyncFallbackFetcher = createGmFetcher((details) => {
        asyncFallbackCalls++
        if (details.responseType === "stream") {
            queueMicrotask(() => details.onerror?.({ error: "Unsupported responseType: stream" }))
            return { abort() {} }
        }
        return emitCumulativeProgress(details)
    })
    const asyncMessages = []
    await performRequest(
        { operation: "refreshCourse", params: { tid: 45 } },
        new AbortController().signal,
        (m) => asyncMessages.push(m),
        asyncFallbackFetcher
    )
    assert.equal(asyncFallbackCalls, 2)
    assert.deepEqual(
        asyncMessages.map((m) => m.type),
        ["progress", "progress", "done"]
    )

    // 4. Generic/network/auth async onerror MUST NOT retry
    for (const errPayload of [undefined, { error: "net::ERR_FAILED" }, { error: "Permission denied" }]) {
        let errCalls = 0
        const errFetcher = createGmFetcher((details) => {
            errCalls++
            queueMicrotask(() => details.onerror?.(errPayload))
            return { abort() {} }
        })
        await assert.rejects(
            performRequest(
                { operation: "refreshCourse", params: { tid: 46 } },
                new AbortController().signal,
                () => {},
                errFetcher
            ),
            /网络请求失败/
        )
        assert.equal(errCalls, 1)
    }

    // 5. Async onerror AFTER response activity MUST NOT retry even if payload mentions stream
    let postActivityCalls = 0
    const postActivityFetcher = createGmFetcher((details) => {
        postActivityCalls++
        queueMicrotask(() => {
            details.onreadystatechange?.({
                readyState: 2,
                status: 200,
                responseHeaders: "Content-Type: text/event-stream\r\n",
                finalUrl: details.url
            })
            queueMicrotask(() => details.onerror?.({ error: "Unsupported responseType: stream" }))
        })
        return { abort() {} }
    })
    await assert.rejects(
        performRequest(
            { operation: "refreshCourse", params: { tid: 47 } },
            new AbortController().signal,
            () => {},
            postActivityFetcher
        ),
        /网络请求失败/
    )
    assert.equal(postActivityCalls, 1)

    // 6. Manager silently ignoring responseType: "stream" and emitting cumulative responseText works on first call
    let silentIgnoreCalls = 0
    const silentIgnoreFetcher = createGmFetcher((details) => {
        silentIgnoreCalls++
        return emitCumulativeProgress(details)
    })
    const silentIgnoreMessages = []
    await performRequest(
        { operation: "refreshCourse", params: { tid: 48 } },
        new AbortController().signal,
        (m) => silentIgnoreMessages.push(m),
        silentIgnoreFetcher
    )
    assert.equal(silentIgnoreCalls, 1)
    assert.deepEqual(
        silentIgnoreMessages.map((m) => m.type),
        ["progress", "progress", "done"]
    )
})

test("userscript/transport: rejects unsupported page, bounds per-tab concurrency and never leaks slots on errors", async () => {
    const prevLocation = globalThis.location
    const prevGm = globalThis.GM_xmlhttpRequest
    const prevGmObj = globalThis.GM
    try {
        // 1. Unsupported page
        globalThis.location = new URL("https://evil.invalid/learn/x")
        const badPageTransport = createUserscriptTransport()
        await assert.rejects(badPageTransport({ operation: "getAnnouncement" }), /不支持的页面/)

        // 2. Pre-aborted signal must not leak concurrency slots
        globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=1&tid=2")
        const okFetcher = async () => Response.json({ status: 200, data: "ok" })
        const transport = createUserscriptTransport(okFetcher)
        for (let i = 0; i < 4; i++) {
            const c = new AbortController()
            c.abort()
            await assert.rejects(transport({ operation: "getAnnouncement" }, c.signal), /取消/)
        }
        const okRes = await transport({ operation: "getAnnouncement" })
        assert.equal(okRes.data, "ok")

        // 3. Missing GM_xmlhttpRequest must not leak concurrency slots
        delete globalThis.GM_xmlhttpRequest
        delete globalThis.GM
        const noGmTransport = createUserscriptTransport()
        for (let i = 0; i < 4; i++) {
            await assert.rejects(noGmTransport({ operation: "getAnnouncement" }), /GM_xmlhttpRequest/)
        }

        // 4. Two in-flight requests block a third; aborting releases the slot
        const pendingControllers = []
        const hangingTransport = createUserscriptTransport(
            (_, init) =>
                new Promise((_, reject) => {
                    pendingControllers.push(init.signal)
                    init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
                })
        )
        const c1 = new AbortController()
        const c2 = new AbortController()
        const p1 = hangingTransport({ operation: "getAnnouncement" }, c1.signal)
        const p2 = hangingTransport({ operation: "getAnnouncement" }, c2.signal)
        await assert.rejects(hangingTransport({ operation: "getAnnouncement" }), /并发请求过多/)
        c1.abort()
        await assert.rejects(p1, /取消/)
        const c3 = new AbortController()
        const p3 = hangingTransport({ operation: "getAnnouncement" }, c3.signal)
        c2.abort()
        c3.abort()
        await assert.rejects(p2, /取消/)
        await assert.rejects(p3, /取消/)
        assert.equal(pendingControllers.length, 3)
    } finally {
        globalThis.location = prevLocation
        if (prevGm !== undefined) globalThis.GM_xmlhttpRequest = prevGm
        if (prevGmObj !== undefined) globalThis.GM = prevGmObj
    }
})

test("userscript/runtime: GM.* fallback without GM_addStyle injects style tag and surfaces premature unclosed SSE immediately", async () => {
    const html = `<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>`
    const href = "https://www.icourse163.org/learn/fixture#/quiz?id=123456&tid=987654"
    const { document, window: dom } = parseHTML(`<html><head></head><body>${html}</body></html>`)
    const urlObj = new URL(href)
    const location = { href: urlObj.href, origin: urlObj.origin, hash: urlObj.hash, search: urlObj.search }
    const gmRequests = []
    const eventListeners = new Map()
    const intervals = new Set()
    const timeouts = new Set()
    let sseHarness

    const context = {
        document,
        location,
        window: {
            confirm: () => false,
            addEventListener(name, fn) {
                if (!eventListeners.has(name)) eventListeners.set(name, [])
                eventListeners.get(name).push(fn)
            }
        },
        DOMParser: dom.DOMParser,
        MutationObserver: dom.MutationObserver,
        Event: dom.Event,
        URL,
        URLSearchParams,
        AbortController,
        Headers,
        Response,
        ReadableStream,
        TextDecoder,
        TextEncoder,
        // Use GM.* namespace only (no GM_addStyle / GM_xmlhttpRequest globals) to exercise fallback paths.
        GM: {
            xmlHttpRequest: (details) => {
                gmRequests.push(details)
                if (details.url.includes("/refresh/")) {
                    sseHarness = createStreamSseGm(['data: {"total":2,"finished":1}\n\n'], { closeOnEnd: false })
                    return sseHarness.gm(details)
                }
                const body = details.url.includes("/notice/")
                    ? { status: 200, data: { id: 7, content: "<b>notice</b>" } }
                    : { status: 200, data: { existing: false } }
                queueMicrotask(() =>
                    details.onload({
                        status: 200,
                        responseHeaders: "Content-Type: application/json\r\n",
                        responseText: JSON.stringify(body),
                        finalUrl: details.url
                    })
                )
                return { abort() {} }
            }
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

    try {
        const source = readFileSync("dist/userscript/ginsmooc.user.js", "utf8")
        runInNewContext(source, context, { filename: "ginsmooc.user.js" })
        const styleEl = document.getElementById("GinsMooc-style")
        assert.notEqual(styleEl, null)
        assert.match(styleEl.textContent, /#GinsMooc/)

        await waitUntil(() => document.getElementById("GinsMooc-status").textContent.includes("更新流提前断开"))
        assert.equal(document.querySelector("#GinsMooc-notice b").textContent, "notice")
        assert.equal(
            gmRequests.every((r) => r.anonymous === true && r.redirect === "error"),
            true
        )
    } finally {
        ;(eventListeners.get("pagehide") || []).forEach((fn) => fn({}))
        for (const id of intervals) clearInterval(id)
        for (const id of timeouts) clearTimeout(id)
    }
})

test("userscript/runtime: delayed unsupported-stream retry respects stay/cancel/hashchange/pushState", async (t) => {
    const href = "https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987"
    const unsupported = "Unsupported responseType: stream"
    const done = {
        status: 200,
        readyState: 4,
        responseHeaders: "Content-Type: text/event-stream\r\n",
        responseText: 'data: {"total":1,"finished":1}\n\n'
    }

    for (const action of ["stay", "cancel", "hashchange", "pushState"]) {
        const f = userscriptFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) =>
                Response.json({
                    status: 200,
                    data: url.includes("/notice/") ? { id: 1, content: "ok" } : { existing: false }
                }),
            { deferExecute: true }
        )
        t.after(() => f.close())
        const original = f.context.GM_xmlhttpRequest
        const attempts = []
        f.context.GM_xmlhttpRequest = (d) => {
            if (!d.url.includes("/refresh/")) return original(d)
            const tid = f.context.location.href.split("tid=")[1]
            const path = new URL(d.url).pathname
            attempts.push([tid, path, d.responseType || "text"])
            queueMicrotask(() => {
                if (!d.responseType || path !== "/api/mooc/course/refresh/987") {
                    return d.onload({ ...done, finalUrl: d.url })
                }
                if (action === "pushState") f.pushState(href.replace("987", "456"))
                if (action === "hashchange") f.navigate(href.replace("987", "456"))
                if (action === "cancel") f.click("GinsMooc-cancel")
                d.onerror({ status: 0, error: unsupported })
                d.onloadend({ status: 0, readyState: 4 })
            })
            return {
                abort() {
                    d.onabort()
                }
            }
        }
        f.execute()
        await flush()
        const oldCourseAttempts = attempts.filter(([, p]) => p === "/api/mooc/course/refresh/987")
        const expectedOld = [["987", "/api/mooc/course/refresh/987", "stream"]]
        if (action === "stay") expectedOld.push(["987", "/api/mooc/course/refresh/987", "text"])
        assert.deepEqual(oldCourseAttempts, expectedOld, `unexpected old-course attempts for action=${action}`)
        if (action === "hashchange" || action === "pushState") {
            assert.deepEqual(
                attempts.filter(([, p]) => p === "/api/mooc/course/refresh/456"),
                [["456", "/api/mooc/course/refresh/456", "stream"]],
                `navigating via ${action} should start fresh refresh for the new course without retrying old course`
            )
        } else {
            assert.deepEqual(attempts, expectedOld, `unexpected attempts for action=${action}`)
        }
        if (action === "stay") assert.match(f.document.getElementById("GinsMooc-status").textContent, /更新完成/)
    }
})

test("userscript/gmFetch: strict SSE fallback gating rejects non-responseType errors, response evidence, DONE headers, sync throw after headers, and double-trigger", async (t) => {
    const href = "https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987"
    const unsupported = "Unsupported responseType: stream"
    const head = { status: 200, readyState: 2, responseHeaders: "Content-Type: text/event-stream\r\n" }
    const done = { ...head, readyState: 4, responseText: 'data: {"total":1,"finished":1}\n\n' }
    const operation = { operation: "refreshCourse", params: { tid: 987 } }

    const prevLocation = globalThis.location
    globalThis.location = new URL(href)
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    const cases = [
        [
            "local readyState 4 with no response evidence falls back once",
            (d) => queueMicrotask(() => d.onerror({ status: 0, readyState: 4, loaded: 0, error: unsupported })),
            true
        ],
        [
            "network stream identifier",
            (d) => queueMicrotask(() => d.onerror({ error: "Invalid HTTP/2 stream ID" })),
            false
        ],
        [
            "HTTP 403 error object with stream statusText",
            (d) =>
                queueMicrotask(() =>
                    d.onerror({
                        status: 403,
                        readyState: 4,
                        statusText: "Invalid stream token",
                        responseText: "Forbidden"
                    })
                ),
            false
        ],
        [
            "body/loaded in error object despite unsupported responseType message",
            (d) =>
                queueMicrotask(() =>
                    d.onerror({
                        status: 0,
                        readyState: 4,
                        loaded: 7,
                        responseText: "partial",
                        error: unsupported
                    })
                ),
            false
        ],
        [
            "DONE with headers before error",
            (d) =>
                queueMicrotask(() => {
                    d.onreadystatechange({ ...head, readyState: 4 })
                    d.onerror({ error: unsupported })
                }),
            false
        ],
        [
            "sync throw after headers",
            (d) => {
                d.onreadystatechange(head)
                throw new TypeError(unsupported)
            },
            false
        ],
        [
            "both callback and sync throw triggers single retry",
            (d) => {
                d.onerror({ error: unsupported })
                throw new TypeError(unsupported)
            },
            true
        ],
        [
            "WebIDL XMLHttpRequestResponseType enum error falls back once",
            () => {
                throw new TypeError(
                    "The provided value 'stream' is not a valid enum value of type XMLHttpRequestResponseType."
                )
            },
            true
        ],
        [
            "permission error with parenthetical responseType context",
            (d) =>
                queueMicrotask(() =>
                    d.onerror({ error: "Permission denied: invalid @connect rule (responseType: stream)" })
                ),
            false
        ],
        [
            "cross-field certificate error plus responseType reason",
            (d) => queueMicrotask(() => d.onerror({ error: "Invalid certificate", reason: "responseType=stream" })),
            false
        ],
        [
            "cross-field invalid URL plus responseType reason",
            (d) => queueMicrotask(() => d.onerror({ error: "Invalid URL", reason: "responseType: stream" })),
            false
        ],
        [
            "structured object response evidence despite unsupported message",
            (d) =>
                queueMicrotask(() => d.onerror({ error: unsupported, status: 0, response: { message: "Forbidden" } })),
            false
        ],
        [
            "typed array response evidence despite unsupported message",
            (d) => queueMicrotask(() => d.onerror({ error: unsupported, status: 0, response: new Uint8Array([1]) })),
            false
        ]
    ]

    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
        for (const [label, first, fallbackAllowed] of cases) {
            const modes = []
            const send = createUserscriptTransport(
                createGmFetcher((d) => {
                    modes.push(d.responseType || "text")
                    if (modes.length === 1) first(d)
                    else queueMicrotask(() => d.onload({ ...done, finalUrl: d.url }))
                    return {
                        abort() {
                            d.onabort()
                        }
                    }
                })
            )
            const outcomes = []
            for (let i = 0; i < 2; ++i) {
                const task = send(operation).then(
                    () => "ok",
                    (err) => err.message
                )
                await flush()
                t.mock.timers.tick(120000)
                outcomes.push(await task)
            }
            const expected = fallbackAllowed ? ["stream", "text", "text"] : ["stream", "stream"]
            assert.deepEqual(modes, expected, `${label}: ${JSON.stringify({ modes, outcomes })}`)
            assert.equal(outcomes[1], "ok", label)
            if (fallbackAllowed) assert.equal(outcomes[0], "ok", label)
            else assert.doesNotMatch(outcomes[0], /^ok$|超时/, `${label}: ${outcomes[0]}`)
        }
    } finally {
        t.mock.timers.reset()
    }
})

test("userscript/gmFetch: handles Promise-returning GM.xmlHttpRequest (callback+Promise and Promise-only for JSON and SSE) with zero unhandled rejections", async (t) => {
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    t.after(() => process.off("unhandledRejection", onUnhandled))

    // 1. JSON callback+Promise failure: zero unhandled rejections
    const jsonCbPromiseFetcher = createGmFetcher((d) => {
        const err = new Error("net::ERR_FAILED")
        queueMicrotask(() => d.onerror?.(err))
        const p = Promise.reject(err)
        p.abort = () => {}
        return p
    })
    await assert.rejects(
        performRequest({ operation: "getAnnouncement" }, new AbortController().signal, () => {}, jsonCbPromiseFetcher),
        /网络请求失败/
    )

    // 2. JSON Promise-only success (no callbacks fired)
    const jsonPromiseOnlySuccess = createGmFetcher((d) =>
        Promise.resolve({
            status: 200,
            responseHeaders: "Content-Type: application/json\r\n",
            responseText: JSON.stringify({ status: 200, data: "promise-ok" }),
            finalUrl: d.url
        })
    )
    const jsonMsgs = []
    await performRequest(
        { operation: "getAnnouncement" },
        new AbortController().signal,
        (m) => jsonMsgs.push(m),
        jsonPromiseOnlySuccess
    )
    assert.equal(jsonMsgs[0].value.data, "promise-ok")

    // 3. JSON Promise-only failure (no callbacks fired): fails fast without waiting for timeout
    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
        const jsonPromiseOnlyFail = createGmFetcher(() => Promise.reject(new Error("net::ERR_CONNECTION_REFUSED")))
        await assert.rejects(
            performRequest(
                { operation: "getAnnouncement" },
                new AbortController().signal,
                () => {},
                jsonPromiseOnlyFail
            ),
            /网络请求失败/
        )

        // 4. JSON Promise handle with attached .abort() invokes abort and swallows subsequent rejection
        let promiseAborts = 0
        let rejectPending
        const jsonPromiseAbort = createGmFetcher(() => {
            const p = new Promise((_, reject) => {
                rejectPending = reject
            })
            p.abort = () => {
                promiseAborts++
                rejectPending(new Error("aborted"))
            }
            return p
        })
        const abortCtrl = new AbortController()
        const pendingJson = performRequest(
            { operation: "getAnnouncement" },
            abortCtrl.signal,
            () => {},
            jsonPromiseAbort
        )
        abortCtrl.abort()
        await assert.rejects(pendingJson, /取消|超时/)
        assert.equal(promiseAborts, 1)

        // 5. SSE callback+Promise failure: zero unhandled rejections
        const sseCbPromiseFail = createGmFetcher((d) => {
            const err = new Error("net::ERR_FAILED")
            queueMicrotask(() => d.onerror?.(err))
            const p = Promise.reject(err)
            p.abort = () => {}
            return p
        })
        await assert.rejects(
            performRequest(
                { operation: "refreshCourse", params: { tid: 60 } },
                new AbortController().signal,
                () => {},
                sseCbPromiseFail
            ),
            /网络请求失败/
        )

        // 6. SSE Promise-only success (no callbacks fired)
        const ssePromiseOnlySuccess = createGmFetcher((d) =>
            Promise.resolve({
                status: 200,
                responseHeaders: "Content-Type: text/event-stream\r\n",
                responseText: 'data: {"total":1,"finished":1}\n\n',
                finalUrl: d.url
            })
        )
        const sseMsgs = []
        await performRequest(
            { operation: "refreshCourse", params: { tid: 61 } },
            new AbortController().signal,
            (m) => sseMsgs.push(m),
            ssePromiseOnlySuccess
        )
        assert.deepEqual(
            sseMsgs.map((m) => m.type),
            ["progress", "done"]
        )

        // 7. SSE Promise-only unsupported-stream rejection retries once and succeeds
        const retryModes = []
        const ssePromiseRetry = createGmFetcher((d) => {
            retryModes.push(d.responseType || "text")
            if (d.responseType === "stream") {
                return Promise.reject({ error: "Unsupported responseType: stream" })
            }
            return Promise.resolve({
                status: 200,
                responseHeaders: "Content-Type: text/event-stream\r\n",
                responseText: 'data: {"total":1,"finished":1}\n\n',
                finalUrl: d.url
            })
        })
        const sseRetryMsgs = []
        await performRequest(
            { operation: "refreshCourse", params: { tid: 62 } },
            new AbortController().signal,
            (m) => sseRetryMsgs.push(m),
            ssePromiseRetry
        )
        assert.deepEqual(retryModes, ["stream", "text"])
        assert.deepEqual(
            sseRetryMsgs.map((m) => m.type),
            ["progress", "done"]
        )

        // 8. SSE Promise-only generic failure fails immediately without retry or hanging to 120s timeout
        let sseFailCalls = 0
        const ssePromiseFail = createGmFetcher(() => {
            sseFailCalls++
            return Promise.reject(new Error("net::ERR_CONNECTION_RESET"))
        })
        await assert.rejects(
            performRequest(
                { operation: "refreshCourse", params: { tid: 63 } },
                new AbortController().signal,
                () => {},
                ssePromiseFail
            ),
            /网络请求失败/
        )
        assert.equal(sseFailCalls, 1)
    } finally {
        t.mock.timers.reset()
    }

    await flush()
    assert.deepEqual(unhandled, [], "expected zero unhandledRejection events")
})

test("userscript/gmFetch: Promise-delivered live native SSE stream (with/without readyState, headers-before-Promise) and late rejection after onload", async (t) => {
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    t.after(() => process.off("unhandledRejection", onUnhandled))

    const head = { readyState: 2, status: 200, responseHeaders: "Content-Type: text/event-stream\r\n" }
    const data = 'data: {"total":1,"finished":1}\r\n\r\n'
    const modes = [
        "headers in Promise",
        "live without readyState",
        "headers before Promise",
        "onload then resolve",
        "onload then reject"
    ]

    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
        for (const mode of modes) {
            let cancelled = 0
            let delivered = false
            const seenModes = []
            const events = []
            const fetcher = createGmFetcher((d) => {
                seenModes.push(d.responseType || "text")
                let controller
                const response = new ReadableStream({
                    start(c) {
                        controller = c
                    },
                    cancel() {
                        cancelled++
                    }
                })
                const deliver = () => {
                    if (cancelled) return
                    controller.enqueue(new TextEncoder().encode(data))
                    controller.close()
                    delivered = true
                }
                if (mode.startsWith("onload")) {
                    const final = { ...head, readyState: 4, response, finalUrl: d.url }
                    deliver()
                    d.onload?.(final)
                    d.onloadend?.(final)
                    return mode.endsWith("reject")
                        ? Promise.reject(new Error("late rejection"))
                        : Promise.resolve(final)
                }
                if (mode === "headers before Promise") {
                    d.onreadystatechange?.({ ...head, finalUrl: d.url })
                }
                setImmediate(deliver)
                const result = { ...head, response, finalUrl: d.url }
                if (mode === "live without readyState") delete result.readyState
                return Promise.resolve(result)
            })

            const job = performRequest(
                { operation: "refreshCourse", params: { tid: 70 } },
                new AbortController().signal,
                (m) => events.push(m.type),
                fetcher
            )
            await flush()
            await flush()
            await flush()
            t.mock.timers.tick(30_000)
            await job
            assert.deepEqual(seenModes, ["stream"], mode)
            assert.deepEqual(events, ["progress", "done"], mode)
            assert.equal(delivered, true, mode)
            assert.equal(cancelled, 0, mode)
        }
    } finally {
        t.mock.timers.reset()
    }
    await flush()
    assert.deepEqual(unhandled, [], "expected zero unhandledRejection events")
})

test("userscript/gmFetch: retains redirect, Content-Length and loaded rejections across readyState 2/3/4 for JSON and SSE", async (t) => {
    const prevLocation = globalThis.location
    globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987")
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    const jsonDone = { readyState: 4, status: 200, responseText: '{"status":200,"data":"ok"}' }
    const sseDone = {
        readyState: 4,
        status: 200,
        responseHeaders: "Content-Type: text/event-stream\r\n",
        responseText: 'data: {"total":1,"finished":1}\r\n\r\n'
    }
    const operations = [
        ["JSON", { operation: "getAnnouncement" }, jsonDone],
        ["SSE", { operation: "refreshCourse", params: { tid: 987 } }, sseDone]
    ]

    for (const [label, operation, final] of operations) {
        for (const state of [2, 3, 4]) {
            const outcomes = []
            for (const mode of ["onload", "Promise"]) {
                for (const evidence of [
                    { finalUrl: "https://redirect.invalid/" },
                    { responseHeaders: `Content-Length: ${MAX_RESPONSE_BYTES + 1}\r\n` },
                    { loaded: MAX_RESPONSE_BYTES + 1 }
                ]) {
                    const send = createUserscriptTransport(
                        createGmFetcher((d) => {
                            queueMicrotask(() => {
                                d.onreadystatechange?.({ readyState: state, status: 200, ...evidence })
                                if (mode === "onload") d.onload?.(final)
                            })
                            return mode === "Promise" ? Promise.resolve(final) : { abort() {} }
                        })
                    )
                    outcomes.push(
                        await send(operation).then(
                            () => "accepted",
                            (err) => err.message
                        )
                    )
                }
            }
            const expected = ["请求被重定向，已拒绝", "响应过大", "响应过大"]
            assert.deepEqual(outcomes, [...expected, ...expected], `${label} readyState ${state}`)
        }
    }
})

test("userscript/gmFetch: aborts returned handle exactly once after synchronous or asynchronous over-limit progress for JSON and SSE", async (t) => {
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    t.after(() => process.off("unhandledRejection", onUnhandled))

    const prevLocation = globalThis.location
    globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987")
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    const operations = [
        ["JSON", { operation: "getAnnouncement" }],
        ["SSE", { operation: "refreshCourse", params: { tid: 987 } }]
    ]

    for (const [label, operation] of operations) {
        for (const synchronous of [false, true]) {
            let live = 0
            let aborted = 0
            const send = createUserscriptTransport(
                createGmFetcher((d) => {
                    live++
                    let rejectHandle
                    const p = new Promise((_, fail) => {
                        rejectHandle = fail
                    })
                    p.abort = () => {
                        live--
                        aborted++
                        rejectHandle(new Error("stopped"))
                    }
                    const exceed = () => d.onprogress?.({ readyState: 3, status: 200, loaded: MAX_RESPONSE_BYTES + 1 })
                    if (synchronous) exceed()
                    else queueMicrotask(exceed)
                    return p
                })
            )
            for (let i = 0; i < 3; i++) {
                await assert.rejects(send(operation), /响应过大/, `${label} sync=${synchronous} #${i}`)
            }
            await flush()
            assert.deepEqual({ live, aborted }, { live: 0, aborted: 3 }, `${label} sync=${synchronous}`)
        }
    }
    assert.deepEqual(unhandled, [], "expected zero unhandledRejection events")
})

test("userscript/gmFetch: rejects camelCase DOMException names, state/timing phrases, and primitive response payloads while keeping positive enum/list fallbacks", async (t) => {
    const prevLocation = globalThis.location
    globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987")
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    const unsupported = "Unsupported responseType: stream"
    const done = {
        readyState: 4,
        status: 200,
        responseHeaders: "Content-Type: text/event-stream\r\n",
        responseText: 'data: {"total":1,"finished":1}\r\n\r\n'
    }
    const operation = { operation: "refreshCourse", params: { tid: 987 } }

    const cases = [
        // Positive controls
        ["status 0 unsupported message", () => ({ status: 0, readyState: 4, error: unsupported }), true],
        [
            "WebIDL XMLHttpRequestResponseType enum error",
            () =>
                new TypeError(
                    "The provided value 'stream' is not a valid enum value of type XMLHttpRequestResponseType."
                ),
            true
        ],
        ["quoted responseType stream not supported", () => new Error("responseType 'stream' is not supported"), true],
        [
            "responseType must be one of allowed values",
            () => new Error("responseType must be one of text, json, blob, arraybuffer, document"),
            true
        ],
        ["NotSupportedError with unsupported message", () => new DOMException(unsupported, "NotSupportedError"), true],
        [
            "empty string response payload still allows fallback",
            () => ({ status: 0, readyState: 4, response: "", error: unsupported }),
            true
        ],
        // Negative controls: state/timing phrases
        [
            "InvalidStateError changed after send()",
            () => new DOMException("responseType cannot be changed after send()", "InvalidStateError"),
            false
        ],
        ["plain Error must be set before send()", () => new Error("responseType must be set before send()"), false],
        [
            "plain Error cannot be changed after send()",
            () => new Error("responseType cannot be changed after send()"),
            false
        ],
        [
            "plain Error loading state",
            () => new Error("responseType 'stream' is not supported in loading state"),
            false
        ],
        // Negative controls: disallowed camelCase DOMException names even with unsupported message
        ["AbortError + unsupported message", () => new DOMException(unsupported, "AbortError"), false],
        ["TimeoutError + unsupported message", () => new DOMException(unsupported, "TimeoutError"), false],
        ["NetworkError + unsupported message", () => new DOMException(unsupported, "NetworkError"), false],
        ["SecurityError + unsupported message", () => new DOMException(unsupported, "SecurityError"), false],
        ["InvalidStateError + unsupported message", () => new DOMException(unsupported, "InvalidStateError"), false],
        ["NotAllowedError + unsupported message", () => new DOMException(unsupported, "NotAllowedError"), false],
        ["QuotaExceededError + unsupported message", () => new DOMException(unsupported, "QuotaExceededError"), false],
        // Negative controls: primitive non-empty response payloads
        [
            "primitive response 42 treated as response evidence",
            () => ({ status: 0, readyState: 4, response: 42, error: unsupported }),
            false
        ],
        [
            "primitive response false treated as response evidence",
            () => ({ status: 0, readyState: 4, response: false, error: unsupported }),
            false
        ],
        [
            "primitive response 0 treated as response evidence",
            () => ({ status: 0, readyState: 4, response: 0, error: unsupported }),
            false
        ]
    ]

    for (const channel of ["onerror", "throw", "Promise"]) {
        for (const [label, makeError, fallbackAllowed] of cases) {
            const modes = []
            const send = createUserscriptTransport(
                createGmFetcher((d) => {
                    modes.push(d.responseType || "text")
                    if (modes.length > 1) {
                        queueMicrotask(() => d.onload?.({ ...done, finalUrl: d.url }))
                        return { abort() {} }
                    }
                    const failure = makeError()
                    if (channel === "throw") throw failure
                    if (channel === "Promise") return Promise.reject(failure)
                    queueMicrotask(() => {
                        d.onerror?.(failure)
                        d.onloadend?.({ readyState: 4, status: 0 })
                    })
                    return { abort() {} }
                })
            )
            const firstOutcome = await send(operation).then(
                () => "ok",
                (err) => err.message
            )
            const secondOutcome = await send(operation).then(
                () => "ok",
                (err) => err.message
            )
            const expected = fallbackAllowed ? ["stream", "text", "text"] : ["stream", "stream"]
            assert.deepEqual(modes, expected, `${channel} / ${label}: ${JSON.stringify({ modes, firstOutcome })}`)
            assert.equal(secondOutcome, "ok", `${channel} / ${label}`)
            if (fallbackAllowed) assert.equal(firstOutcome, "ok", `${channel} / ${label}`)
            else assert.notEqual(firstOutcome, "ok", `${channel} / ${label}`)
        }
    }
})

test("userscript/gmFetch: rejects mismatched finalUrl on error object across onerror/throw/Promise while allowing matching finalUrl fallback", async (t) => {
    const prevLocation = globalThis.location
    globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987")
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    const unsupported = "Unsupported responseType: stream"
    const redirectedUrl = "https://redirect.invalid/changed"
    const done = {
        readyState: 4,
        status: 200,
        responseHeaders: "Content-Type: text/event-stream\r\n",
        responseText: 'data: {"total":1,"finished":1}\r\n\r\n'
    }
    const operation = { operation: "refreshCourse", params: { tid: 987 } }

    for (const channel of ["onerror", "throw", "Promise"]) {
        // 1. Mismatched finalUrl on error object itself: immediate redirect failure, no retry, no cache
        const redirectModes = []
        const redirectSend = createUserscriptTransport(
            createGmFetcher((d) => {
                redirectModes.push(d.responseType || "text")
                if (redirectModes.length > 1) {
                    queueMicrotask(() => d.onload?.({ ...done, finalUrl: d.url }))
                    return { abort() {} }
                }
                const failure = { readyState: 4, status: 0, finalUrl: redirectedUrl, error: unsupported }
                if (channel === "throw") throw failure
                if (channel === "Promise") return Promise.reject(failure)
                queueMicrotask(() => {
                    d.onerror?.(failure)
                    d.onloadend?.({ readyState: 4, status: 0 })
                })
                return { abort() {} }
            })
        )
        await assert.rejects(redirectSend(operation), /请求被重定向，已拒绝/, `redirect on error (${channel})`)
        await redirectSend(operation)
        assert.deepEqual(redirectModes, ["stream", "stream"], `no fallback or cache on redirect (${channel})`)

        // 2. Matching finalUrl on error object itself: positive control still allows single fallback retry
        const sameUrlModes = []
        const sameUrlSend = createUserscriptTransport(
            createGmFetcher((d) => {
                sameUrlModes.push(d.responseType || "text")
                if (sameUrlModes.length > 1) {
                    queueMicrotask(() => d.onload?.({ ...done, finalUrl: d.url }))
                    return { abort() {} }
                }
                const failure = { readyState: 4, status: 0, finalUrl: d.url, error: unsupported }
                if (channel === "throw") throw failure
                if (channel === "Promise") return Promise.reject(failure)
                queueMicrotask(() => {
                    d.onerror?.(failure)
                    d.onloadend?.({ readyState: 4, status: 0 })
                })
                return { abort() {} }
            })
        )
        await sameUrlSend(operation)
        await sameUrlSend(operation)
        assert.deepEqual(sameUrlModes, ["stream", "text", "text"], `same finalUrl fallback (${channel})`)
    }
})

test("userscript/gmFetch: re-checks signal abort and navigation guard after custom beforeSend hook (reentrancy)", async (t) => {
    const prevLocation = globalThis.location
    globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987")
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    // 1. beforeSend aborts controller and returns undefined -> 0 GM calls
    let abortCalls = 0
    const ctrl = new AbortController()
    const abortFetcher = createGmFetcher(
        () => {
            abortCalls++
            return { abort() {} }
        },
        {
            beforeSend() {
                ctrl.abort()
                return undefined
            }
        }
    )
    await assert.rejects(
        performRequest({ operation: "getAnnouncement" }, ctrl.signal, () => {}, abortFetcher),
        /取消|超时/
    )
    assert.equal(abortCalls, 0)

    // 2. beforeSend changes location.href on retry (returns undefined) -> blocks second GM call
    let retryCalls = 0
    const navTransport = createUserscriptTransport(
        createGmFetcher(
            (d) => {
                retryCalls++
                queueMicrotask(() => d.onerror?.({ status: 0, error: "Unsupported responseType: stream" }))
                return { abort() {} }
            },
            {
                beforeSend() {
                    if (retryCalls >= 1) {
                        globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=456")
                    }
                    return undefined
                }
            }
        )
    )
    await assert.rejects(navTransport({ operation: "refreshCourse", params: { tid: 987 } }), /导航/)
    assert.equal(retryCalls, 1)
})

test("userscript/gmFetch: enforces affirmative unsupported-responseType allowlist and rejects bare invalid, state/timing phrasing, and serialized disallowed error names", async (t) => {
    const prevLocation = globalThis.location
    globalThis.location = new URL("https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987")
    t.after(() => {
        if (prevLocation === undefined) delete globalThis.location
        else globalThis.location = prevLocation
    })

    const done = {
        readyState: 4,
        status: 200,
        responseHeaders: "Content-Type: text/event-stream\r\n",
        responseText: 'data: {"total":1,"finished":1}\r\n\r\n'
    }
    const operation = { operation: "refreshCourse", params: { tid: 987 } }

    const cases = [
        // Positive affirmative controls
        ["Unsupported responseType (bare)", () => new Error("Unsupported responseType"), true],
        ["Unsupported responseType: stream", () => new Error("Unsupported responseType: stream"), true],
        [
            "WebIDL XMLHttpRequestResponseType enum",
            () =>
                new TypeError(
                    "The provided value 'stream' is not a valid enum value of type XMLHttpRequestResponseType."
                ),
            true
        ],
        ["responseType 'stream' is not supported", () => new Error("responseType 'stream' is not supported"), true],
        [
            "responseType must be one of allowed list",
            () => new Error("responseType must be one of text, json, blob, arraybuffer, document"),
            true
        ],
        ["Invalid responseType: stream", () => new Error("Invalid responseType: stream"), true],
        ["Invalid value 'stream' for responseType", () => new Error("Invalid value 'stream' for responseType"), true],
        ["responseType 'stream' is invalid", () => new Error("responseType 'stream' is invalid"), true],
        ["Chinese unsupported responseType: stream", () => ({ status: 0, error: "不支持 responseType: stream" }), true],
        // Negative controls: bare invalid, post-send / current-state phrasing, serialized disallowed error names
        [
            "responseType is invalid once send() has been called",
            () => new Error("responseType is invalid once send() has been called"),
            false
        ],
        [
            "responseType is invalid in the current state",
            () => new Error("responseType is invalid in the current state"),
            false
        ],
        [
            "Invalid responseType in the current state",
            () => new Error("Invalid responseType in the current state"),
            false
        ],
        [
            "bare responseType is invalid without stream or enum",
            () => new Error("responseType is invalid for this request"),
            false
        ],
        ["bare Invalid responseType without stream", () => new Error("Invalid responseType"), false],
        ["bare Chinese invalid responseType", () => ({ status: 0, error: "无效的 responseType" }), false],
        [
            "serialized QuotaExceededError with unsupported text",
            () => ({ status: 0, error: "QuotaExceededError: Unsupported responseType: stream" }),
            false
        ],
        [
            "serialized InvalidStateError with unsupported text",
            () => ({ status: 0, error: "InvalidStateError: Unsupported responseType: stream" }),
            false
        ],
        [
            "serialized AbortError with unsupported text",
            () => ({ status: 0, error: "AbortError: Unsupported responseType: stream" }),
            false
        ],
        [
            "Invalid responseType: stream in the current state",
            () => new Error("Invalid responseType: stream in the current state"),
            false
        ]
    ]

    for (const channel of ["onerror", "throw", "Promise"]) {
        for (const [label, makeError, fallbackAllowed] of cases) {
            const modes = []
            const send = createUserscriptTransport(
                createGmFetcher((d) => {
                    modes.push(d.responseType || "text")
                    if (modes.length > 1) {
                        queueMicrotask(() => d.onload?.({ ...done, finalUrl: d.url }))
                        return { abort() {} }
                    }
                    const failure = makeError()
                    if (channel === "throw") throw failure
                    if (channel === "Promise") return Promise.reject(failure)
                    queueMicrotask(() => {
                        d.onerror?.(failure)
                        d.onloadend?.({ readyState: 4, status: 0 })
                    })
                    return { abort() {} }
                })
            )
            const firstOutcome = await send(operation).then(
                () => "ok",
                (err) => err.message
            )
            const secondOutcome = await send(operation).then(
                () => "ok",
                (err) => err.message
            )
            const expected = fallbackAllowed ? ["stream", "text", "text"] : ["stream", "stream"]
            assert.deepEqual(modes, expected, `${channel} / ${label}: ${JSON.stringify({ modes, firstOutcome })}`)
            assert.equal(secondOutcome, "ok", `${channel} / ${label}`)
            if (fallbackAllowed) assert.equal(firstOutcome, "ok", `${channel} / ${label}`)
            else assert.notEqual(firstOutcome, "ok", `${channel} / ${label}`)
        }
    }
})

test("userscript/runtime: propagates redirect or size failures immediately after terminal text progress chunk", async (t) => {
    const unhandled = []
    const onUnhandled = (reason) => unhandled.push(reason)
    process.on("unhandledRejection", onUnhandled)
    t.after(() => process.off("unhandledRejection", onUnhandled))

    const page = "https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987"
    const html = '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>'
    const head = { readyState: 2, status: 200, responseHeaders: "Content-Type: text/event-stream\r\n" }
    const terminal = 'data: {"total":1,"finished":1}\r\n\r\n'
    const done = { ...head, readyState: 4, responseText: terminal }
    const changed = "https://redirect.invalid/changed"

    const scenarios = [
        ["ordinary completion", "success", "课程更新完成"],
        ["redirect onerror after terminal progress", "onerror", "请求被重定向，已拒绝"],
        ["redirect Promise rejection after terminal progress", "reject", "请求被重定向，已拒绝"],
        ["size limit onprogress after terminal progress", "limit", "响应过大"],
        ["redirect onload after terminal progress", "onload-redirect", "请求被重定向，已拒绝"]
    ]

    for (const fallback of [false, true]) {
        for (const [label, event, expected] of scenarios) {
            const modern = event === "reject"
            const f = userscriptFixture(
                html,
                page,
                () => {
                    throw new Error("Unexpected page fetch")
                },
                { deferExecute: true }
            )
            t.after(() => f.close())
            const modes = []
            let details
            let rejectRequest
            let aborts = 0
            const invoke = (d) => {
                if (!d.url.includes("/refresh/")) {
                    const data = d.url.includes("/notice/") ? { id: 1, content: "offline" } : { existing: false }
                    const reply = {
                        readyState: 4,
                        status: 200,
                        finalUrl: d.url,
                        responseText: JSON.stringify({ status: 200, data })
                    }
                    if (modern) return Promise.resolve(reply)
                    queueMicrotask(() => d.onload(reply))
                    return { abort() {} }
                }
                modes.push(d.responseType || "text")
                if (fallback && modes.length === 1) {
                    const failure = { status: 0, error: "Unsupported responseType: stream" }
                    if (modern) return Promise.reject(failure)
                    queueMicrotask(() => d.onerror(failure))
                    return { abort() {} }
                }
                if (modes.length > (fallback ? 2 : 1)) {
                    const reply = { ...done, finalUrl: d.url }
                    if (modern) return Promise.resolve(reply)
                    queueMicrotask(() => d.onload(reply))
                    return { abort() {} }
                }
                details = d
                d.onreadystatechange({ ...head })
                const handle = modern
                    ? new Promise((_, reject) => {
                          rejectRequest = reject
                      })
                    : {}
                handle.abort = () => {
                    aborts++
                }
                return handle
            }
            if (modern) {
                delete f.context.GM_xmlhttpRequest
                f.context.GM = { xmlHttpRequest: invoke }
            } else {
                f.context.GM_xmlhttpRequest = invoke
            }
            f.execute()
            await flush()
            assert.ok(details, `expected details for fallback=${fallback} / ${label}`)
            details.onprogress({ ...head, readyState: 3, responseText: terminal })
            const redirectError = { readyState: 4, status: 0, finalUrl: changed, error: "request failed" }
            if (event === "onerror") details.onerror(redirectError)
            else if (event === "reject") rejectRequest(redirectError)
            else if (event === "limit") details.onprogress({ ...head, readyState: 3, loaded: MAX_RESPONSE_BYTES + 1 })
            else if (event === "onload-redirect") details.onload({ ...done, finalUrl: changed })
            else details.onload({ ...done, finalUrl: details.url })
            await flush()
            const firstStatus = f.document.getElementById("GinsMooc-status").textContent
            assert.equal(firstStatus, expected, `fallback=${fallback} / ${label}`)
            assert.equal(f.document.getElementById("GinsMooc-check").disabled, false, `slot released (${label})`)
            if (event !== "success") assert.equal(aborts, 1, `handle aborted once (${label})`)
            // Subsequent click must succeed and preserve cached fallback mode
            f.click("GinsMooc-check")
            await flush()
            assert.equal(f.document.getElementById("GinsMooc-status").textContent, "课程更新完成")
            assert.deepEqual(modes, fallback ? ["stream", "text", "text"] : ["stream", "stream"])
        }
    }
    await flush()
    assert.deepEqual(unhandled, [], "expected zero unhandledRejection events")
})

test("userscript/gmFetch: DONE and loadend catch up only unread verified text and respect terminal errors", async (t) => {
    const previous = globalThis.location
    globalThis.location = { href: "https://www.icourse163.org/mooc/main/newExam?aid=1&eid=2" }
    t.after(() => {
        globalThis.location = previous
    })
    const head = { readyState: 2, status: 200, responseHeaders: "Content-Type: text/event-stream\r\n" }
    const prefix = 'data: {"total":2,"finished":1,"msg":null}\r\n\r\n'
    const text = prefix + 'event: ping\rdata: pong\r\rdata: {"status":200}\r\r'
    for (const mode of ["done", "loadend", "both", "loadendOnly", "redirect", "limit", "error", "badStatus"]) {
        const progress = []
        const fetcher = createGmFetcher((d) => {
            const done = { ...head, readyState: 4, responseText: text, finalUrl: d.url }
            if (mode !== "loadendOnly") {
                d.onreadystatechange(head)
                d.onprogress({ ...head, readyState: 3, responseText: prefix })
                if (mode !== "loadend") d.onreadystatechange(done)
            }
            if (mode === "error") d.onerror({ error: "failed" })
            else if (mode === "redirect") d.onloadend({ ...done, finalUrl: "https://evil.invalid/" })
            else if (mode === "limit") d.onloadend({ ...done, loaded: MAX_RESPONSE_BYTES + 1 })
            else if (mode === "badStatus") d.onloadend({ ...done, status: 503 })
            else d.onloadend(mode === "done" ? undefined : done)
            return { abort() {} }
        })
        const job = createUserscriptTransport(fetcher)(
            { operation: "refreshCourse", params: { tid: 1 } },
            undefined,
            (p) => progress.push(p.finished)
        )
        if (mode === "error") await assert.rejects(job, /网络请求失败/)
        else if (mode === "limit") await assert.rejects(job, /响应过大/)
        else if (mode === "redirect") await assert.rejects(job, /重定向/)
        else if (mode === "badStatus") await assert.rejects(job, /503/)
        else {
            await job
            assert.deepEqual(progress, [1], mode)
        }
    }
    globalThis.location = { href: "https://www.icourse163.org/mooc/main/newExamExtra" }
    await assert.rejects(
        createUserscriptTransport(() => assert.fail("unexpected network"))({ operation: "getAnnouncement" }),
        /不支持/
    )
})
