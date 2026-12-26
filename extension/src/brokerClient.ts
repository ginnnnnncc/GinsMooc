import { extensionRuntime } from "./runtime"
import { PORT_NAME, STREAM_TIMEOUT_MS, REQUEST_TIMEOUT_MS } from "./brokerProtocol"
import type { BrokerRequest, BrokerMessage, Progress } from "./brokerProtocol"

export type BrokerTransport = (
    request: BrokerRequest,
    signal?: AbortSignal,
    onProgress?: (progress: Progress) => void
) => Promise<unknown>

let customTransport: BrokerTransport | undefined
export function setBrokerTransport(transport?: BrokerTransport): void {
    customTransport = transport
}

let consentHref: string | undefined
export function allowThirdParty(): void {
    consentHref = location.href
}
export function revokeThirdParty(): void {
    consentHref = undefined
}
export function hasThirdPartyConsent(): boolean {
    if (consentHref !== location.href) consentHref = undefined
    return consentHref !== undefined
}

export function brokerRequest(
    request: BrokerRequest,
    signal?: AbortSignal,
    onProgress?: (progress: Progress) => void
): Promise<unknown> {
    if (!hasThirdPartyConsent()) return Promise.reject(new Error("请先同意本页第三方数据传输"))
    if (signal?.aborted) return Promise.reject(new Error("请求已取消"))
    if (customTransport) return customTransport(request, signal, onProgress)
    return new Promise((resolve, reject) => {
        const requestHref = location.href
        const runtime = extensionRuntime()
        const port = runtime.connect({ name: PORT_NAME })
        let settled = false
        const cleanup = () => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", abort)
            port.disconnect()
        }
        const finish = (error?: string, value?: unknown) => {
            if (settled) return
            settled = true
            cleanup()
            if (error) reject(new Error(error))
            else resolve(value)
        }
        const abort = () => finish("请求已取消")
        const timer = setTimeout(
            () => finish("请求超时，请重试"),
            (request.operation === "refreshCourse" ? STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS) + 2000
        )
        signal?.addEventListener("abort", abort, { once: true })
        port.onMessage.addListener((message: BrokerMessage) => {
            if (location.href !== requestHref) {
                finish("导航已取消请求")
                return
            }
            if (message.type === "error") finish(message.error)
            else if (message.type === "result") finish(undefined, message.value)
            else if (message.type === "done") finish()
            else if (message.type === "progress") onProgress?.(message.value)
        })
        port.onDisconnect.addListener(() => {
            const error = runtime.lastError?.message
            finish(error || "后台连接已断开，请重试")
        })
        try {
            port.postMessage(request)
        } catch {
            finish("发送请求失败")
        }
    })
}
