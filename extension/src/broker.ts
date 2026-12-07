import {
    MAX_RESPONSE_BYTES,
    REQUEST_TIMEOUT_MS,
    STREAM_TIMEOUT_MS,
    STREAM_IDLE_MS,
    PORT_NAME,
    requestPlan,
    validateResponse,
    parseProgress,
    supportedPage
} from "./brokerProtocol"
import type { BrokerMessage, BrokerRequest } from "./brokerProtocol"

export interface BrokerPort {
    name: string
    sender?: { id?: string; url?: string; frameId?: number; tab?: { id?: number } }
    postMessage(message: BrokerMessage): void
    disconnect(): void
    onMessage: { addListener(listener: (message: unknown) => void): void }
    onDisconnect: { addListener(listener: () => void): void }
}

export function validSender(port: BrokerPort, extensionId: string): boolean {
    const sender = port.sender
    return (
        port.name === PORT_NAME &&
        sender?.id === extensionId &&
        sender.frameId === 0 &&
        Number.isInteger(sender.tab?.id) &&
        sender.tab!.id! >= 0 &&
        typeof sender.url === "string" &&
        supportedPage(sender.url)
    )
}

export async function performRequest(
    input: BrokerRequest,
    signal: AbortSignal,
    emit: (message: BrokerMessage) => void,
    fetcher: typeof fetch = fetch
): Promise<void> {
    const plan = requestPlan(input)
    const response = await fetcher(plan.url, { ...plan.init, signal })
    if (!response.ok) throw new Error(`请求失败 HTTP ${response.status}`)
    if (!response.body) throw new Error("响应为空")
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) throw new Error("响应过大")
    if (plan.stream && !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream"))
        throw new Error("服务未返回事件流")
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let bytes = 0,
        buffer = "",
        events = 0
    let idle: ReturnType<typeof setTimeout> | undefined
    const abortRead = () => {
        void reader.cancel().catch(() => {})
    }
    signal.addEventListener("abort", abortRead, { once: true })
    try {
        while (!signal.aborted) {
            if (signal.aborted) throw new Error("请求已取消或超时")
            const chunk = await (plan.stream
                ? Promise.race([
                      reader.read(),
                      new Promise<never>((_, reject) => {
                          idle = setTimeout(() => {
                              reject(new Error("更新流等待超时"))
                              abortRead()
                          }, STREAM_IDLE_MS)
                      })
                  ])
                : reader.read())
            clearTimeout(idle)
            if (signal.aborted) throw new Error("请求已取消或超时")
            if (chunk.done) break
            bytes += chunk.value.byteLength
            if (bytes > MAX_RESPONSE_BYTES) throw new Error("响应过大")
            buffer += decoder.decode(chunk.value, { stream: true })
            if (plan.stream) {
                // Accept LF / CRLF, including delimiters split across network chunks.
                buffer = buffer.replace(/\r\n/g, "\n")
                let boundary: number
                while ((boundary = buffer.indexOf("\n\n")) !== -1) {
                    const block = buffer.slice(0, boundary)
                    buffer = buffer.slice(boundary + 2)
                    const data = block
                        .split("\n")
                        .filter((line) => line.startsWith("data:"))
                        .map((line) => line.slice(5).replace(/^ /, ""))
                        .join("\n")
                    if (!data) continue
                    if (++events > 1000) throw new Error("更新事件过多")
                    const progress = parseProgress(data)
                    if (progress.status !== undefined && progress.status >= 400)
                        throw new Error(progress.msg || "课程更新失败")
                    emit({ type: "progress", value: progress })
                    if (progress.total > 0 && progress.finished === progress.total) {
                        emit({ type: "done" })
                        return
                    }
                }
                if (buffer.length > 64 * 1024) throw new Error("更新事件过大")
            }
        }
        if (signal.aborted) throw new Error("请求已取消或超时")
        buffer += decoder.decode()
        if (plan.stream) throw new Error("更新流提前断开，请重试")
        const value: unknown = JSON.parse(buffer)
        validateResponse(input.operation, value)
        emit({ type: "result", value })
    } finally {
        clearTimeout(idle)
        signal.removeEventListener("abort", abortRead)
        await reader.cancel().catch(() => {})
        reader.releaseLock()
    }
}

// One operation per port; disconnect is cancellation. Limits also bound inactive ports.
export function createBroker(extensionId: string, fetcher: typeof fetch = fetch) {
    const ports = new Set<BrokerPort>()
    const perTab = new Map<number, number>()
    return (port: BrokerPort) => {
        if (!validSender(port, extensionId) || ports.size >= 8 || (perTab.get(port.sender!.tab!.id!) || 0) >= 2) {
            port.disconnect()
            return
        }
        const tabId = port.sender!.tab!.id!
        ports.add(port)
        perTab.set(tabId, (perTab.get(tabId) || 0) + 1)
        const controller = new AbortController()
        let started = false,
            closed = false
        let timer = setTimeout(() => finish("请求启动超时"), 5000)
        const send = (message: BrokerMessage) => {
            if (!closed) port.postMessage(message)
        }
        const close = () => {
            if (closed) return
            closed = true
            clearTimeout(timer)
            controller.abort()
            ports.delete(port)
            const count = (perTab.get(tabId) || 1) - 1
            if (count) perTab.set(tabId, count)
            else perTab.delete(tabId)
        }
        const finish = (error?: string) => {
            if (closed) return
            try {
                if (error) send({ type: "error", error: error.slice(0, 500) })
            } finally {
                close()
                port.disconnect()
            }
        }
        port.onDisconnect.addListener(close)
        port.onMessage.addListener((input) => {
            if (started || closed) {
                finish("每个连接只允许一个请求")
                return
            }
            started = true
            try {
                const plan = requestPlan(input)
                clearTimeout(timer)
                timer = setTimeout(
                    () => finish("请求超时，请重试"),
                    plan.stream ? STREAM_TIMEOUT_MS : REQUEST_TIMEOUT_MS
                )
                void performRequest(input as BrokerRequest, controller.signal, send, fetcher).then(
                    () => finish(),
                    (error) => finish(error instanceof Error ? error.message : "请求失败")
                )
            } catch (error) {
                finish(error instanceof Error ? error.message : "无效请求")
            }
        })
    }
}
