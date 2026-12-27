import { performRequest } from "./broker"
import { MAX_RESPONSE_BYTES, REQUEST_TIMEOUT_MS, STREAM_TIMEOUT_MS, requestPlan, supportedPage } from "./brokerProtocol"
import type { BrokerMessage, BrokerRequest, Progress } from "./brokerProtocol"
import type { BrokerTransport } from "./brokerClient"

export interface GmResponse {
    status: number
    statusText?: string
    responseHeaders?: string
    responseText?: string
    response?: unknown
    finalUrl?: string
    readyState?: number
    loaded?: number
}

export interface GmRequestDetails {
    method: string
    url: string
    headers?: Record<string, string>
    data?: string
    responseType?: "" | "text" | "arraybuffer" | "blob" | "document" | "json" | "stream"
    anonymous?: boolean
    nocache?: boolean
    redirect?: "follow" | "error" | "manual"
    timeout?: number
    onloadstart?: (response: GmResponse) => void
    onreadystatechange?: (response: GmResponse) => void
    onprogress?: (response: GmResponse) => void
    onload?: (response: GmResponse) => void
    onloadend?: (response?: GmResponse) => void
    onerror?: (error: unknown) => void
    onabort?: () => void
    ontimeout?: () => void
}

export interface GmRequestHandle {
    abort?: () => void
}

export type GmRequestReturn = (GmRequestHandle & Partial<PromiseLike<GmResponse>>) | PromiseLike<GmResponse> | void

export type GmXmlHttpRequestFn = (details: GmRequestDetails) => GmRequestReturn

export interface GmFetcherOptions {
    beforeSend?: () => string | undefined
}

export interface UserscriptTransportOptions {
    /** Custom fetch implementation; wrappers delegating to createGmFetcher must forward the original init.signal identity. */
    fetcher?: typeof fetch
}

interface SignalControl {
    beforeSend: () => string | undefined
    onTransportError: (error: Error) => void
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])
const NATIVE_STREAM_ENDED = Symbol("native-stream-ended")
const signalControls = new WeakMap<AbortSignal, SignalControl>()

function isValidHttpStatus(status: unknown): status is number {
    return typeof status === "number" && Number.isInteger(status) && status >= 200 && status <= 599
}

function isReadableByteStream(value: unknown): value is ReadableStream<Uint8Array> {
    return value !== null && typeof value === "object" && typeof (value as ReadableStream).getReader === "function"
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        typeof (value as PromiseLike<unknown>).then === "function"
    )
}

function abortGmHandle(handle: GmRequestReturn): void {
    if (handle && typeof (handle as GmRequestHandle).abort === "function") {
        try {
            ;(handle as GmRequestHandle).abort!()
        } catch {
            /* Ignore abort errors. */
        }
    }
}

function hasNonEmptyResponsePayload(response: unknown): boolean {
    if (response === null || response === undefined) return false
    if (isReadableByteStream(response)) return true
    if (typeof response === "string") return response.length > 0
    if (response instanceof ArrayBuffer || ArrayBuffer.isView(response)) return response.byteLength > 0
    if (typeof Blob !== "undefined" && response instanceof Blob) return response.size > 0
    if (typeof response === "object") {
        const tag = Object.prototype.toString.call(response)
        if (tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]") {
            const byteLength = (response as { byteLength?: unknown }).byteLength
            return typeof byteLength === "number" && byteLength > 0
        }
        if (tag === "[object Blob]" || tag === "[object File]") {
            const size = (response as { size?: unknown }).size
            return typeof size === "number" && size > 0
        }
        return true
    }
    return true
}

function isRedirected(res: unknown, requestedUrl: string): boolean {
    if (!res || typeof res !== "object") return false
    const finalUrl = (res as Partial<GmResponse>).finalUrl
    return typeof finalUrl === "string" && finalUrl.length > 0 && finalUrl !== requestedUrl
}

function hasResponseEvidence(value: unknown, requestedUrl?: string): boolean {
    if (!value || typeof value !== "object") return false
    const res = value as Partial<GmResponse>
    return (
        (requestedUrl !== undefined && isRedirected(res, requestedUrl)) ||
        isValidHttpStatus(res.status) ||
        (typeof res.responseHeaders === "string" && res.responseHeaders.trim().length > 0) ||
        (typeof res.loaded === "number" && Number.isFinite(res.loaded) && res.loaded > 0) ||
        (typeof res.responseText === "string" && res.responseText.length > 0) ||
        hasNonEmptyResponsePayload(res.response)
    )
}

const ALLOWED_STREAM_FALLBACK_ERROR_NAMES = new Set(["error", "typeerror", "notsupportederror", "domexception"])

const SERIALIZED_ERROR_NAME_RE = /\b[A-Z][A-Za-z]*Error\b/g

const DISALLOWED_STREAM_FALLBACK_ERROR_NAME_RE =
    /(?:abort|timeout|network|security|invalidstate|notallowed|permission|quota(?:exceeded)?|syntax|reference|range|dataclone|hierarchyrequest|invalidaccess|invalidmodification|nomodificationallowed|operation|unknown)error$/i

const DISALLOWED_STREAM_FALLBACK_RE =
    /\b(?:abort|timeout|network|security|invalidstate|notallowed|permission|quota(?:exceeded)?|syntax|reference|range|dataclone|hierarchyrequest|invalidaccess|invalidmodification|nomodificationallowed|operation|unknown)error\b|\b(?:permission|denied|certificate|network|forbidden|unauthorized|cors|ssl|tls|dns|timeout|timed\s*out|abort(?:ed)?|cancel(?:led|ed)?|redirect(?:ed)?|refused|reset|unreachable|offline|blocked|security|csp|quota)\b|@connect\b|\bnet::err_|权限|拒绝|证书|网络|跨域|超时|取消|重定向|配额/i

const DISALLOWED_STREAM_STATE_TIMING_RE =
    /\bsend\s*\(|\b(?:send|sent|state|readyState|unsent|opened|loading|done|synchronous|after|before|once|while|during|when|current)\b|\bheaders?[_\s-]*received\b|\bopen\s*\(|\balready\s+(?:sent|opened|started|in\s+progress)\b|\b(?:cannot|can't)\s+(?:be\s+)?(?:changed|set|modified|change|modify)\b|\bmust\s+be\s+(?:set|configured|called)\b|\bsync\s+(?:mode|request|xhr)\b|状态|发送后|发送前|已发送|不能修改|无法修改|同步请求/i

const UNSUPPORTED_RESPONSE_TYPE_PATTERNS = [
    // 1. Explicit unsupported / not supported / unrecognized for responseType or XMLHttpRequestResponseType
    /\b(?:unsupported|unrecognized|not\s+supported)\s+(?:(?:value\s+(?:['"`]?\bstream\b['"`]?\s+)?(?:for|of)\s+)|(?:['"`]?\bstream\b['"`]?\s+))?['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?/i,
    /\b(?:does\s+not|doesn't|do\s+not|don't|cannot|can't)\s+support\s+(?:the\s+)?(?:['"`]?\bstream\b['"`]?\s+)?['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?/i,
    /['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?(?:\s+(?:option|property|value|parameter|field))?(?:(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?)?\s+(?:(?:is|are)\s+)?(?:unsupported|not\s+supported|unrecognized)\b/i,
    // 2. Explicit WebIDL enum rejection (XMLHttpRequestResponseType or explicit enum value rejection)
    /\bnot\s+a\s+valid\s+(?:enum(?:eration)?\s+)?value\s+(?:of\s+type|for(?:\s+enumeration|\s+type)?)\s+['"`]?\bXMLHttpRequestResponseType\b['"`]?/i,
    /\bnot\s+a\s+valid\s+enum(?:eration)?\s+value\s+(?:of\s+type|for(?:\s+enumeration|\s+type)?)\s+['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?/i,
    /\b(?:invalid|unknown|illegal)\s+(?:(?:value\s+(?:['"`]?\bstream\b['"`]?\s+)?(?:for|of)\s+)|(?:['"`]?\bstream\b['"`]?\s+))?['"`]?\bXMLHttpRequestResponseType\b['"`]?/i,
    /['"`]?\bXMLHttpRequestResponseType\b['"`]?(?:\s+(?:value|enum))?(?:(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?)?\s+(?:(?:is|are)\s+)?(?:invalid|unknown|illegal|not\s+(?:a\s+)?valid\b)/i,
    // 3. Explicit invalid / unknown / illegal / not valid ONLY when explicitly naming 'stream' as the responseType value
    /\b(?:invalid|unknown|illegal)\s+(?:value\s+)?['"`]?\bstream\b['"`]?\s+(?:(?:for|of)\s+)?['"`]?\bresponseType\b['"`]?/i,
    /\b(?:invalid|unknown|illegal)\s+['"`]?\bresponseType\b['"`]?(?:\s+(?:option|property|value|parameter|field))?(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?/i,
    /['"`]?\bresponseType\b['"`]?(?:\s+(?:option|property|value|parameter|field))?(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?\s+(?:(?:is|are)\s+)?(?:invalid|unknown|illegal|not\s+(?:a\s+)?valid\b)/i,
    /['"`]?\bstream\b['"`]?\s+is\s+(?:not\s+(?:a\s+)?(?:valid|supported)|an?\s+(?:invalid|unsupported|unknown|illegal))\s+(?:value\s+(?:for|of)\s+)?['"`]?\bresponseType\b['"`]?/i,
    /['"`]?\bresponseType\b['"`]?\s+property(?:\s+on\s+['"`]?XMLHttpRequest['"`]?)?\s*:\s*(?:the\s+provided\s+)?(?:value\s+)?['"`]?\bstream\b['"`]?\s+is\s+(?:not\s+(?:a\s+)?valid|not\s+supported|unsupported|invalid|unknown|illegal)\b/i,
    // 4. Explicit restricted allowed-value list for responseType
    /['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?(?:\s+(?:option|property|value|parameter|field))?\s+(?:must\s+be\s+one\s+of|only\s+supports?)\b/i,
    /\bonly\s+supports?\s+['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?/i,
    // 5. Explicit Chinese unsupported / restricted list, or invalid specifically naming 'stream'
    /不(?:受)?支持(?:的)?\s*(?:['"`]?\bstream\b['"`]?\s+)?['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?/i,
    /['"`]?\b(?:responseType|XMLHttpRequestResponseType)\b['"`]?(?:(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?)?\s*(?:不(?:受)?支持|仅支持)/i,
    /无效(?:的)?\s*(?:['"`]?\bstream\b['"`]?\s+['"`]?\bresponseType\b['"`]?|['"`]?\bresponseType\b['"`]?(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?)/i,
    /['"`]?\bresponseType\b['"`]?(?:\s*[:=]\s*|\s+)['"`]?\bstream\b['"`]?\s*无效/i
]

function hasDisallowedSerializedErrorName(text: string): boolean {
    const matches = text.match(SERIALIZED_ERROR_NAME_RE)
    if (!matches) return false
    return matches.some((token) => !ALLOWED_STREAM_FALLBACK_ERROR_NAMES.has(token.toLowerCase()))
}

function extractErrorFields(error: unknown): { name?: string; code?: number; fields: string[] } {
    if (typeof error === "string") return { fields: error.length > 0 ? [error] : [] }
    if (error && typeof error === "object") {
        const rec = error as Record<string, unknown>
        const name = typeof rec.name === "string" ? rec.name : undefined
        const code = typeof rec.code === "number" ? rec.code : undefined
        const fields = [rec.message, rec.error, rec.statusText, rec.reason].filter(
            (value): value is string => typeof value === "string" && value.length > 0
        )
        return { name, code, fields }
    }
    return { fields: [] }
}

function isAllowedStreamFallbackErrorName(name?: string, code?: number): boolean {
    if (!name) return true
    const normalized = name.trim().toLowerCase()
    if (normalized.length === 0) return true
    if (DISALLOWED_STREAM_FALLBACK_ERROR_NAME_RE.test(normalized) || DISALLOWED_STREAM_FALLBACK_RE.test(name)) {
        return false
    }
    if (!ALLOWED_STREAM_FALLBACK_ERROR_NAMES.has(normalized)) return false
    if (normalized === "domexception" && code !== undefined && code !== 0 && code !== 9) return false
    return true
}

function isUnsupportedStreamError(error: unknown): boolean {
    const { name, code, fields } = extractErrorFields(error)
    if (!isAllowedStreamFallbackErrorName(name, code)) return false
    if (fields.length === 0) return false
    if (
        fields.some(
            (field) =>
                hasDisallowedSerializedErrorName(field) ||
                DISALLOWED_STREAM_FALLBACK_RE.test(field) ||
                DISALLOWED_STREAM_STATE_TIMING_RE.test(field)
        )
    ) {
        return false
    }
    return fields.some((field) => UNSUPPORTED_RESPONSE_TYPE_PATTERNS.some((pattern) => pattern.test(field)))
}

function parseHeaders(raw?: string): Headers {
    const headers = new Headers()
    if (!raw) return headers
    for (const line of raw.split(/\r?\n/)) {
        const idx = line.indexOf(":")
        if (idx <= 0) continue
        const name = line.slice(0, idx).trim()
        const value = line.slice(idx + 1).trim()
        if (name) {
            try {
                headers.append(name, value)
            } catch {
                /* Ignore malformed header lines returned by older managers. */
            }
        }
    }
    return headers
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
    const result: Record<string, string> = {}
    if (!input) return result
    if (input instanceof Headers) {
        input.forEach((value, key) => {
            result[key] = value
        })
    } else if (Array.isArray(input)) {
        for (const [key, value] of input) result[key] = value
    } else {
        for (const [key, value] of Object.entries(input)) {
            if (value !== undefined) result[key] = value
        }
    }
    return result
}

function exceedsContentLength(headers: Headers): boolean {
    const cl = headers.get("content-length")
    if (!cl) return false
    return cl.split(",").some((part) => {
        const parsed = Number(part.trim())
        return Number.isFinite(parsed) && parsed > MAX_RESPONSE_BYTES
    })
}

function buildSafeResponse(body: BodyInit | null, status: number, statusText: string, headers: Headers): Response {
    if (!isValidHttpStatus(status)) throw new Error(`无效 HTTP 状态码 ${String(status)}`)
    const safeBody = NULL_BODY_STATUSES.has(status) ? null : body
    return new Response(safeBody, { status, statusText, headers })
}

function defaultGmXhr(): GmXmlHttpRequestFn {
    const globals = globalThis as typeof globalThis & {
        GM_xmlhttpRequest?: GmXmlHttpRequestFn
        GM?: { xmlHttpRequest?: GmXmlHttpRequestFn }
    }
    const fn =
        globals.GM_xmlhttpRequest ||
        (typeof globals.GM?.xmlHttpRequest === "function" ? globals.GM.xmlHttpRequest.bind(globals.GM) : undefined)
    if (!fn) throw new Error("油猴网络接口 GM_xmlhttpRequest 不可用，请检查脚本管理器授权")
    return fn
}

export function createGmFetcher(gmXhr: GmXmlHttpRequestFn = defaultGmXhr(), options?: GmFetcherOptions): typeof fetch {
    let streamUnsupported = false

    return (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        const signal = init.signal
        const initialHref = typeof location === "object" && location ? location.href : undefined
        const checkSignalAndGuard = (): string | undefined => {
            if (signal?.aborted) return "请求已取消或超时"
            const signalControl = signal ? signalControls.get(signal) : undefined
            if (signalControl) {
                const reason = signalControl.beforeSend()
                if (reason) return reason
            }
            return undefined
        }
        const checkCanSend = (): string | undefined => {
            const preReason = checkSignalAndGuard()
            if (preReason) return preReason
            if (options?.beforeSend) {
                const reason = options.beforeSend()
                if (reason) return reason
                const postReason = checkSignalAndGuard()
                if (postReason) return postReason
            }
            if (
                initialHref !== undefined &&
                typeof location === "object" &&
                location &&
                location.href !== initialHref
            ) {
                return "导航已取消请求"
            }
            return undefined
        }

        const initialBlock = checkCanSend()
        if (initialBlock) return Promise.reject(new Error(initialBlock))

        const headers = normalizeHeaders(init.headers)
        const isStream = (headers.Accept || headers.accept || "").toLowerCase().includes("text/event-stream")
        const method = (init.method || "GET").toUpperCase()
        const data = typeof init.body === "string" ? init.body : undefined

        if (!isStream) {
            return new Promise<Response>((resolve, reject) => {
                let settled = false
                let handle: GmRequestReturn
                let handleAborted = false
                let shouldAbortHandle = false
                const abortHandle = () => {
                    shouldAbortHandle = true
                    if (handle && !handleAborted) {
                        handleAborted = true
                        abortGmHandle(handle)
                    }
                }
                const finish = (err?: Error, resp?: Response) => {
                    if (settled) return
                    settled = true
                    signal?.removeEventListener("abort", onAbort)
                    if (err) {
                        abortHandle()
                        reject(err)
                        if (signal) signalControls.get(signal)?.onTransportError(err)
                    } else {
                        resolve(resp!)
                    }
                }
                const onAbort = () => finish(new Error("请求已取消或超时"))
                const checkEarlyLimits = (res: GmResponse): boolean => {
                    if (!res || typeof res !== "object") return true
                    if (isRedirected(res, url)) {
                        finish(new Error("请求被重定向，已拒绝"))
                        return false
                    }
                    if (typeof res.loaded === "number" && res.loaded > MAX_RESPONSE_BYTES) {
                        finish(new Error("响应过大"))
                        return false
                    }
                    if (typeof res.responseHeaders === "string" && res.responseHeaders.length > 0) {
                        if (exceedsContentLength(parseHeaders(res.responseHeaders))) {
                            finish(new Error("响应过大"))
                            return false
                        }
                    }
                    if (typeof res.responseText === "string" && res.responseText.length > MAX_RESPONSE_BYTES) {
                        finish(new Error("响应过大"))
                        return false
                    }
                    return true
                }
                const handleLoad = (res: GmResponse) => {
                    try {
                        if (settled) return
                        if (!checkEarlyLimits(res)) return
                        const respHeaders = parseHeaders(res.responseHeaders)
                        if (exceedsContentLength(respHeaders)) {
                            finish(new Error("响应过大"))
                            return
                        }
                        const text = res.responseText ?? (typeof res.response === "string" ? res.response : "")
                        if (new TextEncoder().encode(text).byteLength > MAX_RESPONSE_BYTES) {
                            finish(new Error("响应过大"))
                            return
                        }
                        const response = buildSafeResponse(text, res.status, res.statusText || "", respHeaders)
                        finish(undefined, response)
                    } catch (error) {
                        finish(error instanceof Error ? error : new Error("响应构造失败"))
                    }
                }
                signal?.addEventListener("abort", onAbort, { once: true })
                try {
                    handle = gmXhr({
                        method,
                        url,
                        headers,
                        ...(data !== undefined ? { data } : {}),
                        anonymous: true,
                        nocache: true,
                        redirect: "error",
                        timeout: REQUEST_TIMEOUT_MS,
                        onloadstart: (res) => {
                            try {
                                if (!settled) checkEarlyLimits(res)
                            } catch (error) {
                                finish(error instanceof Error ? error : new Error("响应处理失败"))
                            }
                        },
                        onreadystatechange: (res) => {
                            try {
                                if (!settled) checkEarlyLimits(res)
                            } catch (error) {
                                finish(error instanceof Error ? error : new Error("响应处理失败"))
                            }
                        },
                        onprogress: (res) => {
                            try {
                                if (!settled) checkEarlyLimits(res)
                            } catch (error) {
                                finish(error instanceof Error ? error : new Error("响应处理失败"))
                            }
                        },
                        onload: handleLoad,
                        onloadend: (res) => {
                            if (!settled) {
                                if (isRedirected(res, url)) finish(new Error("请求被重定向，已拒绝"))
                                else finish(new Error("网络请求失败"))
                            }
                        },
                        onerror: (error) => {
                            if (isRedirected(error, url)) finish(new Error("请求被重定向，已拒绝"))
                            else finish(new Error("网络请求失败"))
                        },
                        onabort: () => finish(new Error("请求已取消或超时")),
                        ontimeout: () => finish(new Error("请求超时，请重试"))
                    })
                    if (isThenable(handle)) {
                        void handle.then(
                            (res) => {
                                if (settled) return
                                if (res && typeof res === "object") handleLoad(res as GmResponse)
                                else finish(new Error("网络请求失败"))
                            },
                            (error) => {
                                if (!settled) {
                                    if (isRedirected(error, url)) finish(new Error("请求被重定向，已拒绝"))
                                    else finish(new Error("网络请求失败"))
                                }
                            }
                        )
                    }
                    if (shouldAbortHandle && !handleAborted) {
                        abortHandle()
                    }
                } catch (error) {
                    if (isRedirected(error, url)) finish(new Error("请求被重定向，已拒绝"))
                    else finish(error instanceof Error ? error : new Error("发送请求失败"))
                }
            })
        }

        // Streaming SSE mode: prefer true ReadableStream (responseType: "stream"), falling back
        // to incremental onprogress responseText only when stream mode is explicitly rejected before
        // any response evidence (or when the manager silently ignores responseType and yields text).
        const startStreamRequest = (useNativeStream: boolean): Promise<Response> => {
            const sendBlocked = checkCanSend()
            if (sendBlocked) return Promise.reject(new Error(sendBlocked))

            return new Promise<Response>((resolve, reject) => {
                const encoder = new TextEncoder()
                let handle: GmRequestReturn
                let handleAborted = false
                let shouldAbortHandle = false
                let nativeCancelled = false
                let streamController: ReadableStreamDefaultController<Uint8Array> | undefined
                let nativeStream: ReadableStream<Uint8Array> | undefined
                let nativeReader: ReadableStreamDefaultReader<Uint8Array> | undefined
                let pumpingNative = false
                let hasResponseActivity = false
                let fallbackTriggered = false
                let nativeEnded = false
                let onNativeEnd: (() => void) | undefined
                let resolved = false
                let closed = false
                let offset = 0
                let receivedBytes = 0

                const wakeNativeReader = () => {
                    const wake = onNativeEnd
                    onNativeEnd = undefined
                    wake?.()
                }
                const markNativeEnded = () => {
                    if (nativeEnded) return
                    nativeEnded = true
                    wakeNativeReader()
                }
                const markResponseActivity = (res?: unknown) => {
                    if (hasResponseEvidence(res, url)) hasResponseActivity = true
                }

                const abortHandle = () => {
                    shouldAbortHandle = true
                    if (handle && !handleAborted) {
                        handleAborted = true
                        abortGmHandle(handle)
                    }
                    if (!nativeCancelled) {
                        if (nativeReader) {
                            nativeCancelled = true
                            void nativeReader.cancel().catch(() => {})
                        } else if (nativeStream && !nativeStream.locked) {
                            nativeCancelled = true
                            void nativeStream.cancel().catch(() => {})
                        }
                    }
                }
                const fail = (message: string) => {
                    if (closed) return
                    closed = true
                    wakeNativeReader()
                    signal?.removeEventListener("abort", onAbort)
                    abortHandle()
                    const err = new Error(message)
                    if (!resolved) {
                        resolved = true
                        reject(err)
                    } else {
                        try {
                            streamController?.error(err)
                        } catch {
                            /* Stream already closed or errored. */
                        }
                    }
                    if (signal) signalControls.get(signal)?.onTransportError(err)
                }
                const closeCleanly = () => {
                    if (closed) return
                    closed = true
                    wakeNativeReader()
                    signal?.removeEventListener("abort", onAbort)
                    try {
                        streamController?.close()
                    } catch {
                        /* Stream already closed. */
                    }
                }
                const onAbort = () => fail("请求已取消或超时")
                signal?.addEventListener("abort", onAbort, { once: true })

                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        streamController = controller
                    },
                    cancel() {
                        closed = true
                        wakeNativeReader()
                        signal?.removeEventListener("abort", onAbort)
                        abortHandle()
                    }
                })

                const captureNativeStream = (res: GmResponse) => {
                    if (!nativeStream && isReadableByteStream(res.response)) {
                        nativeStream = res.response
                    }
                }

                type NativeReadResult = Awaited<ReturnType<ReadableStreamDefaultReader<Uint8Array>["read"]>>

                const readNextChunk = (
                    reader: ReadableStreamDefaultReader<Uint8Array>
                ): Promise<NativeReadResult | typeof NATIVE_STREAM_ENDED> =>
                    new Promise((resolveRead, rejectRead) => {
                        let done = false
                        let drainScheduled = false
                        const finish = (result: NativeReadResult | typeof NATIVE_STREAM_ENDED) => {
                            if (done) return
                            done = true
                            onNativeEnd = undefined
                            resolveRead(result)
                        }
                        const failRead = (error: unknown) => {
                            if (done) return
                            done = true
                            onNativeEnd = undefined
                            rejectRead(error)
                        }
                        const scheduleEndDrain = () => {
                            if (done || drainScheduled) return
                            drainScheduled = true
                            if (closed) {
                                finish(NATIVE_STREAM_ENDED)
                                return
                            }
                            // Yield several microtask turns so chunks already queued in nativeStream
                            // (including same-turn enqueue/close right before onload/onloadend) win reader.read().
                            void Promise.resolve()
                                .then(() => Promise.resolve())
                                .then(() => Promise.resolve())
                                .then(() => Promise.resolve())
                                .then(() => finish(NATIVE_STREAM_ENDED))
                        }
                        onNativeEnd = scheduleEndDrain
                        if (nativeEnded || closed) scheduleEndDrain()
                        void reader.read().then(finish, failRead)
                    })

                const startPumpIfNeeded = () => {
                    if (!nativeStream || pumpingNative || closed) return
                    pumpingNative = true
                    try {
                        nativeReader = nativeStream.getReader()
                    } catch (error) {
                        fail(error instanceof Error ? error.message : "无法读取响应流")
                        return
                    }
                    const reader = nativeReader
                    void (async () => {
                        let cancelPendingRead = false
                        try {
                            while (!closed) {
                                const outcome = await readNextChunk(reader)
                                if (closed) break
                                if (outcome === NATIVE_STREAM_ENDED) {
                                    // Manager ended the request without closing the native ReadableStream
                                    // (e.g. ScriptCat 1.5.2). Buffered chunks have already been drained above.
                                    cancelPendingRead = true
                                    closeCleanly()
                                    return
                                }
                                if (outcome.done) {
                                    closeCleanly()
                                    return
                                }
                                if (outcome.value && outcome.value.byteLength > 0) {
                                    receivedBytes += outcome.value.byteLength
                                    if (receivedBytes > MAX_RESPONSE_BYTES) {
                                        fail("响应过大")
                                        return
                                    }
                                    streamController?.enqueue(outcome.value)
                                }
                            }
                        } catch (error) {
                            fail(error instanceof Error ? error.message : "响应流读取失败")
                        } finally {
                            onNativeEnd = undefined
                            if (cancelPendingRead) {
                                await reader.cancel().catch(() => {})
                            }
                            try {
                                reader.releaseLock()
                            } catch {
                                /* Ignore release errors. */
                            }
                        }
                    })()
                }

                const isHeaderReady = (res: GmResponse, isFinal: boolean): boolean => {
                    if (isFinal) return true
                    if (res.readyState !== undefined && res.readyState < 2) return false
                    const hasHeaders = typeof res.responseHeaders === "string" && res.responseHeaders.length > 0
                    if (isValidHttpStatus(res.status)) {
                        if (NULL_BODY_STATUSES.has(res.status) || res.status >= 400) return true
                        return hasHeaders
                    }
                    // Invalid status (e.g. 0) with readyState >= 2 and headers should fail fast instead of waiting.
                    return res.readyState !== undefined && res.readyState >= 2 && hasHeaders
                }

                const checkStreamLimits = (res: GmResponse): Headers | undefined | false => {
                    if (!res || typeof res !== "object") return undefined
                    if (isRedirected(res, url)) {
                        fail("请求被重定向，已拒绝")
                        return false
                    }
                    if (typeof res.loaded === "number" && res.loaded > MAX_RESPONSE_BYTES) {
                        fail("响应过大")
                        return false
                    }
                    const hasRawHeaders = typeof res.responseHeaders === "string" && res.responseHeaders.length > 0
                    const parsedHeaders = hasRawHeaders ? parseHeaders(res.responseHeaders) : undefined
                    if (parsedHeaders && exceedsContentLength(parsedHeaders)) {
                        fail("响应过大")
                        return false
                    }
                    if (typeof res.responseText === "string" && res.responseText.length > MAX_RESPONSE_BYTES) {
                        fail("响应过大")
                        return false
                    }
                    return parsedHeaders
                }

                const ensureResolved = (res: GmResponse, isFinal: boolean): boolean => {
                    markResponseActivity(res)
                    captureNativeStream(res)
                    const parsedHeaders = checkStreamLimits(res)
                    if (parsedHeaders === false) return false
                    if (
                        resolved &&
                        isFinal &&
                        res.status !== undefined &&
                        (!isValidHttpStatus(res.status) || res.status >= 300)
                    ) {
                        fail("请求失败 HTTP " + String(res.status))
                        return false
                    }
                    if (resolved) {
                        if (nativeStream) startPumpIfNeeded()
                        return true
                    }
                    if (!isHeaderReady(res, isFinal)) return false

                    if (!isValidHttpStatus(res.status)) {
                        fail(`无效 HTTP 状态码 ${String(res.status)}`)
                        return false
                    }
                    const respHeaders = parsedHeaders || new Headers()

                    if (NULL_BODY_STATUSES.has(res.status)) {
                        const response = buildSafeResponse(null, res.status, res.statusText || "", respHeaders)
                        resolved = true
                        closed = true
                        wakeNativeReader()
                        signal?.removeEventListener("abort", onAbort)
                        abortHandle()
                        resolve(response)
                        return false
                    }

                    const response = buildSafeResponse(stream, res.status, res.statusText || "", respHeaders)
                    resolved = true
                    resolve(response)
                    if (nativeStream) startPumpIfNeeded()
                    return true
                }

                const pushTextDelta = (res: GmResponse, isFinal: boolean) => {
                    if (closed) return
                    if (!ensureResolved(res, isFinal)) return
                    if (pumpingNative || nativeStream) {
                        startPumpIfNeeded()
                        return
                    }
                    const text = res.responseText ?? (typeof res.response === "string" ? res.response : "")
                    if (text.length > offset) {
                        const delta = text.slice(offset)
                        offset = text.length
                        const encoded = encoder.encode(delta)
                        receivedBytes += encoded.byteLength
                        if (receivedBytes > MAX_RESPONSE_BYTES) {
                            fail("响应过大")
                            return
                        }
                        try {
                            streamController?.enqueue(encoded)
                        } catch {
                            /* Ignore enqueue after cancel. */
                        }
                    }
                }

                // Some managers deliver the last accumulated text only on DONE or loadend.
                // Check each callback's transport evidence before accepting a new suffix.
                const catchUpText = (res: GmResponse) => {
                    if (nativeStream || pumpingNative || res.status === 0) return
                    if (res.status !== undefined && (!isValidHttpStatus(res.status) || res.status >= 300)) {
                        fail("请求失败 HTTP " + String(res.status))
                        return
                    }
                    if (resolved || isHeaderReady(res, false)) pushTextDelta(res, false)
                }

                const handleLoad = (res: GmResponse) => {
                    try {
                        if (closed) return
                        pushTextDelta(res, true)
                        if (closed) return
                        if (pumpingNative) markNativeEnded()
                        else closeCleanly()
                    } catch (error) {
                        fail(error instanceof Error ? error.message : "响应结束处理失败")
                    }
                }

                const retryWithoutNativeStream = () => {
                    streamUnsupported = true
                    closed = true
                    wakeNativeReader()
                    signal?.removeEventListener("abort", onAbort)
                    abortHandle()
                    startStreamRequest(false).then(resolve, reject)
                }

                const canRetryWithoutStream = (error: unknown): boolean =>
                    useNativeStream &&
                    !closed &&
                    !resolved &&
                    !hasResponseActivity &&
                    !fallbackTriggered &&
                    !isRedirected(error, url) &&
                    !hasResponseEvidence(error, url) &&
                    !signal?.aborted &&
                    isUnsupportedStreamError(error)

                const handleStreamError = (error: unknown, defaultMessage: string) => {
                    if (closed || nativeEnded) return
                    markResponseActivity(error)
                    if (isRedirected(error, url)) {
                        fail("请求被重定向，已拒绝")
                        return
                    }
                    if (canRetryWithoutStream(error)) {
                        fallbackTriggered = true
                        const blocked = checkCanSend()
                        if (blocked) {
                            fail(blocked)
                            return
                        }
                        retryWithoutNativeStream()
                        return
                    }
                    fail(defaultMessage)
                }

                const details: GmRequestDetails = {
                    method,
                    url,
                    headers,
                    ...(useNativeStream ? { responseType: "stream" as const } : {}),
                    anonymous: true,
                    nocache: true,
                    redirect: "error",
                    timeout: STREAM_TIMEOUT_MS,
                    onloadstart: (res) => {
                        try {
                            if (!closed) ensureResolved(res, false)
                        } catch (error) {
                            fail(error instanceof Error ? error.message : "响应初始化失败")
                        }
                    },
                    onreadystatechange: (res) => {
                        try {
                            if (closed || !res || typeof res !== "object") return
                            if (res.readyState === 2) ensureResolved(res, false)
                            else if (res.readyState === 3) pushTextDelta(res, false)
                            else {
                                markResponseActivity(res)
                                captureNativeStream(res)
                                if (checkStreamLimits(res) === false) return
                                if (resolved && nativeStream) startPumpIfNeeded()
                                else if (res.readyState === 4) catchUpText(res)
                            }
                        } catch (error) {
                            fail(error instanceof Error ? error.message : "响应状态处理失败")
                        }
                    },
                    onprogress: (res) => {
                        try {
                            if (!closed) pushTextDelta(res, false)
                        } catch (error) {
                            fail(error instanceof Error ? error.message : "响应进度处理失败")
                        }
                    },
                    onload: handleLoad,
                    onloadend: (res) => {
                        try {
                            if (closed) return
                            markResponseActivity(res)
                            if (res && checkStreamLimits(res) === false) return
                            if (res?.status === 0 && !nativeStream) {
                                fail("网络请求失败")
                                return
                            }
                            if (res) catchUpText(res)
                            if (closed) return
                            if (!resolved) {
                                fail("网络请求失败")
                                return
                            }
                            if (pumpingNative) markNativeEnded()
                            else closeCleanly()
                        } catch (error) {
                            fail(error instanceof Error ? error.message : "响应结束处理失败")
                        }
                    },
                    onerror: (error) => {
                        try {
                            handleStreamError(error, "网络请求失败")
                        } catch (err) {
                            fail(err instanceof Error ? err.message : "网络请求失败")
                        }
                    },
                    onabort: () => fail("请求已取消或超时"),
                    ontimeout: () => fail("课程更新总时限超时（120 秒）")
                }

                try {
                    handle = gmXhr(details)
                    if (isThenable(handle)) {
                        void handle.then(
                            (res) => {
                                try {
                                    if (closed) {
                                        if (res && typeof res === "object") {
                                            const maybeStream = (res as GmResponse).response
                                            if (
                                                isReadableByteStream(maybeStream) &&
                                                maybeStream !== nativeStream &&
                                                !maybeStream.locked
                                            ) {
                                                void maybeStream.cancel().catch(() => {})
                                            }
                                        }
                                        return
                                    }
                                    if (res && typeof res === "object") {
                                        const gmRes = res as GmResponse
                                        const hasLiveNativeStream =
                                            isReadableByteStream(gmRes.response) && gmRes.readyState !== 4
                                        if (
                                            hasLiveNativeStream ||
                                            (gmRes.readyState !== undefined && gmRes.readyState < 4)
                                        ) {
                                            ensureResolved(gmRes, false)
                                        } else {
                                            handleLoad(gmRes)
                                        }
                                    } else if (!resolved) {
                                        fail("网络请求失败")
                                    } else if (pumpingNative) {
                                        markNativeEnded()
                                    } else {
                                        closeCleanly()
                                    }
                                } catch (error) {
                                    fail(error instanceof Error ? error.message : "响应处理失败")
                                }
                            },
                            (error) => {
                                try {
                                    if (closed || nativeEnded) return
                                    handleStreamError(error, "网络请求失败")
                                } catch (err) {
                                    fail(err instanceof Error ? err.message : "网络请求失败")
                                }
                            }
                        )
                    }
                    if (shouldAbortHandle && !handleAborted) {
                        abortHandle()
                    }
                } catch (error) {
                    handleStreamError(error, error instanceof Error ? error.message : "发送请求失败")
                }
            })
        }

        return startStreamRequest(!streamUnsupported)
    }
}

export function createUserscriptTransport(
    fetcherOrOptions?: typeof fetch | UserscriptTransportOptions
): BrokerTransport {
    const fetcher = typeof fetcherOrOptions === "function" ? fetcherOrOptions : fetcherOrOptions?.fetcher
    let activeCount = 0
    let defaultFetcher: typeof fetch | undefined
    return (request: BrokerRequest, signal?: AbortSignal, onProgress?: (progress: Progress) => void) => {
        if (!supportedPage(location.href)) return Promise.reject(new Error("不支持的页面"))
        if (signal?.aborted) return Promise.reject(new Error("请求已取消"))
        if (activeCount >= 2) return Promise.reject(new Error("并发请求过多，请稍后重试"))

        let plan: ReturnType<typeof requestPlan>
        let resolvedFetcher: typeof fetch
        try {
            plan = requestPlan(request)
            resolvedFetcher = fetcher || defaultFetcher || (defaultFetcher = createGmFetcher())
        } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error("无效请求"))
        }

        const requestHref = location.href
        const controller = new AbortController()
        const checkBeforeSend = (): string | undefined => {
            if (signal?.aborted || controller.signal.aborted) return "请求已取消"
            if (location.href !== requestHref) return "导航已取消请求"
            return undefined
        }

        let settled = false
        let resultValue: unknown
        let timer: ReturnType<typeof setTimeout> | undefined
        activeCount++

        return new Promise((resolve, reject) => {
            const cleanup = () => {
                if (timer !== undefined) {
                    clearTimeout(timer)
                    timer = undefined
                }
                signal?.removeEventListener("abort", onAbort)
                signalControls.delete(controller.signal)
                controller.abort()
                activeCount = Math.max(0, activeCount - 1)
            }
            const finish = (err?: Error, value?: unknown) => {
                if (settled) return
                settled = true
                cleanup()
                if (err) reject(err)
                else resolve(value)
            }
            signalControls.set(controller.signal, {
                beforeSend: checkBeforeSend,
                onTransportError: (error) => finish(error)
            })
            const onAbort = () => finish(new Error("请求已取消"))
            signal?.addEventListener("abort", onAbort, { once: true })
            timer = setTimeout(
                () => finish(new Error(plan.stream ? "课程更新总时限超时（120 秒）" : "请求超时，请重试")),
                plan.stream ? STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS
            )

            const emit = (message: BrokerMessage) => {
                if (settled) return
                if (location.href !== requestHref) {
                    finish(new Error("导航已取消请求"))
                    return
                }
                if (message.type === "error") finish(new Error(message.error))
                else if (message.type === "result") resultValue = message.value
                else if (message.type === "progress") onProgress?.(message.value)
                else if (message.type === "done") finish(undefined, undefined)
            }

            try {
                void performRequest(request, controller.signal, emit, resolvedFetcher).then(
                    () => finish(undefined, resultValue),
                    (error) => finish(error instanceof Error ? error : new Error("请求失败"))
                )
            } catch (error) {
                finish(error instanceof Error ? error : new Error("请求失败"))
            }
        })
    }
}
