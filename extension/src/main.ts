import { useApiAccess } from "./plugins/apiAccess"
import { getUrlParam } from "./plugins/tool"
import { appendSafeHtml } from "./plugins/safeHtml"
import {
    getQuizQuestionKeys,
    isShown,
    type MatchResult,
    setQuizAnswer,
    setHomeworkAnswer,
    peerReviewFields,
    scorePeerReview,
    commentPeerReview,
    autoEvaluate,
    hasPeerReviewSubmission,
    batchEvaluate
} from "./plugins/mooc"
import { newExamHandle, examForm } from "./newExam"
import { brokerRequest } from "./brokerClient"
import { VERSION, supportedPage, standaloneExam } from "./brokerProtocol"

const SPOC_WARNING =
    "当前课程为 SPOC 课程，可能无法获取答案。SPOC 课程可能会有关联的对外课程，你可以尝试搜索并加入，题目大概率是一样的"

function initialize() {
    if (
        (window.top && window.top !== window.self) ||
        !supportedPage(location.href) ||
        document.getElementById("GinsMooc")
    )
        return
    const api = useApiAccess()
    const wrapper = document.createElement("div")
    wrapper.id = "GinsMooc"
    const spocTips = document.createElement("div")
    spocTips.id = "GinsMooc-spoc"
    wrapper.append(spocTips)
    const notice = document.createElement("div")
    notice.id = "GinsMooc-notice"
    wrapper.append(notice)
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
    let active: AbortController | undefined
    let activeKind: "autoCheck" | "manual" | undefined
    let activeCheckKey: string | undefined
    let noticeAbort: AbortController | undefined
    let noticeStarted = false
    let displayedNoticeId: string | undefined
    const dismissedNotices = new Set<string>()
    const isNoticeDismissed = (id: string): boolean => {
        if (dismissedNotices.has(id)) return true
        try {
            return (localStorage.getItem("Gins-ignore-notice") || "").split(",").includes(id)
        } catch {
            return false
        }
    }
    let lastHref = location.href,
        stateKey = "",
        prepared = false,
        examlist = false
    let kind: "quiz" | "homework" | "newExam" | undefined
    let scheduled: ReturnType<typeof setTimeout> | undefined

    const readPrepState = () => {
        const prepare = [...document.querySelectorAll<HTMLElement>(".j-prepare.prepare, .j-homework-paper")].some(
            isShown
        )
        const isExamlist = location.hash.includes("examlist")
        const isPrepared = prepare || isExamlist
        return { prepared: isPrepared, examlist: isExamlist }
    }
    const stateKeyFor = (href: string, isPrepared: boolean, isExamlist: boolean) =>
        `${href}|${isPrepared}|${isExamlist}`
    const syncCoveredState = (coveredKey: string | undefined) => {
        if (!coveredKey) return
        const live = readPrepState()
        if (stateKeyFor(location.href, live.prepared, live.examlist) === coveredKey) {
            prepared = live.prepared
            examlist = live.examlist
            stateKey = coveredKey
        }
    }

    const cancel = () => {
        const coveredKey = activeCheckKey
        active?.abort()
        active = undefined
        activeKind = undefined
        activeCheckKey = undefined
        syncCoveredState(coveredKey)
        status.textContent = "操作已取消"
        updateUi()
    }
    const run = async (
        job: (signal: AbortSignal) => Promise<void>,
        mode: "autoCheck" | "manual" = "manual",
        checkKey?: string
    ) => {
        active?.abort()
        const controller = new AbortController()
        active = controller
        activeKind = mode
        activeCheckKey = checkKey
        updateUi()
        try {
            await job(controller.signal)
        } catch (error) {
            if (active === controller) status.textContent = error instanceof Error ? error.message : "操作失败，请重试"
        } finally {
            if (active === controller) {
                const coveredKey = activeCheckKey
                active = undefined
                activeKind = undefined
                activeCheckKey = undefined
                syncCoveredState(coveredKey)
                updateUi()
                if (wrapper.isConnected) {
                    const live = readPrepState()
                    if (
                        (live.prepared || live.examlist) &&
                        getUrlParam("id") &&
                        stateKeyFor(location.href, live.prepared, live.examlist) !== stateKey
                    ) {
                        sync(true)
                    }
                }
            }
        }
    }
    const loadNotice = () => {
        if (noticeStarted) return
        noticeStarted = true
        noticeAbort?.abort()
        const requestHref = location.href
        const controller = new AbortController()
        noticeAbort = controller
        void api("getNotice", { version: `v${VERSION}` }, undefined, controller.signal)
            .then((response) => {
                if (controller.signal.aborted || !supportedPage(location.href)) return
                if (!response.data) {
                    notice.replaceChildren()
                    displayedNoticeId = undefined
                    return
                }
                const id = String(response.data.id)
                if (isNoticeDismissed(id) || !response.data.content) {
                    notice.replaceChildren()
                    displayedNoticeId = undefined
                    return
                }
                notice.replaceChildren()
                appendSafeHtml(notice, response.data.content, "notice")
                if (!notice.textContent?.trim()) {
                    notice.replaceChildren()
                    displayedNoticeId = undefined
                    return
                }
                displayedNoticeId = id
                const close = document.createElement("button")
                close.type = "button"
                close.className = "gin-notice-close"
                close.textContent = "不再提醒"
                close.onclick = () => {
                    dismissedNotices.add(id)
                    try {
                        const previous = (localStorage.getItem("Gins-ignore-notice") || "").split(",").slice(-99)
                        localStorage.setItem("Gins-ignore-notice", [...previous, id].join(","))
                    } catch {
                        /* Dismissal still works for this document. */
                    }
                    notice.replaceChildren()
                    displayedNoticeId = undefined
                }
                notice.append(close)
            })
            .catch(() => {
                /* Notice is optional; reset only if the URL actually changed from requestHref. */
                if (noticeAbort === controller && location.href !== requestHref) {
                    noticeStarted = false
                }
            })
            .finally(() => {
                if (noticeAbort === controller) noticeAbort = undefined
            })
    }
    const checkCourse = async (signal: AbortSignal) => {
        const testId = getUrlParam("id"),
            courseId = getUrlParam("tid")
        if ((!prepared && !examlist) || !testId) {
            status.textContent = ""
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
        try {
            await brokerRequest({ operation: "refreshCourse", params: { tid: courseId } }, signal, (progress) => {
                if (!signal.aborted)
                    status.textContent = `正在更新课程...${
                        progress.total ? Math.floor((progress.finished / progress.total) * 100) : 0
                    }%`
            })
        } catch (error) {
            if (signal.aborted) return
            const message = error instanceof Error ? error.message : "更新中断"
            if (/断开|超时|中断|网络请求失败|Failed to fetch|NetworkError/i.test(message))
                throw new Error(message + "。更新结果未确认，请稍后点击检查/更新课程，先核对试卷状态")
            throw error
        }
        if (!signal.aborted) status.textContent = "课程更新完成"
    }
    const syncBeforeAction = () => {
        sync(false)
    }
    const ensureActionAllowed = (btn: HTMLButtonElement): boolean => {
        syncBeforeAction()
        if (!supportedPage(location.href)) return false
        if (btn.hidden) {
            sync(true)
            return false
        }
        return true
    }
    const answerButton = button("GinsMooc-answer", "获取答案", () => {
        if (!ensureActionAllowed(answerButton)) return
        stateKey = currentStateKey()
        void run(async (signal) => {
            status.textContent = "正在获取答案，请稍后..."
            let result: MatchResult
            if (kind === "newExam") result = await newExamHandle(signal)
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
                result =
                    kind === "quiz"
                        ? setQuizAnswer(response.data.choiceAns, response.data.completionAns)
                        : setHomeworkAnswer(response.data.homeworkAns)
            }
            if (!signal.aborted)
                status.textContent = !result.matched
                    ? "未匹配到答案，请检查题目是否已加载"
                    : result.matched < result.total
                    ? "仅匹配到部分答案（" + result.matched + "/" + result.total + "）"
                    : "答案获取完成"
        }, "manual")
    })
    const checkButton = button("GinsMooc-check", "检查/更新课程", () => {
        if (!ensureActionAllowed(checkButton)) return
        const key = currentStateKey()
        stateKey = key
        void run(checkCourse, "manual", key)
    })
    const scoreButton = button("GinsMooc-score", "一键评分", () => {
        if (!ensureActionAllowed(scoreButton)) return
        void run(async () => {
            scorePeerReview()
            status.textContent = "已填写评分"
        }, "manual")
    })
    const commentButton = button("GinsMooc-comment", "一键点评", () => {
        if (!ensureActionAllowed(commentButton)) return
        void run(async () => {
            commentPeerReview()
            status.textContent = "已填写点评"
        }, "manual")
    })
    const evaluateButton = button("GinsMooc-evaluate", "一键互评", () => {
        if (!ensureActionAllowed(evaluateButton)) return
        void run(async () => {
            const fields = peerReviewFields()
            autoEvaluate(fields)
            fields.anchor?.scrollIntoView?.({ block: "start", behavior: "smooth" })
            status.textContent = "已填写评分及点评"
        }, "manual")
    })
    const batchButton = button("GinsMooc-batch", "自动互评", () => {
        if (!ensureActionAllowed(batchButton)) return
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
                if (!signal.aborted) status.textContent = `已完成 ${finished} 次互评`
            } catch (error) {
                if (!completed) throw error
                const reason = error instanceof Error ? error.message : "操作失败"
                throw new Error(`已确认提交 ${completed} 次，批量互评已停止：${reason}`)
            }
        }, "manual")
    })
    const cancelButton = button("GinsMooc-cancel", "取消", cancel)
    const status = document.createElement("div")
    status.id = "GinsMooc-status"
    status.className = "gin-state-tips"
    status.setAttribute("role", "status")
    status.setAttribute("aria-live", "polite")
    controls.append(status)

    function updateUi(review = peerReviewFields()) {
        const busyManual = !!active && activeKind !== "autoCheck"
        answerButton.hidden = !kind || (kind === "quiz" && prepared)
        answerButton.disabled = busyManual
        checkButton.hidden = (!prepared && !examlist) || !getUrlParam("id")
        checkButton.disabled = !!active
        scoreButton.hidden = !review.scores.length
        commentButton.hidden = !review.comments.length
        evaluateButton.hidden = !review.scores.length || !review.comments.length
        batchButton.hidden = !review.anchor || !hasPeerReviewSubmission(review)
        scoreButton.disabled = commentButton.disabled = evaluateButton.disabled = batchButton.disabled = busyManual
        cancelButton.hidden = !active
    }
    function currentStateKey() {
        return stateKeyFor(location.href, prepared, examlist)
    }
    function sync(autoStart = true) {
        clearTimeout(scheduled)
        scheduled = undefined
        if (lastHref !== location.href) {
            const hadActive = !!active
            active?.abort()
            active = undefined
            activeKind = undefined
            activeCheckKey = undefined
            if (noticeAbort) {
                noticeAbort.abort()
                noticeAbort = undefined
                noticeStarted = false
            }
            status.textContent = hadActive ? "导航已取消请求" : ""
            lastHref = location.href
            stateKey = ""
        }
        if (!supportedPage(location.href)) {
            noticeAbort?.abort()
            noticeAbort = undefined
            noticeStarted = false
            notice.replaceChildren()
            displayedNoticeId = undefined
            spocTips.textContent = ""
            wrapper.remove()
            updateUi()
            return
        }
        spocTips.textContent = location.href.includes("/spoc") ? SPOC_WARNING : ""
        kind = standaloneExam(new URL(location.href).pathname)
            ? "newExam"
            : /quiz|examObject/.test(location.hash)
            ? "quiz"
            : /hw|examSubjective/.test(location.hash)
            ? "homework"
            : undefined
        const nextPrep = readPrepState()
        examlist = nextPrep.examlist
        prepared = nextPrep.prepared
        const visible = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)].find(isShown)
        const legacy = visible(".learnPageContentLeft")
        const review = peerReviewFields()
        const container =
            kind === "newExam"
                ? examForm()?.parentElement
                : legacy ||
                  visible(".learn-assessment-shell") ||
                  visible("main#learn-main-content") ||
                  review.anchor?.closest("form") ||
                  review.anchor?.parentElement
        if (!container && wrapper.isConnected) wrapper.remove()
        if (container && wrapper.parentElement !== container) {
            wrapper.className = container === legacy ? "m-learnbox" : "gin-newui"
            container.prepend(wrapper)
        }
        updateUi(review)
        if (wrapper.isConnected) {
            loadNotice()
            const nextKey = currentStateKey()
            if (nextKey !== stateKey) {
                if (active && activeCheckKey === nextKey) {
                    stateKey = nextKey
                } else if (autoStart) {
                    if ((!prepared && !examlist) || !getUrlParam("id")) {
                        stateKey = nextKey
                    } else if (!active) {
                        stateKey = nextKey
                        void run(checkCourse, "autoCheck", nextKey)
                    }
                }
            }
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
        const hadActive = !!active
        active?.abort()
        active = undefined
        activeKind = undefined
        activeCheckKey = undefined
        noticeAbort?.abort()
        noticeAbort = undefined
        if (hadActive) status.textContent = ""
        stateKey = ""
        observer.disconnect()
        clearTimeout(scheduled)
        scheduled = undefined
        clearInterval(routeTimer)
        updateUi()
    })
    window.addEventListener("pageshow", (event) => {
        if (event.persisted) {
            if (displayedNoticeId && isNoticeDismissed(displayedNoticeId)) {
                notice.replaceChildren()
                displayedNoticeId = undefined
            }
            noticeStarted = false
            observe()
            clearInterval(routeTimer)
            routeTimer = startRouteWatch()
            sync()
        }
    })
    // Initialize only after UI handlers exist: direct-open quiz routes must expose the button.
    sync()
}
initialize()
