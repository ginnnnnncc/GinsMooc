import { useApiAccess } from "./plugins/apiAccess"
import { getUrlParam } from "./plugins/tool"
import {
    getQuizQuestionKeys,
    setQuizAnswer,
    setHomeworkAnswer,
    peerReviewFields,
    scorePeerReview,
    commentPeerReview,
    autoEvaluate,
    hasPeerReviewSubmission,
    batchEvaluate
} from "./plugins/mooc"
import { newExamHandle } from "./newExam"
import { allowThirdParty, hasThirdPartyConsent, revokeThirdParty } from "./brokerClient"
import { brokerRequest } from "./brokerClient"
import { VERSION, supportedPage } from "./brokerProtocol"

function initialize() {
    if (!supportedPage(location.href) || document.getElementById("GinsMooc")) return
    const api = useApiAccess()
    const wrapper = document.createElement("section")
    wrapper.id = "GinsMooc"
    const privacy = document.createElement("p")
    privacy.textContent =
        "第三方服务 ginnnnnn.top：同意后会获取公告、检查/更新课程；点击查询会发送测验/课程标识、选项标识和填空题文本（新考试先同站读取试卷）。服务器可看到 IP 等网络元数据。Cookie/CSRF 仅用于同站 RPC，不发送到第三方。不保证服务端留存策略。仅本页同意，导航后需重新同意。"
    wrapper.append(privacy)
    const controls = document.createElement("div")
    controls.className = "gin-function"
    wrapper.append(controls)
    const button = (id: string, label: string, click: () => void) => {
        const node = document.createElement("button")
        node.id = id
        node.type = "button"
        node.className = "u-btn u-btn-default"
        node.textContent = label
        node.onclick = click
        controls.append(node)
        return node
    }
    const notice = document.createElement("div")
    notice.id = "GinsMooc-notice"
    wrapper.append(notice)
    const status = document.createElement("div")
    status.id = "GinsMooc-status"
    status.className = "gin-state-tips"
    status.setAttribute("role", "status")
    status.setAttribute("aria-live", "polite")
    wrapper.append(status)
    let active: AbortController | undefined
    let lastHref = location.href,
        stateKey = "",
        prepared = false,
        examlist = false
    let kind: "quiz" | "homework" | "newExam" | undefined
    let scheduled: ReturnType<typeof setTimeout> | undefined

    const cancel = () => {
        active?.abort()
        active = undefined
        status.textContent = "操作已取消（已提交的互评无法撤回）"
        updateUi()
    }
    const run = async (job: (signal: AbortSignal) => Promise<void>) => {
        active?.abort()
        const controller = new AbortController()
        active = controller
        updateUi()
        try {
            await job(controller.signal)
        } catch (error) {
            if (active === controller) status.textContent = error instanceof Error ? error.message : "操作失败，请重试"
        } finally {
            if (active === controller) {
                active = undefined
                updateUi()
            }
        }
    }
    const checkCourse = async (signal: AbortSignal) => {
        const testId = getUrlParam("id"),
            courseId = getUrlParam("tid")
        if ((!prepared && !examlist) || !testId) {
            status.textContent = "可点击获取答案"
            return
        }
        status.textContent = "正在检查课程..."
        const res = await api("checkTestExist", { tid: testId, type: "isExisting" }, undefined, signal)
        if (signal.aborted) return
        if (res.data.existing) {
            status.textContent = "已准备就绪"
            return
        }
        if (!courseId) throw new Error("缺少课程标识，无法更新")
        await brokerRequest({ operation: "refreshCourse", params: { tid: courseId } }, signal, (progress) => {
            if (!signal.aborted)
                status.textContent = `正在更新课程...${
                    progress.total ? Math.round((progress.finished / progress.total) * 100) : 0
                }%`
        })
        if (!signal.aborted) status.textContent = "课程更新完成"
    }
    const consentButton = button("GinsMooc-consent", "同意本页第三方请求", () => {
        allowThirdParty()
        stateKey = currentStateKey()
        void run(async (signal) => {
            status.textContent = "正在获取公告..."
            try {
                const response = await api("getNotice", { version: `v${VERSION}` }, undefined, signal)
                if (!signal.aborted) {
                    let ignored = false
                    try {
                        ignored = (localStorage.getItem("Gins-ignore-notice") || "")
                            .split(",")
                            .includes(String(response.data.id))
                    } catch {
                        /* Storage can be disabled; the notice still displays. */
                    }
                    if (!ignored) {
                        notice.textContent = response.data.content
                        const close = document.createElement("button")
                        close.type = "button"
                        close.textContent = "不再提醒此公告"
                        close.onclick = () => {
                            try {
                                const previous = (localStorage.getItem("Gins-ignore-notice") || "")
                                    .split(",")
                                    .slice(-99)
                                localStorage.setItem(
                                    "Gins-ignore-notice",
                                    [...previous, String(response.data.id)].join(",")
                                )
                            } catch {
                                /* Dismissal still works for this document. */
                            }
                            notice.replaceChildren()
                        }
                        notice.append(close)
                    }
                }
            } catch (error) {
                if (signal.aborted) return
                notice.textContent = `公告获取失败：${error instanceof Error ? error.message : "请重试"}`
            }
            if (!signal.aborted) await checkCourse(signal)
        })
    })
    const revokeButton = button("GinsMooc-revoke", "撤销本页同意", () => {
        cancel()
        revokeThirdParty()
        notice.replaceChildren()
        status.textContent = "已撤销本页同意"
        updateUi()
    })
    const answerButton = button("GinsMooc-answer", "获取答案", () => {
        void run(async (signal) => {
            status.textContent = "正在获取答案，请稍后..."
            if (kind === "newExam") await newExamHandle(signal)
            else {
                const testId = getUrlParam("id")
                if (!testId) throw new Error("缺少测验标识")
                const response = await api(
                    "selectQustion",
                    { tid: testId },
                    kind === "quiz" ? getQuizQuestionKeys() : {},
                    signal
                )
                if (signal.aborted) return
                if (kind === "quiz") setQuizAnswer(response.data.choiceAns, response.data.completionAns)
                else if (kind === "homework") setHomeworkAnswer(response.data.homeworkAns)
            }
            if (!signal.aborted) status.textContent = "答案获取完成；请自行核对"
        })
    })
    const checkButton = button("GinsMooc-check", "检查/更新课程", () => {
        void run(checkCourse)
    })
    const scoreButton = button("GinsMooc-score", "一键评分", () => {
        void run(async () => {
            scorePeerReview()
            status.textContent = "已填写评分，请自行核对再提交"
        })
    })
    const commentButton = button("GinsMooc-comment", "一键点评", () => {
        void run(async () => {
            commentPeerReview()
            status.textContent = "已填写点评，请自行核对再提交"
        })
    })
    const evaluateButton = button("GinsMooc-evaluate", "一键互评（仅填写）", () => {
        void run(async () => {
            const fields = peerReviewFields()
            autoEvaluate(fields)
            fields.anchor?.scrollIntoView?.({ block: "start", behavior: "smooth" })
            status.textContent = "已填写评分及点评，请自行核对再提交"
        })
    })
    const batchButton = button("GinsMooc-batch", "自动互评（最多5次）", () => {
        if (
            !window.confirm(
                "此功能将填写评分及点评并真实提交最多5次互评。请确认符合课程规则；已提交内容无法撤回。继续？"
            )
        )
            return
        void run(async (signal) => {
            status.textContent = "自动互评中..."
            let completed = 0
            try {
                const finished = await batchEvaluate(
                    5,
                    (count, total) => {
                        completed = count
                        status.textContent = `自动互评（${count} / ${total}）`
                    },
                    signal
                )
                if (!signal.aborted) status.textContent = `已提交 ${finished} 次互评`
            } catch (error) {
                if (!completed) throw error
                const reason = error instanceof Error ? error.message : "操作失败"
                throw new Error(`已确认提交 ${completed} 次，批量互评已停止：${reason}`)
            }
        })
    })
    const cancelButton = button("GinsMooc-cancel", "取消当前操作", cancel)

    function updateUi(review = peerReviewFields()) {
        const consent = hasThirdPartyConsent()
        consentButton.hidden = consent
        revokeButton.hidden = !consent
        answerButton.hidden = !kind || (kind === "quiz" && prepared)
        answerButton.disabled = !consent || !!active
        checkButton.hidden = !prepared && !examlist
        checkButton.disabled = !consent || !!active
        scoreButton.hidden = !review.scores.length
        commentButton.hidden = !review.comments.length
        evaluateButton.hidden = !review.scores.length || !review.comments.length
        batchButton.hidden = !review.anchor || !hasPeerReviewSubmission()
        scoreButton.disabled = commentButton.disabled = evaluateButton.disabled = batchButton.disabled = !!active
        cancelButton.hidden = !active
    }
    function currentStateKey() {
        return `${location.href}|${prepared}|${examlist}`
    }
    function sync() {
        scheduled = undefined
        if (lastHref !== location.href) {
            active?.abort()
            active = undefined
            revokeThirdParty()
            notice.replaceChildren()
            status.textContent = "导航已取消请求；请重新同意本页第三方请求"
            lastHref = location.href
            stateKey = ""
        }
        if (!supportedPage(location.href)) {
            wrapper.remove()
            updateUi()
            return
        }
        kind = location.href.includes("newExam")
            ? "newExam"
            : /quiz|examObject/.test(location.hash)
            ? "quiz"
            : /hw|examSubjective/.test(location.hash)
            ? "homework"
            : undefined
        const prepare = document.querySelector(".j-prepare.prepare")
        examlist = location.hash.includes("examlist")
        prepared =
            (!!prepare && !prepare.classList.contains("f-dn")) ||
            !!document.querySelector(".j-homework-paper") ||
            examlist
        const legacy = document.querySelector(".learnPageContentLeft")
        const review = peerReviewFields()
        const container =
            legacy ||
            document.querySelector(".learn-assessment-shell") ||
            document.querySelector("main#learn-main-content") ||
            (kind === "newExam" ? document.querySelector("#app form")?.parentElement : null) ||
            review.anchor?.closest("form") ||
            review.anchor?.parentElement
        if (container && wrapper.parentElement !== container) {
            wrapper.className = legacy ? "m-learnbox" : "gin-newui"
            container.prepend(wrapper)
        }
        updateUi(review)
        const nextKey = currentStateKey()
        if (nextKey !== stateKey) {
            stateKey = nextKey
            if (hasThirdPartyConsent() && (prepared || examlist) && !active) void run(checkCourse)
        }
    }
    const schedule = () => {
        if (scheduled === undefined) scheduled = setTimeout(sync, 100)
    }
    const observer = new MutationObserver((records) => {
        if (records.some((record) => !wrapper.contains(record.target))) schedule()
    })
    const observe = () =>
        observer.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "style", "hidden", "disabled", "readonly", "aria-hidden", "aria-disabled"]
        })
    observe()
    const routeChanged = () => {
        clearTimeout(scheduled)
        sync()
    }
    const startRouteWatch = () =>
        setInterval(() => {
            if (location.href !== lastHref) routeChanged()
            else if (!wrapper.isConnected) schedule()
        }, 1000)
    let routeTimer = startRouteWatch()
    window.addEventListener("hashchange", routeChanged)
    window.addEventListener("popstate", routeChanged)
    window.addEventListener("pagehide", () => {
        active?.abort()
        active = undefined
        revokeThirdParty()
        observer.disconnect()
        clearTimeout(scheduled)
        scheduled = undefined
        clearInterval(routeTimer)
    })
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) {
            revokeThirdParty()
            observe()
            routeTimer = startRouteWatch()
            sync()
        }
    })
    // Initialize only after UI handlers exist: direct-open quiz routes must expose the button.
    sync()
}
initialize()
