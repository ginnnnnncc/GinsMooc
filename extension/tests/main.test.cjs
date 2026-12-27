/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { fixture, userscriptFixture, waitUntil } = require("./fixtures/dom.cjs")
const { Response, ReadableStream, TextEncoder, URL, URLSearchParams } = globalThis
const href = "https://www.icourse163.org/learn/fixture#/quiz?id=123456&tid=987654"
const malicious =
    'safe text <img src="https://evil.invalid/pixel" onerror="evil()"><script>evil()</script><a href="javascript:evil()">x</a>'
const quizHtml = `<div class="learnPageContentLeft"><input id="op_x_42abcdefghijklm"><div class="m-FillBlank examMode u-questionItem"><div class="j-richTxt">synthetic question</div></div></div>`
function service(url) {
    if (url.includes("/notice/")) return Response.json({ status: 200, data: { id: 1, content: malicious } })
    return Response.json({
        status: 200,
        data: { choiceAns: [42], completionAns: { "synthetic question": { title: malicious, stdAnswer: malicious } } }
    })
}

function registerMainSuite(prefix, createFixture) {
    const examUrl = "https://www.icourse163.org/mooc/main/newExam?aid=12&eid=34#paper"
    const examHtml =
        '<div id="app"><form><div class="ant-radio-group"><div data-option-id="43">first</div><div data-option-id="42">second</div></div></form></div>'
    const status = (f) => f.document.getElementById("GinsMooc-status").textContent
    const answer = async (f) => {
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled, 3000)
        return status(f)
    }
    test(
        prefix +
            ": standalone real path waits for a unique visible form and uses explicit option identity on a mixed paper",
        async (t) => {
            const f = createFixture('<div class="learnPageContentLeft"></div><div id="app"></div>', examUrl, (url) => {
                if (url.includes("notice")) return Response.json({ status: 200, data: null })
                if (url.includes(".rpc"))
                    return Response.json({
                        code: 200,
                        result: {
                            tid: "0099",
                            questions: [{ optionDtos: null }, {}, { optionDtos: [{ id: "42" }, { id: 43 }] }]
                        }
                    })
                return Response.json({
                    status: 200,
                    data: { choiceAns: ["0042"], completionAns: null, homeworkAns: null }
                })
            })
            t.after(() => f.close())
            assert.equal(f.document.getElementById("GinsMooc"), null)
            f.document.cookie = "NTESSTUDYSI=invalid%; NTESSTUDYSI=synthetic"
            const form = f.document.createElement("form")
            f.document.querySelector("#app").append(form)
            await waitUntil(() => f.document.getElementById("GinsMooc-answer"))
            const pending = answer(f)
            await waitUntil(() => f.requests.some((r) => r.url.endsWith("/test/99")))
            form.innerHTML =
                '<div class="ant-radio-group"><div><input value="43"></div><div><input value="42"></div></div>'
            assert.equal(await pending, "答案获取完成")
            assert.equal(form.querySelector(".gin-answer-item input").getAttribute("value"), "42")
            assert.equal(f.document.querySelector("#GinsMooc-notice").textContent, "")
            const post = f.requests.find((r) => r.url.endsWith("/test/99"))
            assert.equal(new URLSearchParams(post.init.body).get("oidList"), "[42,43]")
            assert.equal(post.init.credentials, "omit")
            const rpc = f.requests.find((r) => r.url.includes(".rpc"))
            assert.equal(new URL(rpc.url).searchParams.get("csrfKey"), "synthetic")
            assert.equal(rpc.init.credentials, "same-origin")
            assert.equal(rpc.init.redirect, "error")
            assert.equal(JSON.stringify(post).includes("synthetic"), false)
        }
    )
    test(
        prefix +
            ": standalone refuses malformed IDs, invalid mixed questions, no choices and conflicting cookies before query",
        async (t) => {
            let result
            const f = createFixture(examHtml, examUrl.replace("newExam", "newExam.html"), (url) =>
                url.includes("notice") ? service(url) : Response.json({ code: 0, result })
            )
            t.after(() => f.close())
            f.document.cookie = "NTESSTUDYSI=a; NTESSTUDYSI=b"
            assert.match(await answer(f), /登录状态异常/)
            assert.equal(
                f.requests.some((r) => r.url.includes(".rpc")),
                false
            )
            f.document.cookie = "NTESSTUDYSI=a"
            for (const bad of [0, -1, "000", "2.5", Number.MAX_SAFE_INTEGER + 1, "9".repeat(33)]) {
                result = { tid: bad, questions: [{ optionDtos: [{ id: 42 }] }] }
                assert.match(await answer(f), /数据无效/)
                result = { tid: 1, questions: [{ optionDtos: [{ id: bad }] }] }
                assert.match(await answer(f), /数据无效/)
            }
            for (const question of [{ optionDtos: "broken" }, { type: "SINGLE_CHOICE", optionDtos: null }, null]) {
                result = { tid: 1, questions: [question] }
                assert.match(await answer(f), /数据无效/)
            }
            result = { tid: 1, questions: [{ optionDtos: null }, { optionDtos: [] }, {}] }
            assert.match(await answer(f), /没有可查询的选择题/)
            assert.equal(
                f.requests.some((r) => r.url.includes("/test/")),
                false
            )
        }
    )
    test(
        prefix + ": aligned AntD options ignore local IDs and values but reject conflicting server identities",
        async (t) => {
            const f = createFixture(
                '<div id="app"><form><div class="ant-radio-group" hidden></div></form><div id="choices"></div></div>',
                examUrl,
                (url) => {
                    if (url.includes("notice")) return service(url)
                    if (url.includes(".rpc"))
                        return Response.json({
                            code: 0,
                            result: { tid: 1, questions: [{ optionDtos: [{ id: 42 }, { id: 43 }] }] }
                        })
                    return Response.json({ status: 200, data: { choiceAns: [42] } })
                }
            )
            t.after(() => f.close())
            f.document.cookie = "NTESSTUDYSI=a"
            const group = f.document.getElementById("choices")
            for (const type of ["radio", "checkbox"]) {
                group.className = "ant-" + type + "-group"
                for (const values of [
                    ["A", "B"],
                    ["0", "1"],
                    ["on", "on"],
                    ["", ""],
                    ["1", "2"]
                ]) {
                    group.innerHTML = values
                        .map(
                            (value, i) =>
                                `<label id="${i + 1}"><input type="${type}" id="local-${i}" value="${value}"></label>`
                        )
                        .join("")
                    assert.equal(await answer(f), "答案获取完成")
                    assert.equal(group.querySelector(".gin-answer-item"), group.firstElementChild)
                    assert.equal(group.querySelectorAll(".gin-answer-item").length, 1)
                }
            }
            for (const first of [
                '<label data-option-id="bad"><input value="42"></label>',
                '<label data-option-id="42"><input data-oid="43"></label>',
                '<label data-option-id="42"><input value="43"></label>',
                '<label><input data-id="999"></label>'
            ]) {
                group.innerHTML = first + '<label><input value="B"></label>'
                assert.match(await answer(f), /未匹配到答案/)
                assert.equal(group.querySelector(".gin-answer-item"), null)
            }
            group.innerHTML = '<label><input value="A"></label><label><input value="B"></label>'
            group.after(group.cloneNode(true))
            assert.match(await answer(f), /未匹配到答案/)
            assert.equal(f.document.querySelector(".gin-answer-item"), null)
        }
    )

    test(prefix + ": no positional guessing across misaligned groups, partial and zero-hit results", async (t) => {
        let ids = [42, 43]
        const html =
            '<div id="app"><form><div class="ant-radio-group"><div data-option-id="42">known</div></div><div class="ant-checkbox-group"><div>wrong</div><div>other</div></div></form></div>'
        const f = createFixture(html, examUrl, (url) => {
            if (url.includes("notice")) return service(url)
            if (url.includes(".rpc"))
                return Response.json({
                    code: 0,
                    result: {
                        tid: 1,
                        questions: [{ optionDtos: [{ id: 42 }, { id: 43 }] }, { optionDtos: [{ id: 44 }] }]
                    }
                })
            return Response.json({ status: 200, data: { choiceAns: ids } })
        })
        t.after(() => f.close())
        f.document.cookie = "NTESSTUDYSI=a"
        assert.match(await answer(f), /部分答案.*1\/2/)
        assert.equal(f.document.querySelectorAll(".gin-answer-item").length, 1)
        assert.equal(f.document.querySelector(".gin-answer-item").textContent, "known")
        ids = []
        assert.match(await answer(f), /未匹配到答案/)
        assert.equal(f.document.querySelector(".gin-answer-item").textContent, "known")
    })
    test(prefix + ": reject near-miss exam paths and subframes without requests", (t) => {
        for (const path of ["/mooc/main/newExamFoo", "/newExam/test", "/mooc/main/newExam.htmlx"]) {
            const f = createFixture(examHtml, "https://www.icourse163.org" + path, service)
            t.after(() => f.close())
            assert.equal(f.document.getElementById("GinsMooc"), null)
            assert.equal(f.requests.length, 0)
        }
        const f = createFixture(examHtml, examUrl, service, { deferExecute: true })
        t.after(() => f.close())
        f.window.top = {}
        f.execute()
        assert.equal(f.document.getElementById("GinsMooc"), null)
        assert.equal(f.requests.length, 0)
    })
    test(
        prefix + ": agreement and examlist without paper ID offer no dead buttons, list with ID checks the paper",
        async (t) => {
            const base = "https://www.icourse163.org/learn/course?tid=2#/learn/"
            const f = createFixture(
                '<div class="learnPageContentLeft" hidden></div><div class="learn-assessment-shell"></div>',
                base + "newExamAgreement?eid=5",
                (url) =>
                    url.includes("notice") ? service(url) : Response.json({ status: 200, data: { existing: true } })
            )
            t.after(() => f.close())
            assert.equal(f.document.getElementById("GinsMooc").parentElement.className, "learn-assessment-shell")
            assert.equal(f.document.getElementById("GinsMooc-answer").hidden, true)
            f.navigate(base + "examlist")
            assert.equal(f.document.getElementById("GinsMooc-check").hidden, true)
            assert.equal(f.document.getElementById("GinsMooc-cancel").hidden, true, "no transient autoCheck")
            assert.equal(f.document.getElementById("GinsMooc-check").disabled, false)
            assert.equal(
                f.requests.some((r) => !r.url.includes("/notice/")),
                false
            )
            f.navigate(base + "examlist?src=a?b&id=42")
            await waitUntil(() => status(f) === "已准备就绪")
            assert.equal(f.document.getElementById("GinsMooc-check").hidden, false)
            assert.deepEqual(
                f.requests.filter((r) => r.url.includes("/test/")).map((r) => new URL(r.url).pathname),
                ["/api/mooc/test/42"]
            )
        }
    )
    test(prefix + ": a manual action finishing on an ID-less examlist does not start autoCheck", async (t) => {
        const f = createFixture(
            '<div class="learnPageContentLeft"><form><div class="u-analysisQuestion analysisMode"><textarea></textarea></div></form></div>',
            href,
            service
        )
        t.after(() => f.close())
        f.pushState("https://www.icourse163.org/learn/fixture?tid=2#/examlist")
        f.click("GinsMooc-comment")
        await Promise.resolve()
        assert.equal(status(f), "已填写点评")
        assert.equal(f.document.getElementById("GinsMooc-cancel").hidden, true)
        assert.equal(f.document.getElementById("GinsMooc-check").hidden, true)
    })

    test(
        prefix + ": normalized blank title, exact visible options and no empty replacement on zero hits",
        async (t) => {
            let data = {
                choiceAns: ["42"],
                homeworkAns: null,
                completionAns: { "synthetic question": { title: null, stdAnswer: "answer" } }
            }
            const f = createFixture(
                quizHtml.replace("<input", '<input id="op_x_4201234567890123"><input'),
                href,
                (url) => (url.includes("notice") ? service(url) : Response.json({ status: 200, data }))
            )
            t.after(() => f.close())
            assert.equal(await answer(f), "答案获取完成")
            assert.equal(f.document.querySelector(".gin-answer").id, "op_x_42abcdefghijklm")
            assert.equal(f.document.querySelectorAll("[data-gin-result]").length, 1)
            for (data of [
                {},
                { choiceAns: [88] },
                { choiceAns: null, completionAns: null },
                { completionAns: { "synthetic question": { title: "ignored", stdAnswer: "" } } }
            ]) {
                assert.match(await answer(f), /未匹配到答案/)
                assert.equal(f.document.querySelector("[data-gin-result]").textContent, "answer")
                assert.equal(f.document.querySelector(".gin-answer").id, "op_x_42abcdefghijklm")
            }
        }
    )
    test(prefix + ": examSubjective renders in the assessment shell without legacy wrappers", async (t) => {
        const editor = '<div class="f-richEditorText j-richTxt f-fl"></div>'
        const f = createFixture(
            `${editor}<div class="learn-assessment-shell">${editor}</div>`,
            href.replace("quiz", "examSubjective"),
            (url) =>
                url.includes("notice")
                    ? service(url)
                    : Response.json({ status: 200, data: { homeworkAns: [{ answer: "first" }] } })
        )
        t.after(() => f.close())
        assert.equal(await answer(f), "答案获取完成")
        assert.equal(f.document.querySelector(".learn-assessment-shell [data-gin-result]").textContent, "first")
        assert.equal(f.document.querySelector(".j-richTxt").textContent, "")
    })

    test(
        prefix + ": array homework entries preserve original indexes, empty responses leave visible results",
        async (t) => {
            let data = { choiceAns: null, homeworkAns: [null, { answer: "second" }] }
            const host = '<div class="f-richEditorText j-richTxt f-fl"></div>'
            const f = createFixture(
                '<div class="learnPageContentLeft">' +
                    host +
                    '<div class="j-homework-paper">' +
                    host +
                    host +
                    "</div></div>",
                href.replace("quiz", "hw"),
                (url) =>
                    url.includes("notice")
                        ? service(url)
                        : Response.json({ status: 200, data: url.includes("isExisting") ? { existing: true } : data })
            )
            t.after(() => f.close())
            await waitUntil(() => status(f) === "已准备就绪")
            assert.equal(await answer(f), "答案获取完成")
            data = {}
            assert.match(await answer(f), /未匹配到答案/)
            assert.equal(f.document.querySelectorAll(".f-richEditorText")[2].textContent, "second")
        }
    )
    test(prefix + ": decimal notice ID persists dismissal and null notices are silent", async (t) => {
        let id = "0008"
        const f = createFixture(quizHtml, href, (url) =>
            url.includes("notice")
                ? Response.json({ status: 200, data: id === null ? null : { id, content: "hello" } })
                : service(url)
        )
        t.after(() => f.close())
        await waitUntil(() => f.document.querySelector(".gin-notice-close"))
        f.document.querySelector(".gin-notice-close").onclick()
        assert.equal(f.context.localStorage.getItem("Gins-ignore-notice").split(",").at(-1), "8")
        for (id of [8, null]) {
            f.dispatch("pagehide")
            f.dispatch("pageshow", { persisted: true })
            await new Promise((resolve) => setImmediate(resolve))
            assert.equal(f.document.querySelector("#GinsMooc-notice").textContent, "")
        }
        assert.equal(await answer(f), "答案获取完成")
    })
    test(prefix + ": interrupted update requires a fresh existing check and never auto-restarts", async (t) => {
        let checks = 0,
            refreshes = 0
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("notice")) return service(url)
                if (url.includes("/test/")) return Response.json({ status: 200, data: { existing: ++checks > 1 } })
                refreshes++
                return new Response('data: {"status":200,"finished":0,"total":1}\n\n', {
                    headers: { "content-type": "text/event-stream" }
                })
            }
        )
        t.after(() => f.close())
        await waitUntil(() => /未确认.*核对试卷状态/.test(status(f)))
        assert.equal(checks, 1)
        f.click("GinsMooc-check")
        await waitUntil(() => status(f) === "已准备就绪")
        assert.equal(checks, 2)
        assert.equal(refreshes, 1)
    })
    test(`${prefix}: direct-open legacy quiz exposes ready button, safe notice/answer and idempotent retry`, async (t) => {
        const f = createFixture(quizHtml, href, service)
        t.after(() => f.close())
        if (f.styles) {
            assert.equal(f.styles.length >= 1, true)
            assert.match(f.styles[0], /#GinsMooc/)
            assert.equal("chrome" in f.context, false)
            assert.equal("browser" in f.context, false)
        }
        const answer = f.document.getElementById("GinsMooc-answer")
        assert.equal(answer.hidden, false)
        assert.equal(answer.disabled, false)
        assert.equal(f.document.getElementById("GinsMooc-consent"), null)
        assert.equal(f.document.getElementById("GinsMooc-revoke"), null)
        assert.equal(f.document.getElementById("GinsMooc-status").parentElement.className, "gin-function")
        f.execute()
        assert.equal(f.document.querySelectorAll("#GinsMooc").length, 1)
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("safe text"))
        assert.equal(f.document.querySelector("#GinsMooc img, #GinsMooc script, #GinsMooc a"), null)
        assert.equal(f.document.getElementById("GinsMooc-notice").textContent.includes("evil()"), false)
        f.click("GinsMooc-answer")
        await waitUntil(() => !answer.disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
        assert.equal(f.document.querySelector("input").classList.contains("gin-answer"), true)
        assert.equal(f.document.querySelector(".m-FillBlank img, .m-FillBlank script, .m-FillBlank a"), null)
        assert.equal(f.document.querySelector(".m-FillBlank").textContent.includes("evil()"), false)
        assert.equal(f.document.querySelectorAll("[data-gin-result]").length, 2)
        f.click("GinsMooc-answer")
        await waitUntil(() => !answer.disabled)
        assert.equal(f.document.querySelectorAll("[data-gin-result]").length, 2)
        for (const request of f.requests) {
            assert.equal(request.init.credentials, "omit")
            assert.equal(request.init.redirect, "error")
        }
        const body = f.requests.find((r) => r.init.method === "POST").init.body
        assert.equal(new URLSearchParams(body).get("oidList"), "[42]")
        assert.equal(new URLSearchParams(body).get("titleList"), '["synthetic question"]')
    })

    test(`${prefix}: HTTP/schema/network failures release button and allow subsequent success`, async (t) => {
        const failures = [
            () => new Response("synthetic", { status: 503 }),
            () => Response.json({ status: 200, data: { choiceAns: ["not-an-id"] } }),
            () => Promise.reject(new Error("synthetic network failure"))
        ]
        let step = 0
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) return service(url)
            return step < failures.length ? failures[step++]() : service(url)
        })
        t.after(() => f.close())
        const answer = f.document.getElementById("GinsMooc-answer")
        assert.equal(answer.disabled, false)

        // 1. HTTP 503 failure
        f.click("GinsMooc-answer")
        await waitUntil(() => !answer.disabled && /503/.test(f.document.getElementById("GinsMooc-status").textContent))

        // 2. Invalid schema failure
        f.click("GinsMooc-answer")
        await waitUntil(
            () => !answer.disabled && /无效答案数据/.test(f.document.getElementById("GinsMooc-status").textContent)
        )

        // 3. Network rejection failure
        f.click("GinsMooc-answer")
        await waitUntil(
            () =>
                !answer.disabled &&
                /网络请求失败|synthetic network failure/.test(f.document.getElementById("GinsMooc-status").textContent)
        )

        // 4. Subsequent recovery succeeds
        f.click("GinsMooc-answer")
        await waitUntil(
            () => !answer.disabled && /答案获取完成/.test(f.document.getElementById("GinsMooc-status").textContent)
        )
    })

    test(`${prefix}: delayed new UI container and DOM replacement maintain one wrapper`, async (t) => {
        const f = createFixture("", href.replace("/learn/fixture", "/mooc/learn/fixture"), service)
        t.after(() => f.close())
        assert.equal(f.document.getElementById("GinsMooc"), null)
        assert.equal(f.requests.length, 0)
        const main = f.document.createElement("main")
        main.id = "learn-main-content"
        f.document.body.append(main)
        await waitUntil(() => f.document.getElementById("GinsMooc"))
        assert.equal(f.document.getElementById("GinsMooc").parentElement, main)
        assert.equal(f.document.getElementById("GinsMooc").className, "gin-newui")
        await waitUntil(() => f.requests.filter((r) => r.url.includes("/notice/")).length === 1)
        const replacement = f.document.createElement("div")
        replacement.className = "learn-assessment-shell"
        main.replaceWith(replacement)
        await waitUntil(() => replacement.querySelector("#GinsMooc"))
        assert.equal(f.document.querySelectorAll("#GinsMooc").length, 1)
        assert.equal(f.requests.filter((r) => !r.url.includes("/notice/")).length, 0)
    })

    test(`${prefix}: navigation aborts pending answer`, async (t) => {
        let signal
        const f = createFixture(quizHtml, href, (url, init) =>
            url.includes("/notice/")
                ? service(url)
                : new Promise((_, reject) => {
                      signal = init.signal
                      signal.addEventListener("abort", () => reject(new Error("synthetic cancelled")))
                  })
        )
        t.after(() => f.close())
        f.click("GinsMooc-answer")
        await waitUntil(() => signal)
        f.navigate(href.replace("123456", "123457"))
        await waitUntil(() => signal.aborted)
        assert.equal(f.document.getElementById("GinsMooc-answer").disabled, false)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /导航/)
    })

    test(`${prefix}: ${
        prefix === "main"
            ? "prepared course uses background SSE progress, cancellation and retry"
            : "prepared course uses SSE progress, cancellation and retry"
    }`, async (t) => {
        let cancelCount = 0
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes("/test/")) return Response.json({ status: 200, data: { existing: false } })
                return new Response(
                    new ReadableStream({
                        start(c) {
                            c.enqueue(new TextEncoder().encode('data: {"total":2,"finished":1}\n\n'))
                        },
                        cancel() {
                            cancelCount++
                        }
                    }),
                    { headers: { "content-type": "text/event-stream" } }
                )
            }
        )
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("50%"))
        f.click("GinsMooc-cancel")
        await waitUntil(() => cancelCount === 1)
        assert.equal(f.document.getElementById("GinsMooc-check").disabled, false)
        f.click("GinsMooc-check")
        await waitUntil(() => f.requests.filter((r) => r.url.includes("/refresh/")).length === 2)
        f.navigate(href.replace("123456", "123457"))
        await waitUntil(() => cancelCount === 2)
    })

    test(`${prefix}/newExam: synthetic CSRF stays on exact same-site RPC, only identifiers reach third party`, async (t) => {
        const f = createFixture(
            '<div id="app"><form></form><div class="ant-checkbox-group"><div>synthetic choice</div></div></div>',
            "https://www.icourse163.org/newExam.html?aid=12&eid=34",
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes(".rpc"))
                    return Response.json({ code: 0, result: { tid: 99, questions: [{ optionDtos: [{ id: 42 }] }] } })
                return Response.json({ status: 200, data: { choiceAns: [42] } })
            }
        )
        t.after(() => f.close())
        f.document.cookie = "other=synthetic; NTESSTUDYSI=syntheticToken"
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
        const rpc = f.requests.find((r) => r.url.includes(".rpc"))
        assert.equal(new URL(rpc.url).origin, "https://www.icourse163.org")
        assert.equal(new URL(rpc.url).searchParams.get("csrfKey"), "syntheticToken")
        assert.equal(rpc.init.credentials, "same-origin")
        for (const request of f.requests.filter((r) => new URL(r.url).hostname === "ginnnnnn.top"))
            assert.equal(JSON.stringify(request).includes("syntheticToken"), false)
        if (f.gmRequests) {
            assert.equal(
                f.gmRequests.some((r) => r.url.includes(".rpc")),
                false
            )
            assert.equal(
                f.gmRequests.every((r) => new URL(r.url).hostname === "ginnnnnn.top" && r.anonymous === true),
                true
            )
        }
        assert.equal(f.document.querySelector(".ant-checkbox-group>div").classList.contains("gin-answer-item"), true)
    })

    test(`${prefix}/newExam: absent synthetic cookie is explicit error, button not stuck and no RPC`, async (t) => {
        const f = createFixture(
            '<div id="app"><form></form></div>',
            "https://www.icourse163.org/newExam.html?aid=12&eid=34",
            service
        )
        t.after(() => f.close())
        f.document.cookie = ""
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /CSRF/)
        assert.equal(
            f.requests.some((r) => r.url.includes(".rpc")),
            false
        )
    })

    test(prefix + ": shell-only multi-question reviews expose all four controls and preserve confirmation", (t) => {
        const question =
            '<div class="u-analysisQuestion analysisMode"><div class="s"><label><input style="display:none" type="radio"></label></div><textarea></textarea></div>'
        const panel =
            '<div class="u-homework-evaAction"><button class="j-submitbtn"></button><div class="xlinfo" hidden></div></div>'
        const f = createFixture(
            `<div class="learnPageContentLeft"><div class="m-learnbox">${question}${question}${panel}</div></div>`,
            href.replace("quiz", "hw"),
            service
        )
        t.after(() => f.close())
        for (const action of ["score", "comment", "evaluate", "batch"])
            assert.equal(f.document.getElementById("GinsMooc-" + action).hidden, false)
        let confirmations = 0
        f.window.confirm = () => {
            confirmations++
            return false
        }
        f.document.querySelector(".j-submitbtn").onclick = () => assert.fail("declined batch")
        f.click("GinsMooc-batch")
        assert.equal(confirmations, 1)
        for (const field of f.document.querySelectorAll("textarea")) assert.equal(field.value, "")
    })

    test(`${prefix}: batch mutual evaluation requires confirmation and sends no real/synthetic submission when declined`, (t) => {
        const f = createFixture(
            '<div class="learnPageContentLeft"><form><div class="u-questionItem u-analysisQuestion analysisMode"><div class="s"><label><input type="radio"></label></div><textarea></textarea></div><div class="u-homework-evaAction"><div class="bottombtnwrap"><button class="j-submitbtn"></button></div><div class="xlinfo" hidden></div></div></form></div>',
            href,
            service
        )
        t.after(() => f.close())
        let confirmations = 0
        let submitClicks = 0
        const submitBtn = f.document.querySelector(".j-submitbtn")
        const origClick = submitBtn.click?.bind(submitBtn)
        submitBtn.click = (...args) => {
            submitClicks++
            return origClick?.(...args)
        }
        submitBtn.addEventListener("click", () => {
            submitClicks++
        })
        f.window.confirm = () => {
            confirmations++
            return false
        }
        f.click("GinsMooc-batch")
        assert.equal(confirmations, 1)
        assert.equal(submitClicks, 0)
        assert.equal(f.document.querySelector("textarea").value, "")
        assert.equal(f.document.getElementById("GinsMooc-batch").disabled, false)
        assert.equal(f.requests.filter((r) => !r.url.includes("/notice/")).length, 0)
    })

    test(`${prefix}: peer review mounts beside a standalone form and offers independent score and comment actions`, async (t) => {
        const f = createFixture(
            `<form><div class="u-questionItem u-analysisQuestion analysisMode">
            <div class="s"><label><input type="radio" name="score"></label><label><input id="top-score" type="radio" name="score"></label></div>
            <textarea>My draft</textarea>
        </div></form>`,
            href.replace("/learn/fixture#/quiz", "/mooc/learn/fixture#/hw"),
            service
        )
        t.after(() => f.close())
        const score = f.document.getElementById("top-score")
        const comment = f.document.querySelector("textarea")
        score.onclick = () => {
            score.checked = true
        }
        f.click("GinsMooc-score")
        await waitUntil(() => !f.document.getElementById("GinsMooc-score").disabled)
        assert.equal(score.checked, true)
        assert.equal(comment.value, "My draft")
        score.checked = false
        f.click("GinsMooc-comment")
        await waitUntil(() => !f.document.getElementById("GinsMooc-comment").disabled)
        assert.equal(score.checked, false)
        assert.equal(comment.value, "666")
        assert.equal(f.requests.filter((r) => !r.url.includes("/notice/")).length, 0)
        assert.equal(f.document.getElementById("GinsMooc-batch").hidden, true)
    })

    test(`${prefix}: pushState before route poll syncs to new quiz ID and never queries stale ID`, async (t) => {
        const f = createFixture(quizHtml, href, service)
        t.after(() => f.close())
        f.pushState(href.replace("123456", "123457"))
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
        const post = f.requests.find((r) => r.init.method === "POST")
        assert.equal(new URL(post.url).pathname, "/api/mooc/test/123457")
    })

    test(`${prefix}/newExam: pushState before route poll queries new exam identifiers on same-site RPC`, async (t) => {
        const f = createFixture(
            '<div id="app"><form></form><div class="ant-checkbox-group"><div>synthetic choice</div></div></div>',
            "https://www.icourse163.org/newExam.html?aid=12&eid=34",
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes(".rpc"))
                    return Response.json({ code: 0, result: { tid: 99, questions: [{ optionDtos: [{ id: 42 }] }] } })
                return Response.json({ status: 200, data: { choiceAns: [42] } })
            }
        )
        t.after(() => f.close())
        f.document.cookie = "NTESSTUDYSI=syntheticToken"
        f.pushState("https://www.icourse163.org/newExam.html?aid=56&eid=78")
        f.click("GinsMooc-answer")
        await waitUntil(() => !f.document.getElementById("GinsMooc-answer").disabled)
        const rpc = f.requests.find((r) => r.url.includes(".rpc"))
        assert.equal(new URLSearchParams(rpc.init.body).get("answerformId"), "56")
        assert.equal(new URLSearchParams(rpc.init.body).get("examId"), "78")
    })

    test(`${prefix}: silent SSE is cancelled by the pushState route-watch fallback`, async (t) => {
        let cancelled = 0
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes("/test/")) return Response.json({ status: 200, data: { existing: false } })
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode('data: {"total":2,"finished":1}\n\n'))
                        },
                        cancel() {
                            cancelled++
                        }
                    }),
                    { headers: { "content-type": "text/event-stream" } }
                )
            }
        )
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("50%"))
        f.pushState(href.replace("123456", "123457"))
        await waitUntil(() => cancelled === 1, 1500)
        await waitUntil(() => f.requests.some((r) => r.url.includes("/test/123457")), 1500)
    })

    test(`${prefix}: SPOC route displays SPOC warning text safely and hides it on non-SPOC routes`, async (t) => {
        const spocHref = "https://www.icourse163.org/spoc/learn/fixture#/quiz?id=123456&tid=987654"
        const f = createFixture(quizHtml, spocHref, service)
        t.after(() => f.close())
        assert.match(f.document.getElementById("GinsMooc-spoc").textContent, /SPOC 课程/)
        f.navigate(href)
        assert.equal(f.document.getElementById("GinsMooc-spoc").textContent, "")
    })

    test(`${prefix}: homework with .j-homework-paper keeps answer enabled during hanging auto-refresh and preempts it`, async (t) => {
        let refreshCancelled = 0
        const hwHref = "https://www.icourse163.org/learn/fixture#/hw?id=123&tid=987"
        const hwHtml =
            '<div class="learnPageContentLeft"><div class="j-homework-paper"><div class="f-richEditorText j-richTxt f-fl">Q</div></div></div>'
        const f = createFixture(hwHtml, hwHref, (url) => {
            if (url.includes("/notice/")) return service(url)
            if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: false } })
            if (url.includes("/refresh/")) {
                return new Response(
                    new ReadableStream({
                        start() {},
                        cancel() {
                            refreshCancelled++
                        }
                    }),
                    { headers: { "content-type": "text/event-stream" } }
                )
            }
            return Response.json({ status: 200, data: { homeworkAns: { 0: { answer: "hw-ans" } } } })
        })
        t.after(() => f.close())
        await waitUntil(() => f.requests.some((r) => r.url.includes("/refresh/")))
        const answer = f.document.getElementById("GinsMooc-answer")
        assert.equal(answer.hidden, false)
        assert.equal(answer.disabled, false)
        f.click("GinsMooc-answer")
        await waitUntil(() => refreshCancelled === 1)
        await waitUntil(() => /答案获取完成/.test(f.document.getElementById("GinsMooc-status").textContent))
        assert.equal(f.document.querySelector("[data-gin-result]").textContent, "hw-ans")
    })

    test(`${prefix}: manual check after pushState between prepare pages issues exactly one GET for the new ID`, async (t) => {
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            "https://www.icourse163.org/learn/fixture#/quiz?id=123&tid=987",
            (url) => {
                if (url.includes("/notice/")) return service(url)
                return Response.json({ status: 200, data: { existing: true } })
            }
        )
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent === "已准备就绪")
        f.pushState("https://www.icourse163.org/learn/fixture#/quiz?id=456&tid=654")
        f.click("GinsMooc-check")
        await waitUntil(() => !f.document.getElementById("GinsMooc-check").disabled)
        assert.equal(f.requests.filter((r) => r.url.includes("/api/mooc/test/456")).length, 1)
    })

    test(`${prefix}: hanging notice aborts on navigation and undismissed notice survives unsupported route round-trip`, async (t) => {
        const noticeSignals = []
        let noticeCalls = 0
        const f = createFixture(quizHtml, href, (url, init) => {
            if (url.includes("/notice/")) {
                noticeCalls++
                if (noticeCalls === 1) {
                    noticeSignals.push(init.signal)
                    return new Promise((_, reject) => {
                        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
                    })
                }
                return Response.json({ status: 200, data: { id: 9, content: "fresh notice" } })
            }
            return service(url)
        })
        t.after(() => f.close())
        await waitUntil(() => noticeSignals.length === 1)
        f.navigate(href.replace("123456", "123457"))
        await waitUntil(() => noticeSignals[0].aborted)
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("fresh notice"))

        // Round-trip through an unsupported page restores an undismissed notice
        f.navigate("https://www.icourse163.org/profile")
        assert.equal(f.document.getElementById("GinsMooc"), null)
        f.navigate(href)
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("fresh notice"))

        // Dismissed notice stays dismissed after round-trip
        f.document.querySelector(".gin-notice-close").onclick()
        assert.equal(f.document.getElementById("GinsMooc-notice").textContent, "")
        f.navigate("https://www.icourse163.org/profile")
        f.navigate(href)
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.equal(f.document.getElementById("GinsMooc-notice").textContent, "")
    })

    test(`${prefix}: direct action sync clears pending observer timeout so nothing fires after pagehide`, async (t) => {
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) return service(url)
            if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: true } })
            return service(url)
        })
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("safe text"))
        const extra = f.document.createElement("div")
        f.document.body.append(extra)
        await new Promise((resolve) => setTimeout(resolve, 10))
        f.pushState(href.replace("123456", "123457"))
        f.click("GinsMooc-answer")
        f.dispatch("pagehide")
        const prep = f.document.createElement("div")
        prep.className = "j-prepare prepare"
        f.document.querySelector(".learnPageContentLeft").append(prep)
        const beforeCount = f.requests.length
        await new Promise((resolve) => setTimeout(resolve, 160))
        assert.equal(f.requests.length, beforeCount)
    })

    test(`${prefix}: bfcache pageshow clears interrupted status and restarts auto-check without replaying manual queries`, async (t) => {
        // 1. Prepare page: auto-check restarts after pagehide -> pageshow(persisted)
        let checks = 0
        const prep = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url, init) => {
                if (url.includes("/notice/")) return service(url)
                checks++
                if (checks === 1) {
                    return new Promise((_, reject) => {
                        init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
                    })
                }
                return Response.json({ status: 200, data: { existing: true } })
            }
        )
        t.after(() => prep.close())
        await waitUntil(() => checks === 1)
        prep.dispatch("pagehide")
        assert.equal(prep.document.getElementById("GinsMooc-status").textContent, "")
        prep.dispatch("pageshow", { persisted: true })
        await waitUntil(
            () => checks === 2 && prep.document.getElementById("GinsMooc-status").textContent === "已准备就绪"
        )

        // 2. Quiz page: interrupted manual query resets status and does NOT auto-replay
        let answers = 0
        const quiz = createFixture(quizHtml, href, (url, init) => {
            if (url.includes("/notice/")) return service(url)
            answers++
            return new Promise((_, reject) => {
                init.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true })
            })
        })
        t.after(() => quiz.close())
        quiz.click("GinsMooc-answer")
        await waitUntil(() => answers === 1)
        quiz.dispatch("pagehide")
        quiz.dispatch("pageshow", { persisted: true })
        await new Promise((resolve) => setTimeout(resolve, 40))
        assert.equal(answers, 1)
        assert.equal(quiz.document.getElementById("GinsMooc-status").textContent, "")
        assert.equal(quiz.document.getElementById("GinsMooc-answer").disabled, false)
    })

    test(`${prefix}: peer-review actions refuse to run after pushState to an unsupported route`, (t) => {
        const f = createFixture(
            `<form><div class="u-questionItem u-analysisQuestion analysisMode"><textarea>My draft</textarea></div></form>`,
            href.replace("/learn/fixture#/quiz", "/mooc/learn/fixture#/hw"),
            service
        )
        t.after(() => f.close())
        f.pushState("https://www.icourse163.org/profile")
        f.click("GinsMooc-comment")
        assert.equal(f.document.querySelector("textarea").value, "My draft")
        assert.equal(f.document.getElementById("GinsMooc"), null)
    })

    test(`${prefix}: stale notice rejected between pushState and route poll reloads cleanly on next sync`, async (t) => {
        let noticeCalls = 0
        let resolveFirstNotice
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) {
                noticeCalls++
                if (noticeCalls === 1) {
                    return new Promise((resolve) => {
                        resolveFirstNotice = () =>
                            resolve(Response.json({ status: 200, data: { id: 9, content: "old" } }))
                    })
                }
                return Response.json({ status: 200, data: { id: 9, content: "reloaded notice" } })
            }
            return service(url)
        })
        t.after(() => f.close())
        await waitUntil(() => resolveFirstNotice)
        f.pushState(href.replace("123456", "456789"))
        resolveFirstNotice()
        await waitUntil(
            () => f.document.getElementById("GinsMooc-notice").textContent.includes("reloaded notice"),
            1800
        )
        assert.equal(noticeCalls, 2)
    })

    test(`${prefix}: rejected stale answer click after pushState to examlist or prepare still runs automatic course check`, async (t) => {
        // 1. pushState to examlist + immediate stale answer click
        const f1 = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) return service(url)
            if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: true } })
            return service(url)
        })
        t.after(() => f1.close())
        await waitUntil(() => f1.document.getElementById("GinsMooc-notice").textContent.includes("safe text"))
        f1.pushState("https://www.icourse163.org/learn/fixture#/examlist?id=456&tid=654")
        f1.click("GinsMooc-answer")
        await waitUntil(() => f1.document.getElementById("GinsMooc-status").textContent === "已准备就绪")
        assert.equal(f1.requests.filter((r) => r.url.includes("/api/mooc/test/456")).length, 1)
        assert.equal(f1.requests.filter((r) => r.init.method === "POST").length, 0)

        // 2. Same-route DOM mutation adding .j-prepare.prepare + immediate stale answer click before observer runs
        const f2 = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) return service(url)
            if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: true } })
            return service(url)
        })
        t.after(() => f2.close())
        await waitUntil(() => f2.document.getElementById("GinsMooc-notice").textContent.includes("safe text"))
        const prep = f2.document.createElement("div")
        prep.className = "j-prepare prepare"
        f2.document.querySelector(".learnPageContentLeft").append(prep)
        f2.click("GinsMooc-answer")
        await waitUntil(() => f2.document.getElementById("GinsMooc-status").textContent === "已准备就绪")
        assert.equal(f2.requests.filter((r) => r.url.includes("/api/mooc/test/123456")).length, 1)
        assert.equal(f2.requests.filter((r) => r.init.method === "POST").length, 0)
    })

    test(`${prefix}: bfcache pageshow clears stale notice when dismissed in another tab via localStorage`, async (t) => {
        let noticeCalls = 0
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) {
                noticeCalls++
                if (noticeCalls > 1) return new Response("unavailable", { status: 503 })
                return Response.json({ status: 200, data: { id: 9, content: "tab notice" } })
            }
            return service(url)
        })
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("tab notice"))
        f.dispatch("pagehide")
        f.context.localStorage.setItem("Gins-ignore-notice", "9")
        f.dispatch("pageshow", { persisted: true })
        assert.equal(f.document.getElementById("GinsMooc-notice").textContent, "")
    })

    test(`${prefix}: preparation transition during an in-flight answer POST still runs automatic check after POST settles`, async (t) => {
        let resolvePost
        const f = createFixture(quizHtml, href, (url, init) => {
            if (url.includes("/notice/")) return service(url)
            if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: true } })
            if (init?.method === "POST") {
                return new Promise((resolve) => {
                    resolvePost = () => resolve(Response.json({ status: 200, data: { choiceAns: [42] } }))
                })
            }
            return service(url)
        })
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("safe text"))
        f.click("GinsMooc-answer")
        await waitUntil(() => resolvePost)
        const prep = f.document.createElement("div")
        prep.className = "j-prepare prepare"
        f.document.querySelector(".learnPageContentLeft").append(prep)
        await new Promise((resolve) => setTimeout(resolve, 150))
        assert.equal(f.document.getElementById("GinsMooc-answer").hidden, true)
        assert.equal(f.requests.filter((r) => r.url.includes("isExisting")).length, 0)
        resolvePost()
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent === "已准备就绪")
        assert.equal(f.requests.filter((r) => r.url.includes("isExisting")).length, 1)
    })

    test(`${prefix}: same-URL notice failure containing 导航 does not retry on subsequent DOM mutations`, async (t) => {
        let noticeCalls = 0
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) {
                noticeCalls++
                return Response.json({ status: 500, msg: "导航服务暂时不可用", data: null })
            }
            return service(url)
        })
        t.after(() => f.close())
        await waitUntil(() => noticeCalls === 1)
        for (let i = 0; i < 4; i++) {
            const node = f.document.createElement("div")
            f.document.body.append(node)
            await new Promise((resolve) => setTimeout(resolve, 130))
        }
        assert.equal(noticeCalls, 1)
        assert.equal(f.document.getElementById("GinsMooc-notice").textContent, "")
    })

    test(`${prefix}: hiding and restoring .j-prepare.prepare during an active refresh does not restart after cancel`, async (t) => {
        let cancelCount = 0
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("/notice/")) return service(url)
                if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: false } })
                return new Response(
                    new ReadableStream({
                        start(controller) {
                            controller.enqueue(new TextEncoder().encode('data: {"total":2,"finished":1}\n\n'))
                        },
                        cancel() {
                            cancelCount++
                        }
                    }),
                    { headers: { "content-type": "text/event-stream" } }
                )
            }
        )
        t.after(() => f.close())
        const prep = f.document.querySelector(".j-prepare.prepare")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("50%"))

        // 1. Hide and restore with observer ticks before cancelling
        prep.classList.add("f-dn")
        await new Promise((resolve) => setTimeout(resolve, 150))
        prep.classList.remove("f-dn")
        await new Promise((resolve) => setTimeout(resolve, 150))
        f.click("GinsMooc-cancel")
        await waitUntil(() => cancelCount === 1)
        assert.equal(f.document.getElementById("GinsMooc-status").textContent, "操作已取消")
        const extra = f.document.createElement("div")
        f.document.body.append(extra)
        await new Promise((resolve) => setTimeout(resolve, 180))
        assert.equal(f.document.getElementById("GinsMooc-status").textContent, "操作已取消")
        assert.equal(f.requests.filter((r) => r.url.includes("isExisting")).length, 1)
        assert.equal(f.requests.filter((r) => r.url.includes("/refresh/")).length, 1)
        assert.equal(cancelCount, 1)

        // 2. Deliberate retry still starts a second refresh, and cancelling inside the observer debounce window stays cancelled
        f.click("GinsMooc-check")
        await waitUntil(() => f.requests.filter((r) => r.url.includes("/refresh/")).length === 2)
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent.includes("50%"))
        prep.classList.add("f-dn")
        await new Promise((resolve) => setTimeout(resolve, 150))
        prep.classList.remove("f-dn")
        f.click("GinsMooc-cancel")
        await waitUntil(() => cancelCount === 2)
        assert.equal(f.document.getElementById("GinsMooc-check").hidden, false)
        assert.equal(f.document.getElementById("GinsMooc-check").disabled, false)
        await new Promise((resolve) => setTimeout(resolve, 180))
        assert.equal(f.document.getElementById("GinsMooc-status").textContent, "操作已取消")
        assert.equal(f.requests.filter((r) => r.url.includes("isExisting")).length, 2)
        assert.equal(f.requests.filter((r) => r.url.includes("/refresh/")).length, 2)
    })

    test(`${prefix}: hiding and restoring .j-prepare.prepare during a manual check does not trigger an extra GET`, async (t) => {
        let checkCalls = 0
        let resolveManual
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
            href,
            (url) => {
                if (url.includes("/notice/")) return service(url)
                checkCalls++
                if (checkCalls === 1) return Response.json({ status: 200, data: { existing: true } })
                return new Promise((resolve) => {
                    resolveManual = () => resolve(Response.json({ status: 200, data: { existing: true } }))
                })
            }
        )
        t.after(() => f.close())
        const prep = f.document.querySelector(".j-prepare.prepare")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent === "已准备就绪")

        // 1. Visibility toggle settles before manual GET resolves
        f.click("GinsMooc-check")
        await waitUntil(() => checkCalls === 2 && resolveManual)
        prep.classList.add("f-dn")
        await new Promise((resolve) => setTimeout(resolve, 150))
        prep.classList.remove("f-dn")
        await new Promise((resolve) => setTimeout(resolve, 150))
        const finishFirst = resolveManual
        resolveManual = undefined
        finishFirst()
        await waitUntil(() => !f.document.getElementById("GinsMooc-check").disabled)
        await new Promise((resolve) => setTimeout(resolve, 180))
        assert.equal(checkCalls, 2)

        // 2. Manual GET resolves inside the observer debounce window after restore
        f.click("GinsMooc-check")
        await waitUntil(() => checkCalls === 3 && resolveManual)
        prep.classList.add("f-dn")
        await new Promise((resolve) => setTimeout(resolve, 150))
        prep.classList.remove("f-dn")
        const finishSecond = resolveManual
        resolveManual = undefined
        finishSecond()
        await waitUntil(() => !f.document.getElementById("GinsMooc-check").disabled)
        await new Promise((resolve) => setTimeout(resolve, 180))
        assert.equal(checkCalls, 3)
    })

    test(`${prefix}: homework renders MOOC CDN formula images safely while blocking notice images and untrusted payloads`, async (t) => {
        const hwHref = "https://www.icourse163.org/spoc/learn/fixture#/hw?id=123&tid=987"
        const hwHtml =
            '<div class="learnPageContentLeft"><div class="j-homework-paper"><div class="f-richEditorText j-richTxt f-fl">Q1</div></div></div>'
        const formulaUrl = "https://img-ph-mirror.nosdn.127.net/Cxptzw7EDhgtW7Behc5l5g==/6619315085909904726.png"
        const f = createFixture(hwHtml, hwHref, (url) => {
            if (url.includes("/notice/")) {
                return Response.json({
                    status: 200,
                    data: {
                        id: 11,
                        content: `<p>公告 <a href="https://github.com/ginnnnnncc/GinsMooc">仓库</a><img src="${formulaUrl}"><script>evil()</script></p>`
                    }
                })
            }
            if (url.includes("isExisting")) return Response.json({ status: 200, data: { existing: true } })
            return Response.json({
                status: 200,
                data: {
                    homeworkAns: {
                        0: {
                            answer: `<p><img  src="${formulaUrl}" width="459" height="96"  /></p>`
                        }
                    }
                }
            })
        })
        t.after(() => f.close())
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("公告"))
        // Notice allows safe https link but never allows images or scripts
        assert.equal(f.document.querySelector("#GinsMooc-notice img, #GinsMooc-notice script"), null)
        const noticeLink = f.document.querySelector("#GinsMooc-notice a")
        assert.equal(noticeLink.getAttribute("href"), "https://github.com/ginnnnnncc/GinsMooc")
        assert.equal(noticeLink.getAttribute("rel"), "noopener noreferrer")
        assert.equal(noticeLink.getAttribute("target"), "_blank")

        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent === "已准备就绪")
        f.click("GinsMooc-answer")
        await waitUntil(() => f.document.getElementById("GinsMooc-status").textContent === "答案获取完成")
        const result = f.document.querySelector("[data-gin-result]")
        assert.equal(result.querySelector("script"), null)
        const imgs = result.querySelectorAll("img")
        assert.equal(imgs.length, 1)
        assert.equal(imgs[0].getAttribute("src"), formulaUrl)
        assert.equal(imgs[0].getAttribute("width"), "459")
        assert.equal(imgs[0].getAttribute("height"), "96")
        assert.equal(imgs[0].getAttribute("referrerpolicy"), "no-referrer")
        const css = f.styles ? f.styles[0] : readFileSync("dist/firefox/content-scripts/main.css", "utf8")
        assert.match(css, /\.gin-answer-item img\s*\{[^}]*max-width:\s*100%;[^}]*height:\s*auto;/)
    })

    test(`${prefix}: math inequalities stay intact and split answers enforce shared DOM budget on repeat clicks`, async (t) => {
        const sep = "##%_YZPRLFH_%##"
        const plain = [
            "1<x<2, y>3",
            "0<dt 且 t>1",
            "0<base and height>0",
            "0<input/output>1",
            "0<a && b!=0 && c>1",
            "SELECT * FROM t WHERE 0<a AND status='ok' AND c>1",
            '0<a and b="x" and c>1',
            "0<base and height='2' and width>0",
            "0<dt OR unit='s' OR t>1"
        ]
        const samples = [
            ...plain,
            ["1<x<2", "x<sup data-flag>2</sup>", "H<sub>2</sub>O", "<p>1&lt;x&lt;2</p>"].join(sep),
            Array(2).fill("<br>".repeat(1500)).join(sep),
            Array(1101).fill("x").join(sep)
        ]
        let sampleIdx = 0
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) {
                return Response.json({ status: 200, data: { id: 12, content: "1<x".repeat(32000) } })
            }
            return Response.json({
                status: 200,
                data: {
                    choiceAns: [42],
                    completionAns: {
                        "synthetic question": { title: "synthetic question", stdAnswer: samples[sampleIdx] }
                    }
                }
            })
        })
        t.after(() => f.close())
        const t0 = performance.now()
        await waitUntil(() => f.document.querySelector(".gin-notice-close"))
        assert.equal(performance.now() - t0 < 500, true)

        const answerBtn = f.document.getElementById("GinsMooc-answer")
        const expectedTexts = [...plain, "1<x<2 / x2 / H2O / 1<x<2"]
        for (let i = 0; i < expectedTexts.length; i++) {
            sampleIdx = i
            f.click("GinsMooc-answer")
            await waitUntil(() => !answerBtn.disabled)
            assert.equal(f.document.querySelectorAll("[data-gin-result]")[1].textContent, expectedTexts[i])
        }

        // Over-budget HTML split answer
        sampleIdx = expectedTexts.length
        f.click("GinsMooc-answer")
        await waitUntil(() => !answerBtn.disabled)
        const overHtml = f.document.querySelectorAll("[data-gin-result]")[1]
        assert.equal(overHtml.childNodes.length <= 2000, true)
        assert.match(overHtml.textContent, /已截断/)

        // Over-budget plain split answer + clean repeat retrieval key
        sampleIdx++
        f.click("GinsMooc-answer")
        await waitUntil(() => !answerBtn.disabled)
        const overPlain = f.document.querySelectorAll("[data-gin-result]")[1]
        assert.equal(overPlain.childNodes.length <= 2000, true)
        assert.match(overPlain.textContent, /已截断/)
        const posts = f.requests.filter((r) => r.init.method === "POST")
        assert.equal(posts.length, samples.length)
        for (const post of posts) {
            assert.equal(new URLSearchParams(post.init.body).get("titleList"), '["synthetic question"]')
        }
    })

    test(`${prefix}: multiline fill-in-the-blank keeps identical live request key across repeated clicks`, async (t) => {
        const multiHtml =
            '<div class="learnPageContentLeft"><div class="m-FillBlank examMode u-questionItem"><div class="j-richTxt">A<br>B</div></div></div>'
        const postedKeys = []
        const f = createFixture(multiHtml, href, (url, init) => {
            if (url.includes("/notice/"))
                return Response.json({
                    status: 200,
                    data: { id: 13, content: "SELECT * FROM t WHERE 0<a AND status='ok' AND c>1" }
                })
            const key = JSON.parse(new URLSearchParams(init.body).get("titleList"))[0]
            postedKeys.push(key)
            return Response.json({
                status: 200,
                data: { completionAns: { [key]: { title: key, stdAnswer: "ans-ok" } } }
            })
        })
        let proto = Object.getPrototypeOf(f.document.querySelector(".j-richTxt"))
        while (!Object.getOwnPropertyDescriptor(proto, "innerText")) proto = Object.getPrototypeOf(proto)
        const orig = Object.getOwnPropertyDescriptor(proto, "innerText")
        Object.defineProperty(proto, "innerText", {
            ...orig,
            get() {
                return this.isConnected ? orig.get.call(this) : this.textContent
            }
        })
        t.after(() => {
            Object.defineProperty(proto, "innerText", orig)
            f.close()
        })
        await waitUntil(() => f.document.querySelector(".gin-notice-close"))
        assert.equal(
            f.document
                .getElementById("GinsMooc-notice")
                .textContent.startsWith("SELECT * FROM t WHERE 0<a AND status='ok' AND c>1"),
            true
        )

        const answerBtn = f.document.getElementById("GinsMooc-answer")
        for (let i = 0; i < 3; i++) {
            f.click("GinsMooc-answer")
            await waitUntil(() => !answerBtn.disabled)
            const rows = f.document.querySelectorAll("[data-gin-result]")
            assert.equal(rows.length, 2)
            assert.equal(rows[1].textContent, "ans-ok")
            assert.equal(f.document.querySelector(".j-richTxt").nextSibling, rows[0])
            assert.equal(rows[0].nextSibling, rows[1])
        }
        assert.deepEqual(postedKeys, ["A\nB", "A\nB", "A\nB"])
        assert.equal(f.document.querySelector(".j-richTxt").querySelectorAll("[data-gin-result]").length, 0)
    })

    test(`${prefix}: an image-only or blocked notice leaves no markup or dismissal button`, async (t) => {
        const f = createFixture(
            quizHtml,
            href,
            () =>
                Response.json({
                    status: 200,
                    data: {
                        id: 15,
                        content: '<p>&nbsp;<img src="https://img.127.net/f.png"></p><iframe data-测试>fallback</iframe>'
                    }
                }),
            { deferExecute: true }
        )
        t.after(() => f.close())
        const parsed = t.mock.method(f.context.DOMParser.prototype, "parseFromString")
        f.execute()
        await waitUntil(() => parsed.mock.callCount() > 0)
        assert.equal(f.document.getElementById("GinsMooc-notice").childNodes.length, 0)
    })

    test(`${prefix}: boolean attributes before other attributes still drop blocked subtrees and preserve allowed lists/images`, async (t) => {
        const formulaUrl = "https://img-ph-mirror.nosdn.127.net/Cxptzw7EDhgtW7Behc5l5g==/6619315085909904726.png"
        const samples = [
            '<iframe sandbox title="demo"><a href="https://example.org/">fallback</a></iframe>',
            '<iframe data-测试="yes" sandbox><a href="https://example.org/">fallback</a></iframe>',
            '<iframe sandbox title=><a href="https://example.org/">fallback</a></iframe>',
            '<iframe // title=demo><a href="https://example.org/">fallback</a></iframe>',
            '<script async type="text/javascript">console.log(1)</script>',
            "<script async defer>console.log(1)</script>",
            '<ol reversed start="3"><li>first</li></ol>',
            `<img ismap src="${formulaUrl}" width="459" height="96">`,
            `<img alt src="${formulaUrl}" width="459" height="96" />`,
            `<img src="${formulaUrl}" width="459" height="96" data-flag>`
        ]
        let idx = 0
        const f = createFixture(quizHtml, href, (url) => {
            if (url.includes("/notice/")) {
                return Response.json({
                    status: 200,
                    data: {
                        id: 14,
                        content:
                            "OK 0&lt;a &amp;&amp; b!=0 &amp;&amp; c&gt;1 | 0&lt;a 且 b=2 且 c&gt;1 | 0&lt;dt/2，t=1，y&gt;3 | 0&lt;base and height=2 and width&gt;0" +
                            '<iframe sandbox title="demo"><a href="https://example.org/">fallback</a></iframe>' +
                            '<iframe data-测试="yes" sandbox><a href="https://example.org/">fallback2</a></iframe>' +
                            `<img alt src="${formulaUrl}" />` +
                            '<script async type="text/javascript">console.log(1)</script>'
                    }
                })
            }
            return Response.json({
                status: 200,
                data: {
                    choiceAns: [42],
                    completionAns: { "synthetic question": { title: "synthetic question", stdAnswer: samples[idx] } }
                }
            })
        })
        t.after(() => f.close())
        await waitUntil(() => f.document.querySelector(".gin-notice-close"))
        assert.equal(
            f.document.querySelector(
                "#GinsMooc-notice iframe, #GinsMooc-notice script, #GinsMooc-notice img, #GinsMooc-notice a"
            ),
            null
        )
        const noticeText = f.document.getElementById("GinsMooc-notice").textContent
        assert.equal(noticeText.includes("0<a && b!=0 && c>1"), true)
        assert.equal(noticeText.includes("0<a 且 b=2 且 c>1"), true)
        assert.equal(noticeText.includes("0<dt/2，t=1，y>3"), true)
        assert.equal(noticeText.includes("0<base and height=2 and width>0"), true)
        assert.equal(noticeText.includes("fallback"), false)
        assert.equal(noticeText.includes("nosdn"), false)
        assert.equal(noticeText.includes("console.log"), false)

        const answerBtn = f.document.getElementById("GinsMooc-answer")
        for (let i = 0; i < 6; i++) {
            idx = i
            f.click("GinsMooc-answer")
            await waitUntil(() => !answerBtn.disabled)
            assert.equal(f.document.querySelector(".m-FillBlank iframe, .m-FillBlank script, .m-FillBlank a"), null)
            assert.equal(f.document.querySelector("[data-gin-result]"), null)
            assert.match(f.document.getElementById("GinsMooc-status").textContent, /部分答案/)
        }

        idx = 6
        f.click("GinsMooc-answer")
        await waitUntil(() => !answerBtn.disabled)
        const ol = f.document.querySelectorAll("[data-gin-result]")[1].querySelector("ol")
        assert.ok(ol)
        assert.equal(ol.getAttribute("start"), "3")
        assert.equal(ol.querySelector("li").textContent, "first")

        for (let i = 7; i <= 9; i++) {
            idx = i
            f.click("GinsMooc-answer")
            await waitUntil(() => !answerBtn.disabled)
            const img = f.document.querySelectorAll("[data-gin-result]")[1].querySelector("img")
            assert.ok(img)
            assert.equal(img.getAttribute("src"), formulaUrl)
            assert.equal(img.getAttribute("width"), "459")
            assert.equal(img.getAttribute("height"), "96")
            assert.equal(img.getAttribute("referrerpolicy"), "no-referrer")
        }
    })
}

registerMainSuite("main", fixture)
registerMainSuite("userscript/main", userscriptFixture)

test("main: a background disconnect during refresh preserves the reason and offers a status recheck", async (t) => {
    const f = fixture(
        '<div class="learnPageContentLeft"><div class="j-prepare prepare"></div></div>',
        href,
        (url) => {
            if (url.includes("notice")) return service(url)
            if (url.includes("/test/")) return Response.json({ status: 200, data: { existing: false } })
            return new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } })
        },
        { deferExecute: true }
    )
    t.after(() => f.close())
    const runtime = f.context.chrome.runtime
    const connect = runtime.connect.bind(runtime)
    runtime.connect = (args) => {
        const port = connect(args)
        const post = port.postMessage
        port.postMessage = (message) => {
            post(message)
            if (message.operation === "refreshCourse") {
                runtime.lastError = { message: "worker stopped" }
                port.disconnect()
            }
        }
        return port
    }
    f.execute()
    await waitUntil(() =>
        /后台连接已断开.*worker stopped.*核对试卷状态/.test(f.document.getElementById("GinsMooc-status").textContent)
    )
    assert.equal(f.requests.filter((r) => r.url.includes("/refresh/")).length, 1)
    assert.equal(f.document.getElementById("GinsMooc-check").disabled, false)
})
