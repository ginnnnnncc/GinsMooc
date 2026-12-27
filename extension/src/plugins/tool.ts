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

export async function waitFor(
    checker: () => boolean,
    signal?: AbortSignal,
    timeoutMs = 15_000,
    timeoutMessage = "等待页面超时，请重试"
): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!checker()) {
        if (Date.now() >= deadline) throw new Error(timeoutMessage)
        await sleep(100, signal)
    }
    if (signal?.aborted) throw new Error("操作已取消")
}

export function getUrlParam(key: string): string | null {
    const query = location.hash.indexOf("?")
    return (
        new URLSearchParams(location.search).get(key) ||
        (query < 0 ? null : new URLSearchParams(location.hash.slice(query + 1)).get(key))
    )
}

export function csrfFromCookie(cookie: string): string {
    const tokens = new Set<string>()
    for (const part of cookie.split(";")) {
        const match = /^NTESSTUDYSI=([a-zA-Z0-9_-]{1,512})$/.exec(part.trim())
        if (match) tokens.add(match[1])
    }
    if (tokens.size > 1) throw new Error("同站登录状态异常，请重新登录")
    const [token] = tokens
    if (!token) throw new Error("缺少同站 CSRF 信息，请确认已登录；不会发送凭据到第三方")
    return token
}

export function randomString(length: number): string {
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890"
    return Array.from({ length }, () => chars[Math.floor(Math.random() * chars.length)]).join("")
}
