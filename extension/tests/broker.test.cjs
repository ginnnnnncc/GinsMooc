/* eslint-env node, es2021 */
const { Response, ReadableStream, TextEncoder } = globalThis
const test = require("node:test")
const assert = require("node:assert/strict")
const {
    performRequest,
    createBroker,
    validSender,
    PORT_NAME,
    MAX_RESPONSE_BYTES
} = require("../.test-build/sources.cjs")
const tick = () => new Promise((resolve) => setImmediate(resolve))
const extensionId = "synthetic-extension"
function port(overrides = {}) {
    const messages = [],
        receivers = [],
        disconnectors = []
    return {
        name: PORT_NAME,
        sender: {
            id: extensionId,
            url: "https://www.icourse163.org/learn/synthetic#/quiz",
            frameId: 0,
            tab: { id: 1 }
        },
        messages,
        disconnected: false,
        postMessage: (value) => messages.push(value),
        onMessage: { addListener: (fn) => receivers.push(fn) },
        onDisconnect: { addListener: (fn) => disconnectors.push(fn) },
        receive: (message) => receivers.forEach((fn) => fn(message)),
        disconnect() {
            if (!this.disconnected) {
                this.disconnected = true
                disconnectors.forEach((fn) => fn())
            }
        },
        ...overrides
    }
}
function streamed(chunks, type = "text/event-stream") {
    return new Response(
        new ReadableStream({
            start(controller) {
                for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk))
                controller.close()
            }
        }),
        { headers: { "content-type": type } }
    )
}
test("broker: sender identity, frame, tab and URL validation, no network for rejected sender", () => {
    assert.equal(validSender(port(), extensionId), true)
    for (const p of [
        port({ name: "wrong" }),
        port({ sender: undefined }),
        port({ sender: { id: "other" } }),
        port({ sender: { ...port().sender, frameId: 1 } }),
        port({ sender: { ...port().sender, tab: undefined } }),
        port({ sender: { ...port().sender, url: "https://evil.invalid/learn/x" } })
    ]) {
        assert.equal(validSender(p, extensionId), false)
        createBroker(extensionId, () => {
            throw new Error("must not fetch")
        })(p)
        assert.equal(p.disconnected, true)
    }
})
test("broker: HTTP result without CORS headers, network errors and explicit HTTP failures", async () => {
    const messages = []
    await performRequest(
        { operation: "getAnnouncement" },
        new AbortController().signal,
        (m) => messages.push(m),
        async () => Response.json({ status: 200, data: "synthetic announcement" })
    )
    assert.equal(messages[0].type, "result")
    await assert.rejects(
        performRequest(
            { operation: "getAnnouncement" },
            new AbortController().signal,
            () => {},
            async () => new Response("failure", { status: 503 })
        ),
        /503/
    )
    await assert.rejects(
        performRequest(
            { operation: "getAnnouncement" },
            new AbortController().signal,
            () => {},
            async () => {
                throw new Error("synthetic offline")
            }
        ),
        /offline/
    )
})
test("broker: bounded JSON response and invalid schema are failures, not empty successes", async () => {
    for (const response of [
        new Response("x", { headers: { "content-length": String(MAX_RESPONSE_BYTES + 1) } }),
        new Response("x".repeat(MAX_RESPONSE_BYTES + 1)),
        Response.json({ status: 200, data: {} })
    ]) {
        await assert.rejects(
            performRequest(
                { operation: "getAnnouncement" },
                new AbortController().signal,
                () => {},
                async () => response
            )
        )
    }
})
test("broker: SSE split CRLF/multiline/comment handling, progress and terminal cancellation", async () => {
    const messages = []
    const response = streamed([
        ": keepalive\r",
        '\n\r\ndata: {"total":2,\r\ndata: "finished":1}\r',
        '\n\r\ndata: {"total":2,"finished":2}\r\n\r\n'
    ])
    await performRequest(
        { operation: "refreshCourse", params: { tid: 1 } },
        new AbortController().signal,
        (m) => messages.push(m),
        async () => response
    )
    assert.deepEqual(
        messages.map((m) => m.type),
        ["progress", "progress", "done"]
    )
    assert.equal(messages[0].value.finished, 1)
})
test("broker: SSE wrong type, malformed events, oversized event, early EOF and server error fail", async () => {
    for (const response of [
        streamed(["hello"], "text/plain"),
        streamed(["data: nope\n\n"]),
        streamed(["data: " + "x".repeat(65537)]),
        streamed(['data: {"total":2,"finished":1}\n\n']),
        streamed(['data: {"total":2,"finished":1,"status":400,"msg":"synthetic failure"}\n\n'])
    ]) {
        await assert.rejects(
            performRequest(
                { operation: "refreshCourse", params: { tid: 1 } },
                new AbortController().signal,
                () => {},
                async () => response
            )
        )
    }
})
test("broker: streaming abort cancels underlying reader", async () => {
    let cancelled = false
    const response = new Response(
        new ReadableStream({
            cancel() {
                cancelled = true
            }
        }),
        { headers: { "content-type": "text/event-stream" } }
    )
    const controller = new AbortController()
    const pending = performRequest(
        { operation: "refreshCourse", params: { tid: 1 } },
        controller.signal,
        () => {},
        async () => response
    )
    await tick()
    controller.abort()
    await assert.rejects(pending, /取消|超时/)
    assert.equal(cancelled, true)
})
test("broker: port disconnect aborts fetch, duplicate messages fail and tab/global concurrency bounded", async () => {
    const signals = []
    const fetcher = async (_, init) =>
        new Promise((_, reject) => {
            signals.push(init.signal)
            init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
        })
    const connect = createBroker(extensionId, fetcher)
    const p = port()
    connect(p)
    p.receive({ operation: "getAnnouncement" })
    await tick()
    p.disconnect()
    assert.equal(signals[0].aborted, true)
    const duplicate = port()
    connect(duplicate)
    duplicate.receive({ operation: "getAnnouncement" })
    duplicate.receive({ operation: "getAnnouncement" })
    assert.equal(duplicate.disconnected, true)
    assert.match(duplicate.messages[0].error, /一个请求/)
    const all = []
    for (let tab = 0; tab < 4; tab++)
        for (let i = 0; i < 2; i++) {
            const p = port({ sender: { ...port().sender, tab: { id: tab + 10 } } })
            connect(p)
            all.push(p)
        }
    const globalOverflow = port({ sender: { ...port().sender, tab: { id: 100 } } })
    connect(globalOverflow)
    assert.equal(globalOverflow.disconnected, true)
    all.forEach((p) => p.disconnect())
    const a = port(),
        b = port(),
        c = port()
    connect(a)
    connect(b)
    connect(c)
    assert.equal(c.disconnected, true)
    a.disconnect()
    b.disconnect()
    await tick()
})
test("broker: request timeout and SSE idle timeout using synthetic timers", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let signal
    const p = port()
    createBroker(
        extensionId,
        async (_, init) =>
            new Promise((_, reject) => {
                signal = init.signal
                signal.addEventListener("abort", () => reject(new Error("aborted")))
            })
    )(p)
    p.receive({ operation: "getAnnouncement" })
    t.mock.timers.tick(20_001)
    assert.equal(p.disconnected, true)
    assert.equal(signal.aborted, true)
    assert.match(p.messages[0].error, /超时/)
    let cancelled = false
    const response = new Response(
        new ReadableStream({
            cancel() {
                cancelled = true
            }
        }),
        { headers: { "content-type": "text/event-stream" } }
    )
    const promise = performRequest(
        { operation: "refreshCourse", params: { tid: 1 } },
        new AbortController().signal,
        () => {},
        async () => response
    )
    const rejection = assert.rejects(promise, /超时/)
    await tick()
    t.mock.timers.tick(30_001)
    await rejection
    assert.equal(cancelled, true)
})
