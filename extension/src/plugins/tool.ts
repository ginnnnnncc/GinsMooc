export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            reject(new Error("操作已取消"))
            return
        }
        const abort = () => {
            clearTimeout(timer)
            reject(new Error("操作已取消"))
        }
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", abort)
            resolve()
        }, ms)
        signal?.addEventListener("abort", abort, { once: true })
    })
}

export async function waitFor(checker: () => boolean, signal?: AbortSignal, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!checker()) {
        if (Date.now() >= deadline) throw new Error("等待页面超时，请重试")
        await sleep(100, signal)
    }
    if (signal?.aborted) throw new Error("操作已取消")
}

export function getUrlParam(key: string): string | null {
    return (
        new URLSearchParams(location.search).get(key) || new URLSearchParams(location.hash.split("?")[1] || "").get(key)
    )
}

export function csrfFromCookie(cookie: string): string {
    const token = cookie
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("NTESSTUDYSI="))
        ?.slice("NTESSTUDYSI=".length)
    if (!token || !/^[a-zA-Z0-9_-]{1,512}$/.test(token))
        throw new Error("缺少同站 CSRF 信息，请确认已登录；不会发送凭据到第三方")
    return token
}

export function randomString(length: number): string {
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"
    return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join("")
}
