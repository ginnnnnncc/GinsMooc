import type { ApiKeyType, ApiResponseType, ApiRequestType } from "../type/api"
import { brokerRequest } from "../brokerClient"
import { normalizeId, standaloneExam, supportedPage } from "../brokerProtocol"

async function apiAccess<T extends ApiKeyType>(
    api: T,
    params: ApiRequestType[T]["params"],
    data?: ApiRequestType[T]["data"],
    signal?: AbortSignal
): Promise<ApiResponseType[T]> {
    if (api !== "getNewExamInfo") {
        return (await brokerRequest(
            {
                operation: api,
                params: params as Record<string, unknown>,
                ...(data ? { data: data as Record<string, unknown> } : {})
            },
            signal
        )) as ApiResponseType[T]
    }
    // Authenticated RPC remains in the page's origin. Never pass CSRF or cookies to the broker.
    if (!supportedPage(location.href) || !standaloneExam(new URL(location.href).pathname))
        throw new Error("不支持的同站页面")
    const requestHref = location.href
    const rpcParams = params as ApiRequestType["getNewExamInfo"]["params"]
    const rpcData = data as ApiRequestType["getNewExamInfo"]["data"]
    if (
        !rpcParams.csrfKey ||
        rpcParams.csrfKey.length > 512 ||
        !rpcData ||
        !normalizeId(rpcData.answerformId) ||
        !normalizeId(rpcData.examId)
    )
        throw new Error("考试标识或 CSRF 信息缺失")
    const url = new URL("https://www.icourse163.org/mm-tiku/web/j/mocExamBean.getPaper.rpc")
    url.searchParams.set("csrfKey", rpcParams.csrfKey)
    if (
        url.origin !== "https://www.icourse163.org" ||
        url.origin !== location.origin ||
        url.pathname !== "/mm-tiku/web/j/mocExamBean.getPaper.rpc"
    )
        throw new Error("同站 RPC 地址不在白名单")
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal?.aborted) abort()
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(abort, 20_000)
    try {
        const response = await fetch(url.href, {
            method: "POST",
            credentials: "same-origin",
            redirect: "error",
            signal: controller.signal,
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ answerformId: String(rpcData.answerformId), examId: String(rpcData.examId) })
        })
        if (!response.ok) throw new Error(`同站请求失败 HTTP ${response.status}`)
        if (!response.body) throw new Error("同站响应为空")
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let text = "",
            size = 0
        try {
            while (!controller.signal.aborted) {
                const chunk = await reader.read()
                if (chunk.done) break
                size += chunk.value.byteLength
                if (size > 2 * 1024 * 1024) throw new Error("同站响应过大")
                text += decoder.decode(chunk.value, { stream: true })
            }
            if (controller.signal.aborted || location.href !== requestHref) throw new Error("请求已取消或超时")
            text += decoder.decode()
        } finally {
            await reader.cancel().catch(() => {})
            reader.releaseLock()
        }
        const info = JSON.parse(text)
        if (info?.code !== 0 && info?.code !== 200) throw new Error("同站考试接口返回失败")
        const invalid = () => new Error("同站考试数据无效")
        const tid = normalizeId(info.result?.tid)
        if (!tid || !Array.isArray(info.result?.questions)) throw invalid()
        const questions = info.result.questions.map((question: { optionDtos?: unknown; type?: string }) => {
            if (!question || typeof question !== "object" || Array.isArray(question)) throw invalid()
            const options = question.optionDtos ?? []
            if (
                !Array.isArray(options) ||
                (!options.length && (question.type === "SINGLE_CHOICE" || question.type === "MULTIPLE_CHOICE"))
            )
                throw invalid()
            return {
                optionDtos: options.map((option: { id?: unknown }) => {
                    const id = normalizeId(option?.id)
                    if (!id) throw invalid()
                    return { id }
                })
            }
        })
        return { code: info.code, result: { tid, questions } } as ApiResponseType[T]
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        controller.abort()
    }
}

export const useApiAccess = () => apiAccess
