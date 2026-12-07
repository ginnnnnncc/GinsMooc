import { useApiAccess } from "./plugins/apiAccess"
import { csrfFromCookie, getUrlParam } from "./plugins/tool"
import { hasThirdPartyConsent } from "./brokerClient"

export async function newExamHandle(signal?: AbortSignal): Promise<void> {
    if (!hasThirdPartyConsent()) throw new Error("请先同意本页第三方数据传输")
    const apiAccess = useApiAccess()
    const info = await apiAccess(
        "getNewExamInfo",
        { csrfKey: csrfFromCookie(document.cookie) },
        { answerformId: getUrlParam("aid") || "", examId: getUrlParam("eid") || "" },
        signal
    )
    const oidList = info.result.questions.flatMap((question) => question.optionDtos.map((option) => option.id))
    const answers = await apiAccess("selectQustion", { tid: info.result.tid }, { oidList }, signal)
    if (signal?.aborted) throw new Error("操作已取消")
    const options = document.querySelectorAll<HTMLDivElement>(".ant-checkbox-group>div, .ant-radio-group>div")
    options.forEach((option) => option.classList.remove("gin-answer-item"))
    for (const id of answers.data.choiceAns || []) options[oidList.indexOf(id)]?.classList.add("gin-answer-item")
}
