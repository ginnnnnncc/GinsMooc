import { sleep, waitFor } from "./tool"
import type { ApiResponseType } from "../type/api"

function questionText(title: HTMLElement): string {
    const copy = title.cloneNode(true) as HTMLElement
    copy.querySelectorAll("[data-gin-result]").forEach((node) => node.remove())
    return copy.innerText
}

export function getQuizQuestionKeys() {
    const oidList: number[] = [],
        titleList: string[] = []
    for (const choice of document.querySelectorAll<HTMLInputElement>('input[id^="op_"]')) {
        const id = Number.parseInt(choice.id.split("_")[2]?.slice(0, -13) || "")
        if (Number.isSafeInteger(id) && id > 0) oidList.push(id)
    }
    for (const question of document.querySelectorAll(".m-FillBlank.examMode.u-questionItem")) {
        const title = question.querySelector<HTMLElement>(".j-richTxt")
        if (title) titleList.push(questionText(title))
    }
    return { oidList, titleList }
}

function clearResults() {
    document.querySelectorAll("[data-gin-result]").forEach((node) => node.remove())
    document.querySelectorAll("input.gin-answer").forEach((node) => node.classList.remove("gin-answer"))
}
function resultNode(text: string): HTMLDivElement {
    const node = document.createElement("div")
    node.dataset.ginResult = "true"
    node.classList.add("gin-answer-item")
    // API strings are untrusted; preserve them as text, never parse HTML or URLs.
    node.textContent = text
    return node
}
export function setQuizAnswer(
    choiceAns: number[] = [],
    completionAns: ApiResponseType["selectQustion"]["data"]["completionAns"] = {}
) {
    clearResults()
    for (const id of choiceAns) document.querySelector(`input[id*="_${id}"]`)?.classList.add("gin-answer")
    for (const questionNode of document.querySelectorAll(".m-FillBlank.examMode.u-questionItem")) {
        const titleNode = questionNode.querySelector<HTMLElement>(".j-richTxt")
        if (!titleNode || !Object.prototype.hasOwnProperty.call(completionAns, titleNode.innerText)) continue
        const question = completionAns[titleNode.innerText]
        titleNode.append(
            resultNode(question.title),
            resultNode((question.stdAnswer || "").split("##%_YZPRLFH_%##").join(" / "))
        )
    }
}
export function setHomeworkAnswer(homeworkAns: ApiResponseType["selectQustion"]["data"]["homeworkAns"] = {}) {
    clearResults()
    const homeworks = document.querySelectorAll(".f-richEditorText.j-richTxt.f-fl")
    for (let i = 0; i < homeworks.length; i++) {
        if (Object.prototype.hasOwnProperty.call(homeworkAns, String(i)))
            homeworks.item(i)?.append(resultNode(homeworkAns[String(i)].answer || ""))
    }
}
const reviewQuestionSelector = ".u-analysisQuestion.analysisMode"
const reviewActionsSelector = ".u-homework-evaAction"
const defaultComment = "666"

function isShown(element: HTMLElement | null): element is HTMLElement {
    if (!element?.isConnected || element.closest('[hidden], [aria-hidden="true"], .f-dn')) return false
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        const style = node.ownerDocument.defaultView?.getComputedStyle?.(node) || node.style
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false
    }
    return true
}

function canUse(element: HTMLElement | null): element is HTMLElement {
    return isShown(element) && !element.matches(':disabled, [aria-disabled="true"], .f-disabled, .u-btn-disabled')
}

export function peerReviewFields() {
    const scores: HTMLInputElement[] = []
    const comments: HTMLTextAreaElement[] = []
    let anchor: HTMLElement | undefined
    for (const question of document.querySelectorAll<HTMLElement>(reviewQuestionSelector)) {
        if (!isShown(question)) continue
        const groups = new Map<string | Element, HTMLInputElement>()
        for (const radio of question.querySelectorAll<HTMLInputElement>('input[type="radio"]')) {
            if (radio.matches(':disabled, [aria-disabled="true"]')) continue
            if (!isShown(radio.closest<HTMLElement>("label") || radio.parentElement)) continue
            // The site's rubric lists scores in ascending order, as in the original extension.
            const group = radio.name || radio.closest(".s")
            if (group) groups.set(group, radio)
        }
        const fields = [...question.querySelectorAll("textarea")].filter((field) => !field.readOnly && canUse(field))
        if (groups.size || fields.length) anchor ??= question
        scores.push(...groups.values())
        comments.push(...fields)
    }
    return { anchor, scores, comments }
}

function fillScores(scores: HTMLInputElement[]) {
    for (const radio of scores) {
        if (!radio.checked) radio.click()
        if (!radio.checked) throw new Error("页面未接受互评评分，请检查评分控件")
    }
}

function fillComments(comments: HTMLTextAreaElement[]) {
    for (const textarea of comments) {
        textarea.value = defaultComment
        textarea.dispatchEvent(new Event("input", { bubbles: true }))
        textarea.dispatchEvent(new Event("change", { bubbles: true }))
    }
}

export function scorePeerReview() {
    const { scores } = peerReviewFields()
    if (!scores.length) throw new Error("未找到可填写的互评评分")
    fillScores(scores)
}

export function commentPeerReview() {
    const { comments } = peerReviewFields()
    if (!comments.length) throw new Error("未找到可填写的互评点评")
    fillComments(comments)
    comments[0].scrollIntoView?.({ block: "center", behavior: "smooth" })
}

export function autoEvaluate(fields = peerReviewFields()) {
    if (!fields.anchor) throw new Error("未找到互评表单")
    fillScores(fields.scores)
    fillComments(fields.comments)
}

function peerReviewActions() {
    for (const panel of document.querySelectorAll<HTMLElement>(reviewActionsSelector)) {
        if (!isShown(panel)) continue
        const info = panel.querySelector<HTMLElement>(".xlinfo")
        if (info) {
            return {
                info,
                submit: panel.querySelector<HTMLElement>(".bottombtnwrap .j-submitbtn"),
                next: info.querySelector<HTMLElement>(".j-gotonext")
            }
        }
    }
}

export function hasPeerReviewSubmission() {
    const actions = peerReviewActions()
    return !!actions && !isShown(actions.info) && isShown(actions.submit)
}

export async function batchEvaluate(
    times: number,
    updateCaller: (finish: number, total: number) => void,
    signal?: AbortSignal
) {
    if (!Number.isInteger(times) || times < 1 || times > 5) throw new Error("批次数量无效")
    const startUrl = location.href
    function checkPage() {
        if (signal?.aborted || location.href !== startUrl) throw new Error("互评页面已切换或操作已取消")
    }
    let previousFields: ReturnType<typeof peerReviewFields> | undefined
    let finished = 0
    while (finished < times) {
        let fields = peerReviewFields()
        await waitFor(() => {
            checkPage()
            if (!hasPeerReviewSubmission()) return false
            fields = peerReviewFields()
            if (!fields.anchor) return false
            const previous = previousFields
            // The confirmation can close before the next form loads.
            return (
                !previous ||
                fields.anchor !== previous.anchor ||
                fields.scores.some((radio) => !radio.checked || !previous.scores.includes(radio)) ||
                fields.comments.some((field) => field.value !== defaultComment || !previous.comments.includes(field))
            )
        }, signal)
        autoEvaluate(fields)
        await sleep(1000, signal)
        let submit: HTMLElement | undefined
        await waitFor(() => {
            checkPage()
            const current = peerReviewFields()
            if (
                current.anchor !== fields.anchor ||
                current.scores.length !== fields.scores.length ||
                current.comments.length !== fields.comments.length ||
                fields.scores.some((radio, index) => radio !== current.scores[index] || !radio.checked) ||
                fields.comments.some((field, index) => field !== current.comments[index] || field.value !== defaultComment)
            )
                throw new Error("互评表单已变化，请重新核对")
            const actions = peerReviewActions()
            if (!actions || isShown(actions.info) || !canUse(actions.submit)) return false
            submit = actions.submit
            return true
        }, signal)
        checkPage()
        if (!submit || !canUse(submit)) throw new Error("互评提交控件已变化，请重新核对")
        submit.click()
        await waitFor(() => {
            checkPage()
            return isShown(peerReviewActions()?.info || null)
        }, signal)
        updateCaller(++finished, times)
        if (finished === times) break
        const next = peerReviewActions()?.next || null
        if (!canUse(next)) break
        previousFields = fields
        checkPage()
        next.click()
    }
    return finished
}
