/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { fixture, userscriptFixture, waitUntil } = require("./fixtures/dom.cjs")
const { Response, ReadableStream, TextEncoder, URL, URLSearchParams } = globalThis
const href = "https://www.icourse163.org/learn/fixture#/quiz?id=123456&tid=987654"
const malicious = '<img src="https://evil.invalid/pixel" onerror="evil()"><script>evil()</script>'
const quizHtml = `<div class="learnPageContentLeft"><input id="op_x_42abcdefghijklm"><div class="m-FillBlank examMode u-questionItem"><div class="j-richTxt">synthetic question</div></div></div>`
function service(url) {
    if (url.includes("/notice/")) return Response.json({ status: 200, data: { id: 1, content: malicious } })
    return Response.json({
        status: 200,
        data: { choiceAns: [42], completionAns: { "synthetic question": { title: malicious, stdAnswer: malicious } } }
    })
}

function registerMainSuite(prefix, createFixture) {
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
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("<img"))
        assert.equal(f.document.querySelector("#GinsMooc img, #GinsMooc script"), null)
        f.click("GinsMooc-answer")
        await waitUntil(() => !answer.disabled)
        assert.match(f.document.getElementById("GinsMooc-status").textContent, /答案获取完成/)
        assert.equal(f.document.querySelector("input").classList.contains("gin-answer"), true)
        assert.equal(f.document.querySelector(".j-richTxt img, .j-richTxt script"), null)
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

    test(`${prefix}: batch mutual evaluation requires confirmation and sends no real/synthetic submission when declined`, (t) => {
        const f = createFixture(
            '<div class="learnPageContentLeft"><div class="u-questionItem u-analysisQuestion analysisMode"><textarea></textarea></div><div class="u-homework-evaAction"><div class="bottombtnwrap"><button class="j-submitbtn"></button></div><div class="xlinfo" hidden></div></div></div>',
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
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("<img"))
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
        await waitUntil(() => f1.document.getElementById("GinsMooc-notice").textContent.includes("<img"))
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
        await waitUntil(() => f2.document.getElementById("GinsMooc-notice").textContent.includes("<img"))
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
        await waitUntil(() => f.document.getElementById("GinsMooc-notice").textContent.includes("<img"))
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
}

registerMainSuite("main", fixture)
registerMainSuite("userscript/main", userscriptFixture)
