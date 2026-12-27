import type { ApiResponseType, Identifier } from "./type/api"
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
    | { type: "heartbeat" }
    | { type: "done" }
    | { type: "error"; error: string }

const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
const keys = (value: Record<string, unknown>, allowed: string[]) =>
    Object.keys(value).every((key) => allowed.includes(key))
// Preserve large decimal IDs exactly. Use the historic numeric wire format when safe.
export function normalizeId(value: unknown): Identifier | undefined {
    if (typeof value === "number") return Number.isSafeInteger(value) && value > 0 ? value : undefined
    if (typeof value !== "string" || !/^\d{1,32}$/.test(value)) return
    const decimal = value.replace(/^0+/, "")
    if (!decimal) return
    return Number.isSafeInteger(Number(decimal)) ? Number(decimal) : decimal
}
const id = (value: unknown): value is Identifier => normalizeId(value) !== undefined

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
                throw new Error("选项标识无效或超过 5000 项")
            if (
                data.titleList !== undefined &&
                (!Array.isArray(data.titleList) ||
                    data.titleList.length > 200 ||
                    !data.titleList.every((title) => typeof title === "string" && title.length <= 4000))
            )
                throw new Error("题目列表无效或超限（最多 200 题，每题 4000 字符）")
            path = `/api/mooc/test/${encodeURIComponent(params.tid)}`
            method = "POST"
            for (const [key, value] of Object.entries(data)) body.set(key, JSON.stringify(value))
            if (body.toString().length > 256 * 1024) throw new Error("题目数据过大（编码后最多 256 KiB）")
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

function normalizeAnswers(data: unknown): ApiResponseType["selectQustion"]["data"] {
    const invalid = () => new Error("无效答案数据")
    if (!record(data)) throw invalid()
    const answers: ApiResponseType["selectQustion"]["data"] = {}
    if (data.choiceAns != null) {
        if (!Array.isArray(data.choiceAns)) throw invalid()
        const ids = new Set<Identifier>()
        for (const raw of data.choiceAns) {
            if (raw == null || raw === "") continue
            const option = normalizeId(raw)
            if (option === undefined) throw invalid()
            ids.add(option)
        }
        answers.choiceAns = [...ids]
    }
    if (data.completionAns != null) {
        if (!record(data.completionAns)) throw invalid()
        const entries: [string, { title?: string; stdAnswer: string }][] = []
        for (const [key, item] of Object.entries(data.completionAns)) {
            if (item == null || item === "") continue
            if (
                !record(item) ||
                (item.title != null && typeof item.title !== "string") ||
                (item.stdAnswer != null && typeof item.stdAnswer !== "string")
            )
                throw invalid()
            if (typeof item.stdAnswer !== "string" || !item.stdAnswer.trim()) continue
            entries.push([
                key,
                {
                    stdAnswer: item.stdAnswer,
                    ...(typeof item.title === "string" && item.title.trim() ? { title: item.title } : {})
                }
            ])
        }
        answers.completionAns = Object.fromEntries(entries)
    }
    if (data.homeworkAns != null) {
        if (!record(data.homeworkAns) && !Array.isArray(data.homeworkAns)) throw invalid()
        const entries: [string, { answer: string }][] = []
        for (const [key, item] of Object.entries(data.homeworkAns)) {
            if (item == null || item === "") continue
            if (!record(item) || (item.answer != null && typeof item.answer !== "string")) throw invalid()
            if (typeof item.answer === "string" && item.answer.trim()) entries.push([key, { answer: item.answer }])
        }
        answers.homeworkAns = Object.fromEntries(entries)
    }
    return answers
}

export function validateResponse(operation: Operation, value: unknown) {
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
        case "getNotice": {
            if (data === null) break
            if (!record(data) || typeof data.content !== "string") throw new Error("无效公告")
            const noticeId = normalizeId(data.id)
            if (noticeId === undefined) throw new Error("无效公告")
            return { ...value, data: { id: noticeId, content: data.content } }
        }
        case "getAnnouncement":
            if (typeof data !== "string") throw new Error("无效公告")
            break
        case "selectQustion":
            return { ...value, data: normalizeAnswers(data) }
    }
    return value
}

function progressCount(value: unknown) {
    if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : undefined
    if (typeof value !== "string" || !/^\d{1,16}$/.test(value)) return
    const count = Number(value)
    return Number.isSafeInteger(count) && String(count) === value ? count : undefined
}

export function parseProgress(text: string): Progress | "done" {
    const value: unknown = JSON.parse(text)
    if (!record(value)) throw new Error("无效更新进度")
    if (typeof value.status === "number" && value.status >= 400)
        throw new Error((typeof value.msg === "string" && value.msg.slice(0, 500).trim()) || "课程更新失败")
    if (value.msg != null && (typeof value.msg !== "string" || value.msg.length > 1000)) throw new Error("无效更新进度")
    if (value.status === 200 && value.total == null && value.finished == null) return "done"
    const total = progressCount(value.total)
    const finished = progressCount(value.finished)
    if (
        total === undefined ||
        finished === undefined ||
        finished > total ||
        (value.status != null && typeof value.status !== "number")
    )
        throw new Error("无效更新进度")
    return {
        total,
        finished,
        ...(typeof value.status === "number" ? { status: value.status } : {}),
        ...(typeof value.msg === "string" ? { msg: value.msg } : {})
    }
}

export function standaloneExam(pathname: string): boolean {
    return /^\/(?:mooc\/main\/)?newExam(?:\.html)?$/.test(pathname)
}

export function supportedPage(url: string): boolean {
    try {
        const parsed = new URL(url)
        return (
            parsed.protocol === "https:" &&
            parsed.hostname === "www.icourse163.org" &&
            parsed.port === "" &&
            !parsed.username &&
            !parsed.password &&
            (/^\/(?:learn|mooc\/learn|spoc)(?:\/|\.|$)/.test(parsed.pathname) || standaloneExam(parsed.pathname))
        )
    } catch {
        return false
    }
}
