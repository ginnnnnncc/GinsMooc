import { sleep, waitFor } from "./tool"
import { appendSafeHtml } from "./safeHtml"
import { normalizeId } from "../brokerProtocol"
import type { ApiResponseType, Identifier } from "../type/api"

export type MatchResult = { matched: number; total: number }

function quizOptions() {
    const options = new Map<Identifier, HTMLInputElement | null>()
    for (const input of document.querySelectorAll<HTMLInputElement>('input[id^="op_"]')) {
        const match = /^op_[^_]+_(\d{1,32})[a-zA-Z0-9]{13}$/.exec(input.id)
        const id = normalizeId(match?.[1])
        const label = input.nextElementSibling as HTMLElement | null
        const wrapper = input.closest("label")
        if (!id || (!isShown(input) && !(label?.matches("label") && isShown(label)) && !isShown(wrapper))) continue
        options.set(id, options.has(id) ? null : input)
    }
    return options
}

function blankTitles() {
    const titles: HTMLElement[] = []
    for (const question of document.querySelectorAll(".m-FillBlank.examMode.u-questionItem")) {
        const title = question.querySelector<HTMLElement>(".j-richTxt")
        if (isShown(title)) titles.push(title)
    }
    return titles
}

export function getQuizQuestionKeys() {
    return { oidList: [...quizOptions().keys()], titleList: blankTitles().map((title) => title.innerText) }
}

function resultNode(raw: string, field: "rich" | "stdAnswer" = "rich"): HTMLDivElement | null {
    const node = document.createElement("div")
    node.dataset.ginResult = "true"
    node.classList.add("gin-answer-item")
    appendSafeHtml(node, raw, field)
    if (!node.firstElementChild) node.classList.add("gin-answer-plain")
    return node.textContent?.trim() || node.querySelector("img") ? node : null
}
export function setQuizAnswer(
    choiceAns: Identifier[] = [],
    completionAns: ApiResponseType["selectQustion"]["data"]["completionAns"] = {}
): MatchResult {
    const options = quizOptions()
    const highlights = choiceAns.flatMap((id) => options.get(id) || [])
    const results = new Map<HTMLElement, HTMLElement[]>()
    const titles = blankTitles()
    const keys = new Map<string, HTMLElement | null>()
    for (const title of titles) keys.set(title.innerText, keys.has(title.innerText) ? null : title)
    for (const [key, question] of Object.entries(completionAns)) {
        const title = keys.get(key)
        if (!title || !question?.stdAnswer) continue
        const answer = resultNode(question.stdAnswer, "stdAnswer")
        if (!answer) continue
        const heading = question.title && resultNode(question.title)
        results.set(title, heading ? [heading, answer] : [answer])
    }
    const matched = highlights.length + results.size
    if (matched) {
        document.querySelectorAll("input.gin-answer").forEach((node) => node.classList.remove("gin-answer"))
        for (const input of highlights) input.classList.add("gin-answer")
        for (const title of titles)
            title.parentElement?.querySelectorAll("[data-gin-result]").forEach((node) => node.remove())
        // Keep each live title (including rendered line breaks) unchanged for subsequent requests.
        for (const [title, nodes] of results) title.after(...nodes)
    }
    return { matched, total: choiceAns.length + Object.keys(completionAns).length }
}

export function setHomeworkAnswer(
    homeworkAns: ApiResponseType["selectQustion"]["data"]["homeworkAns"] = {}
): MatchResult {
    const papers = [...document.querySelectorAll<HTMLElement>(".j-homework-paper")].filter(isShown)
    const total = Object.keys(homeworkAns).length
    if (papers.length > 1) return { matched: 0, total }
    const root =
        papers[0] ||
        [
            ...document.querySelectorAll<HTMLElement>(
                ".learnPageContentLeft, .learn-assessment-shell, main#learn-main-content"
            )
        ].find(isShown) ||
        document
    const selector = ".f-richEditorText.j-richTxt.f-fl"
    const questions = [...root.querySelectorAll<HTMLElement>(".u-questionItem")].filter(isShown)
    // Preserve question indexes even when an individual editor cannot be identified.
    const hosts = questions.length
        ? questions.map((question) => {
              if (question.matches(selector)) return question
              const editors = [...question.querySelectorAll<HTMLElement>(selector)].filter(isShown)
              return editors.find((editor) => editor.closest(".qaDescription, .j-title")) || editors[0]
          })
        : [...root.querySelectorAll<HTMLElement>(selector)].filter(isShown)
    const results = new Map<HTMLElement, HTMLElement>()
    for (const [key, item] of Object.entries(homeworkAns)) {
        if (!/^(0|[1-9][0-9]*)$/.test(key) || !item?.answer) continue
        const host = hosts[Number(key)]
        if (!host) continue
        const answer = resultNode(item.answer)
        if (answer) results.set(host, answer)
    }
    if (results.size) {
        for (const host of hosts) host?.querySelectorAll("[data-gin-result]").forEach((node) => node.remove())
        for (const [host, node] of results) host.append(node)
    }
    return { matched: results.size, total }
}

const reviewQuestionSelector = ".u-analysisQuestion.analysisMode"
const reviewActionsSelector = ".u-homework-evaAction"
const defaultComment = "666"

export function isShown(element: HTMLElement | null): element is HTMLElement {
    if (!element?.isConnected || element.closest('[hidden], [aria-hidden="true"], .f-dn')) return false
    for (let node: HTMLElement | null = element; node; node = node.parentElement) {
        const style = node.ownerDocument.defaultView?.getComputedStyle?.(node) || node.style
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false
    }
    return true
}

function enabled(element: HTMLElement) {
    return (
        !element.matches(":disabled") &&
        !element.closest('[disabled], [aria-disabled="true"], .f-disabled, .u-btn-disabled')
    )
}

function canUse(element: HTMLElement | null): element is HTMLElement {
    return isShown(element) && enabled(element)
}

function owner(node: HTMLElement) {
    return node.closest<HTMLElement>(
        "form, .j-homework-paper, [data-paper-id], [data-submission-id], [data-answerform-id]"
    )
}

const reviewShell = ".m-learnbox, .learnPageContentLeft, .learn-assessment-shell, main"

function reviewContainer(questions: HTMLElement[], panels: HTMLElement[]) {
    const anchor = questions[0]
    if (!anchor || panels.length > 1) return null
    const nodes = [...questions, ...panels]
    const explicit = owner(anchor)
    if (nodes.some((node) => owner(node) !== explicit || node.hasAttribute("form"))) return null
    if (explicit) return explicit
    let shell = anchor.closest<HTMLElement>(reviewShell)
    while (shell && !nodes.every((node) => shell?.contains(node)))
        shell = shell.parentElement?.closest<HTMLElement>(reviewShell) || null
    return shell
}

function belongsTo(node: HTMLElement, container: HTMLElement | null) {
    // Explicit form associations can target a different form despite DOM ancestry.
    if (node.hasAttribute("form")) return false
    return container ? container.contains(node) && owner(node) === owner(container) : !owner(node)
}

type PaperIdentity = { key: string; value: string; parts?: Set<string> }

function paperId(container: HTMLElement): PaperIdentity | null | undefined {
    const identified = container.closest("[data-submission-id], [data-answerform-id], [data-paper-id]")
    for (const attribute of ["data-submission-id", "data-answerform-id", "data-paper-id"]) {
        const value = identified?.getAttribute(attribute)?.trim()
        if (value !== undefined) return value ? { key: attribute, value } : null
    }
    const ids = container.querySelectorAll<HTMLInputElement>(
        'input[type="hidden"][name="answerformId"], input[type="hidden"][name="submissionId"], input[type="hidden"][name="paperId"]'
    )
    if (!ids.length) return
    if (ids.length !== 1 || !ids[0].value.trim() || !belongsTo(ids[0], container)) return null
    return { key: ids[0].name, value: ids[0].value.trim() }
}

function topScore(row: HTMLElement) {
    // Inspect the physical last tier before testing availability. Never drop down a tier.
    const tier = row.lastElementChild as HTMLElement | null
    if (!canUse(tier)) return
    const inputs = tier.matches("input") ? [tier as HTMLInputElement] : [...tier.querySelectorAll("input")]
    const radio = inputs[0]
    if (inputs.length !== 1 || !radio.matches('input[type="radio"]') || !enabled(radio)) return
    const label = radio.closest("label")
    if (
        radio.closest('[hidden], [aria-hidden="true"], .f-dn') ||
        (!isShown(radio) && (tier === radio || !canUse(label)))
    )
        return
    return radio
}

export function peerReviewFields() {
    const questions = [...document.querySelectorAll<HTMLElement>(reviewQuestionSelector)].filter(isShown)
    const anchor = questions[0]
    const panels = [...document.querySelectorAll<HTMLElement>(reviewActionsSelector)].filter(isShown)
    const container = reviewContainer(questions, panels)
    const scores: HTMLInputElement[] = []
    const comments: HTMLTextAreaElement[] = []
    let completeScores = true,
        completeComments = true
    // Standalone manual filling is still available for a single question without actions.
    if (!container && (questions.length > 1 || panels.length)) return { anchor, questions, container, scores, comments }
    for (const question of questions) {
        const rows = question.querySelectorAll<HTMLElement>(".s")
        if (!rows.length) completeScores = false
        for (const row of rows) {
            const radio = topScore(row)
            if (radio && belongsTo(radio, container)) scores.push(radio)
            else completeScores = false
        }
        const fields = question.querySelectorAll("textarea")
        const field = fields[0]
        if (
            fields.length === 1 &&
            !field.readOnly &&
            !field.hasAttribute("readonly") &&
            canUse(field) &&
            belongsTo(field, container)
        )
            comments.push(field)
        else completeComments = false
    }
    return {
        anchor,
        questions,
        container,
        scores: completeScores ? scores : [],
        comments: completeComments ? comments : []
    }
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
    if (!fields.scores.length || !fields.comments.length) throw new Error("互评评分或点评不完整，请手动核对")
    fillScores(fields.scores)
    fillComments(fields.comments)
}

function peerReviewActions(container: HTMLElement | null) {
    const panels = [...document.querySelectorAll<HTMLElement>(reviewActionsSelector)].filter(isShown)
    if (!container || panels.length !== 1 || !belongsTo(panels[0], container)) return
    const panel = panels[0]
    const infos = panel.querySelectorAll<HTMLElement>(".xlinfo")
    const submits = panel.querySelectorAll<HTMLElement>(".j-submitbtn")
    if (
        infos.length !== 1 ||
        submits.length !== 1 ||
        !belongsTo(infos[0], container) ||
        !belongsTo(submits[0], container)
    )
        return
    return { panel, info: infos[0], submit: submits[0] }
}

type Review = ReturnType<typeof peerReviewFields>
function submission(fields: Review) {
    if (!fields.container || !fields.scores.length || !fields.comments.length) return
    const actions = peerReviewActions(fields.container)
    if (!actions || isShown(actions.info) || !isShown(actions.submit)) return
    const id = paperId(fields.container)
    if (id === null) return
    return { ...actions, container: fields.container, id }
}

export function hasPeerReviewSubmission(fields = peerReviewFields()) {
    return !!submission(fields)
}

// NEJ may reuse the entire form. Ignore scores, drafts and action messages, which
// change during our own submission. Keep the comparison local to this batch.
function paperFingerprint({ questions, scores }: Review): PaperIdentity | undefined {
    const parts = new Set<string>()
    questions.forEach((question, index) => {
        if (question.id.trim()) parts.add(`id:${index}:${question.id.trim()}`)
        const text: string[] = []
        function collect(element: HTMLElement) {
            for (const child of element.childNodes) {
                if (child.nodeType === 3) text.push(child.textContent || "")
                if (child.nodeType !== 1) continue
                const node = child as HTMLElement
                if (
                    node.matches(
                        ".s, textarea, input, button, .u-homework-evaAction, [data-gin-result], script, style"
                    ) ||
                    !isShown(node)
                )
                    continue
                const url = node.matches("img")
                    ? node.getAttribute("src")
                    : node.matches("a")
                    ? node.getAttribute("href")
                    : null
                if (url?.trim()) parts.add(`${node.tagName}:${index}:${url.trim()}`)
                collect(node)
            }
        }
        collect(question)
        const answer = text.join("").replace(/\s+/g, " ").trim()
        if (answer) parts.add(`text:${index}:${answer}`)
    })
    for (const radio of scores) if (radio.name?.trim()) parts.add("name:" + radio.name.trim())
    if (parts.size) return { key: "fingerprint", value: JSON.stringify([...parts].sort()), parts }
}

function confirmed(info: HTMLElement) {
    const text = info.innerText?.trim() || ""
    if (
        /请先|请给|请填|请选|请打分|未打分|未评分|未填写|不能为空|不完整|失败|错误|异常|未成功|未提交|不能|无法|请重试|error|fail/i.test(
            text
        ) ||
        info.matches(".error, .fail, .warning, [data-status=error], [data-status=fail], [data-status=warning]")
    )
        throw new Error("互评提交失败，请核对页面提示")
    return (
        /提交成功|互评成功|评价成功|评分成功|已成功提交|互评完成|成功完成互评|提交完成|评价完成|已提交|已完成.{0,8}(?:互评|评价)|继续.{0,6}下一份/.test(
            text
        ) ||
        info.matches('[data-status="success"]') ||
        [...info.querySelectorAll<HTMLElement>(".j-gotonext")].some(canUse)
    )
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
    const seen = new Set<string>()
    let expectedId: PaperIdentity | undefined
    let finished = 0
    while (finished < times) {
        checkPage()
        const fields = peerReviewFields()
        const actions = submission(fields)
        if (!actions) throw new Error("无法确认唯一完整的互评表单、评分及提交区，请手动核对")
        const { container, info, panel, submit } = actions
        const id = actions.id ?? paperFingerprint(fields)
        if (finished && (!expectedId || id?.key !== expectedId.key || id.value !== expectedId.value))
            throw new Error("下一份互评作业已变化，请手动核对")
        if (id) {
            if (seen.has(id.value)) throw new Error("互评作业重复，请手动核对")
            seen.add(id.value)
        }
        const samePaper = () => {
            const current = paperId(container)
            return current !== null && current?.key === actions.id?.key && current?.value === actions.id?.value
        }
        autoEvaluate(fields)
        await sleep(1000, signal)
        const readyToSubmit = () => {
            checkPage()
            const current = peerReviewFields()
            const ready = submission(current)
            if (
                !ready ||
                ready.panel !== panel ||
                ready.submit !== submit ||
                ready.info !== info ||
                ready.container !== container ||
                !samePaper() ||
                current.anchor !== fields.anchor ||
                (!actions.id && paperFingerprint(current)?.value !== id?.value) ||
                current.scores.length !== fields.scores.length ||
                current.comments.length !== fields.comments.length ||
                fields.scores.some((radio, index) => radio !== current.scores[index] || !radio.checked) ||
                fields.comments.some(
                    (field, index) => field !== current.comments[index] || field.value !== defaultComment
                )
            )
                throw new Error("互评表单已变化，请重新核对")
            return canUse(submit)
        }
        await waitFor(readyToSubmit, signal)
        if (!readyToSubmit()) throw new Error("互评提交控件已变化，请重新核对")
        submit.click()
        await waitFor(
            () => {
                checkPage()
                if (
                    !samePaper() ||
                    !isShown(panel) ||
                    !belongsTo(panel, container) ||
                    !panel.contains(info) ||
                    !belongsTo(info, container)
                )
                    throw new Error("互评提交结果无法确认，请手动核对")
                return isShown(info) && confirmed(info)
            },
            signal,
            15000,
            "未确认互评提交成功，请手动核对，勿重复提交"
        )
        checkPage()
        if (!samePaper() || !isShown(info) || !confirmed(info)) throw new Error("互评提交结果无法确认，请手动核对")
        updateCaller(++finished, times)
        if (finished === times) break
        const next = [...info.querySelectorAll<HTMLElement>(".j-gotonext")].filter(canUse)
        if (!next.length) break
        checkPage()
        if (next.length !== 1 || !id || !samePaper() || !belongsTo(next[0], container) || !confirmed(info))
            throw new Error("无法确认下一份互评作业，请手动核对")
        next[0].click()
        await waitFor(
            () => {
                checkPage()
                const current = peerReviewFields()
                const ready = submission(current)
                if (!ready) return false
                const candidate = ready.id ?? paperFingerprint(current)
                if (!candidate || candidate.key !== id.key || seen.has(candidate.value)) return false
                // Removing content while loading is not evidence of another paper.
                if (id.parts && (!candidate.parts || ![...candidate.parts].some((part) => !id.parts?.has(part))))
                    return false
                expectedId = candidate
                return true
            },
            signal,
            5000,
            "无法确认已切换到新的互评作业，请手动核对"
        )
    }
    return finished
}
