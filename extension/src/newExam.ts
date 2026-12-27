import { useApiAccess } from "./plugins/apiAccess"
import { csrfFromCookie, getUrlParam, sleep } from "./plugins/tool"
import { isShown, type MatchResult } from "./plugins/mooc"
import { normalizeId } from "./brokerProtocol"
import type { Identifier } from "./type/api"

export function examForm() {
    const forms = [...document.querySelectorAll<HTMLElement>("#app form")].filter(isShown)
    return forms.length === 1 ? forms[0] : undefined
}

const groupSelector = ".ant-checkbox-group, .ant-radio-group"

function optionIdentity(option: HTMLElement, expected: Set<Identifier>) {
    const inputs = option.querySelectorAll("input")
    if (inputs.length > 1) return null
    const input = inputs[0]
    const ids = new Set<Identifier>()
    for (const node of [option, input]) {
        if (!node) continue
        for (const raw of [node.dataset.optionId, node.dataset.oid, node.dataset.id]) {
            if (raw === undefined) continue
            const id = normalizeId(raw)
            if (id === undefined || !expected.has(id)) return null
            ids.add(id)
        }
    }
    // AntD also uses local indices, letters and default HTML values.
    for (const raw of [option.id, input?.id, input?.getAttribute("value")]) {
        const id = normalizeId(raw)
        if (id !== undefined && expected.has(id)) ids.add(id)
    }
    return ids.size > 1 ? null : [...ids][0]
}

function mapOptions(form: HTMLElement, paper: Identifier[][]) {
    // Some standalone layouts place the groups alongside the only form under #app.
    const root = [...form.querySelectorAll<HTMLElement>(groupSelector)].some(isShown) ? form : form.parentElement!
    const groups = [...root.querySelectorAll<HTMLElement>(groupSelector)]
        .filter(isShown)
        .map((group) =>
            [...group.children].filter(
                (item): item is HTMLElement => item.matches("div, label") && isShown(item as HTMLElement)
            )
        )
    const aligned = groups.length === paper.length && groups.every((group, i) => group.length === paper[i].length)
    const options = new Map<Identifier, HTMLElement | null>()
    const expected = new Set(paper.flat())
    const identities = groups.map((group) => group.map((option) => optionIdentity(option, expected)))
    const positional =
        aligned && identities.every((group, i) => group.every((id, j) => id === undefined || id === paper[i][j]))
    groups.forEach((group, i) =>
        group.forEach((option, j) => {
            const id = positional ? paper[i][j] : identities[i][j]
            if (id && expected.has(id)) options.set(id, options.has(id) ? null : option)
        })
    )
    return { root, options, aligned }
}

export async function newExamHandle(signal?: AbortSignal): Promise<MatchResult> {
    const form = examForm()
    if (!form) throw new Error("请等待考试表单加载完成")
    const href = location.href
    const checkForm = () => {
        if (signal?.aborted || location.href !== href || examForm() !== form)
            throw new Error("考试表单已变化，请重新获取")
    }
    const apiAccess = useApiAccess()
    const info = await apiAccess(
        "getNewExamInfo",
        { csrfKey: csrfFromCookie(document.cookie) },
        { answerformId: getUrlParam("aid") || "", examId: getUrlParam("eid") || "" },
        signal
    )
    checkForm()
    const paper = info.result.questions.map((q) => q.optionDtos.map((o) => o.id)).filter((group) => group.length)
    const oidList = paper.flat()
    if (!oidList.length) throw new Error("本试卷没有可查询的选择题")
    if (new Set(oidList).size !== oidList.length) throw new Error("试卷选项标识重复，无法安全匹配")
    const answers = await apiAccess("selectQustion", { tid: info.result.tid }, { oidList }, signal)
    checkForm()
    const ids = answers.data.choiceAns || []
    if (!ids.length) return { matched: 0, total: 0 }
    let layout = mapOptions(form, paper)
    for (let i = 0; i < 15 && !layout.aligned && !ids.every((id) => layout.options.get(id)); i++) {
        await sleep(100, signal)
        checkForm()
        layout = mapOptions(form, paper)
    }
    const highlights = ids.flatMap((id) => layout.options.get(id) || [])
    if (highlights.length) {
        layout.root.querySelectorAll("[data-gin-option]").forEach((node) => {
            node.classList.remove("gin-answer-item")
            node.removeAttribute("data-gin-option")
        })
        for (const node of highlights) {
            node.classList.add("gin-answer-item")
            node.dataset.ginOption = "true"
        }
    }
    return { matched: highlights.length, total: ids.length }
}
