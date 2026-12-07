import { version } from "../package.json"
export const VERSION = version
export const PORT_NAME = "ginsmooc-api-v1"
export const API_ORIGIN = "https://ginnnnnn.top"
export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024
export const REQUEST_TIMEOUT_MS = 20_000
export const STREAM_TIMEOUT_MS = 120_000
export const STREAM_IDLE_MS = 30_000

export type Operation = "checkTestExist" | "selectQustion" | "getAnnouncement" | "getNotice" | "refreshCourse"
export interface BrokerRequest {
    operation: Operation
    params?: Record<string, unknown>
    data?: Record<string, unknown>
}
export interface Progress {
    total: number
    finished: number
    status?: number
    msg?: string
}
export type BrokerMessage =
    | { type: "result"; value: unknown }
    | { type: "progress"; value: Progress }
    | { type: "done" }
    | { type: "error"; error: string }

const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
const keys = (value: Record<string, unknown>, allowed: string[]) =>
    Object.keys(value).every((key) => allowed.includes(key))
const id = (value: unknown): value is string | number =>
    (typeof value === "string" && /^\d{1,32}$/.test(value)) ||
    (typeof value === "number" && Number.isSafeInteger(value) && value > 0)

// Fixed operations only: no caller-controlled URL, headers, cookies or CSRF fields.
export function requestPlan(input: unknown): { url: string; init: RequestInit; stream: boolean } {
    if (!record(input) || !keys(input, ["operation", "params", "data"])) throw new Error("无效请求")
    const params = input.params === undefined ? {} : input.params
    const data = input.data === undefined ? {} : input.data
    if (!record(params) || !record(data)) throw new Error("无效参数")
    let path: string
    let method = "GET"
    const query = new URLSearchParams()
    const body = new URLSearchParams()
    switch (input.operation) {
        case "checkTestExist":
            if (!keys(params, ["tid", "type"]) || !id(params.tid) || params.type !== "isExisting" || !keys(data, []))
                throw new Error("无效测验参数")
            path = `/api/mooc/test/${encodeURIComponent(params.tid)}`
            query.set("type", "isExisting")
            break
        case "selectQustion":
            if (!keys(params, ["tid"]) || !id(params.tid) || !keys(data, ["oidList", "titleList"]))
                throw new Error("无效答案参数")
            if (
                data.oidList !== undefined &&
                (!Array.isArray(data.oidList) || data.oidList.length > 5000 || !data.oidList.every(id))
            )
                throw new Error("无效选项列表")
            if (
                data.titleList !== undefined &&
                (!Array.isArray(data.titleList) ||
                    data.titleList.length > 200 ||
                    !data.titleList.every((title) => typeof title === "string" && title.length <= 4000))
            )
                throw new Error("无效题目列表")
            path = `/api/mooc/test/${encodeURIComponent(params.tid)}`
            method = "POST"
            for (const [key, value] of Object.entries(data)) body.set(key, JSON.stringify(value))
            if (body.toString().length > 256 * 1024) throw new Error("题目数据过大")
            break
        case "getAnnouncement":
            if (!keys(params, []) || !keys(data, [])) throw new Error("无效公告参数")
            path = "/api/mooc/announcement"
            break
        case "getNotice":
            if (!keys(params, ["version"]) || params.version !== `v${VERSION}` || !keys(data, []))
                throw new Error("无效版本参数")
            path = "/api/mooc/notice/extension"
            query.set("version", params.version)
            break
        case "refreshCourse":
            if (!keys(params, ["tid"]) || !id(params.tid) || !keys(data, [])) throw new Error("无效课程参数")
            path = `/api/mooc/course/refresh/${encodeURIComponent(params.tid)}`
            break
        default:
            throw new Error("不支持的操作")
    }
    const url = new URL(path, API_ORIGIN)
    url.search = query.toString()
    return {
        url: url.href,
        init: {
            method,
            credentials: "omit",
            redirect: "error",
            cache: "no-store",
            referrerPolicy: "no-referrer",
            headers: {
                Accept: input.operation === "refreshCourse" ? "text/event-stream" : "application/json",
                ...(method === "POST" ? { "Content-Type": "application/x-www-form-urlencoded" } : {})
            },
            ...(method === "POST" ? { body: body.toString() } : {})
        },
        stream: input.operation === "refreshCourse"
    }
}

export function validateResponse(operation: Operation, value: unknown): void {
    if (!record(value) || typeof value.status !== "number" || value.status !== 200 || !("data" in value)) {
        throw new Error(
            record(value) && typeof value.msg === "string" ? value.msg.slice(0, 500) : "服务返回无效或失败的数据"
        )
    }
    const data = value.data
    switch (operation) {
        case "checkTestExist":
            if (!record(data) || typeof data.existing !== "boolean") throw new Error("无效课程状态")
            break
        case "getNotice":
            if (!record(data) || !Number.isSafeInteger(data.id) || typeof data.content !== "string")
                throw new Error("无效公告")
            break
        case "getAnnouncement":
            if (typeof data !== "string") throw new Error("无效公告")
            break
        case "selectQustion":
            if (
                !record(data) ||
                (data.choiceAns !== undefined && (!Array.isArray(data.choiceAns) || !data.choiceAns.every(id))) ||
                (data.completionAns !== undefined &&
                    (!record(data.completionAns) ||
                        !Object.values(data.completionAns).every(
                            (q) =>
                                record(q) &&
                                typeof q.title === "string" &&
                                (typeof q.stdAnswer === "string" || q.stdAnswer === null)
                        ))) ||
                (data.homeworkAns !== undefined &&
                    (!record(data.homeworkAns) ||
                        !Object.values(data.homeworkAns).every(
                            (q) => record(q) && (typeof q.answer === "string" || q.answer === null)
                        )))
            )
                throw new Error("无效答案数据")
            break
    }
}

export function parseProgress(text: string): Progress {
    const value: unknown = JSON.parse(text)
    if (
        !record(value) ||
        typeof value.total !== "number" ||
        typeof value.finished !== "number" ||
        !Number.isSafeInteger(value.total) ||
        !Number.isSafeInteger(value.finished) ||
        value.total < 0 ||
        value.finished < 0 ||
        value.finished > value.total ||
        (value.status !== undefined && typeof value.status !== "number") ||
        (value.msg !== undefined && (typeof value.msg !== "string" || value.msg.length > 1000))
    )
        throw new Error("无效更新进度")
    return {
        total: value.total,
        finished: value.finished,
        ...(typeof value.status === "number" ? { status: value.status } : {}),
        ...(typeof value.msg === "string" ? { msg: value.msg } : {})
    }
}

export function supportedPage(url: string): boolean {
    try {
        const parsed = new URL(url)
        return (
            parsed.protocol === "https:" &&
            parsed.hostname === "www.icourse163.org" &&
            parsed.port === "" &&
            /^\/(?:learn|mooc\/learn|spoc|newExam)(?:\/|\.|$)/.test(parsed.pathname)
        )
    } catch {
        return false
    }
}
