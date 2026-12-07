/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const { parseHTML } = require("linkedom")
const {
    autoEvaluate,
    batchEvaluate,
    setHomeworkAnswer,
    csrfFromCookie,
    waitFor,
    sleep
} = require("../.test-build/sources.cjs")
const { AbortController } = globalThis
function syntheticDocument(t, html) {
    const { document, window } = parseHTML(`<html><body>${html}</body></html>`)
    const previous = { document: globalThis.document, Event: globalThis.Event, location: globalThis.location }
    globalThis.document = document
    globalThis.Event = window.Event
    globalThis.location = { href: "https://www.icourse163.org/learn/fixture#/hw?id=1" }
    t.after(() => {
        globalThis.document = previous.document
        globalThis.Event = previous.Event
        globalThis.location = previous.location
    })
    return document
}
const evaluation =
    '<div class="u-questionItem u-analysisQuestion analysisMode"><div class="s"><div><input type="radio"></div></div><textarea></textarea></div>'
const actions =
    '<div class="u-homework-evaAction"><div class="bottombtnwrap"><button class="j-submitbtn"></button></div><div class="xlinfo" hidden><button class="j-gotonext"></button></div></div>'

function installRadioActivation(document) {
    const radio = document.querySelector('input[type="radio"]')
    radio.onclick = () => { radio.checked = true }
}

test("mooc: synthetic one-click evaluation dispatches form events without submitting", (t) => {
    const document = syntheticDocument(t, evaluation)
    installRadioActivation(document)
    let inputEvents = 0
    document.querySelector("textarea").addEventListener("input", () => inputEvents++)
    autoEvaluate()
    assert.equal(document.querySelector("input").checked, true)
    assert.equal(document.querySelector("textarea").value, "666")
    assert.equal(inputEvents, 1)
})
test("mooc: synthetic batch click spy verifies explicit submission, bounded completion and no extra next", async (t) => {
    const document = syntheticDocument(t, evaluation + actions)
    installRadioActivation(document)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    let submits = 0,
        nexts = 0
    document.querySelector(".j-submitbtn").onclick = () => {
        submits++
        document.querySelector(".xlinfo").removeAttribute("hidden")
    }
    document.querySelector(".j-gotonext").onclick = () => nexts++
    const progress = []
    const pending = batchEvaluate(1, (finished, total) => progress.push([finished, total]))
    await Promise.resolve()
    t.mock.timers.tick(1001)
    await pending
    assert.equal(submits, 1)
    assert.equal(nexts, 0)
    assert.deepEqual(progress, [[1, 1]])
    await assert.rejects(
        batchEvaluate(6, () => {}),
        /数量/
    )
})
test("mooc: batch waits for the next form and completes when no further review is available", async (t) => {
    const document = syntheticDocument(t, `<main>${evaluation}${actions}</main>`)
    const main = document.querySelector("main")
    const submissions = []
    const progress = []
    function bindReview(number) {
        installRadioActivation(document)
        const comment = main.querySelector("textarea")
        const info = main.querySelector(".xlinfo")
        const submit = main.querySelector(".j-submitbtn")
        submit.setAttribute("disabled", "")
        comment.addEventListener("input", () => submit.removeAttribute("disabled"))
        submit.onclick = () => {
            submissions.push([number, comment.value])
            info.removeAttribute("hidden")
        }
        const next = info.querySelector(".j-gotonext")
        if (number === 2) next.remove()
        else next.onclick = () => {
            info.setAttribute("hidden", "")
            setTimeout(() => {
                main.innerHTML = evaluation + actions
                bindReview(2)
            }, 30)
        }
    }
    bindReview(1)
    assert.equal(await batchEvaluate(5, (finished, total) => progress.push([finished, total])), 2)
    assert.deepEqual(submissions, [[1, "666"], [2, "666"]])
    assert.deepEqual(progress, [[1, 5], [2, 5]])
})

test("mooc: batch stops before submitting when the page changes during prefill", async (t) => {
    const document = syntheticDocument(t, evaluation + actions)
    installRadioActivation(document)
    t.mock.timers.enable({ apis: ["setTimeout"] })
    const submit = document.querySelector(".j-submitbtn")
    submit.onclick = () => assert.fail("Must not submit after navigating")
    const pending = batchEvaluate(5, () => {})
    await Promise.resolve()
    globalThis.location.href += "&other=1"
    t.mock.timers.tick(1001)
    await assert.rejects(pending, /切换/)
})
test("mooc: untrusted homework is text only and repeat display is idempotent", (t) => {
    const document = syntheticDocument(t, '<div class="f-richEditorText j-richTxt f-fl"></div>')
    const malicious = '<svg onload=evil()><a href="javascript:evil()">evil</a></svg>'
    setHomeworkAnswer({ 0: { answer: malicious } })
    setHomeworkAnswer({ 0: { answer: malicious } })
    assert.equal(document.querySelector("svg, a"), null)
    assert.equal(document.querySelectorAll("[data-gin-result]").length, 1)
    assert.equal(document.querySelector("[data-gin-result]").textContent, malicious)
})
test("tool: synthetic cookie parser accepts final token, rejects missing/malformed token", () => {
    assert.equal(csrfFromCookie("other=x; NTESSTUDYSI=synthetic_1"), "synthetic_1")
    assert.equal(csrfFromCookie("NTESSTUDYSI=synthetic_2; other=x"), "synthetic_2")
    assert.throws(() => csrfFromCookie("other=synthetic"), /CSRF/)
    assert.throws(() => csrfFromCookie("NTESSTUDYSI=%0d%0a"), /CSRF/)
})
test("tool: bounded page wait and cancellation, no infinite polling", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 })
    const rejection = assert.rejects(
        waitFor(() => false, undefined, 10),
        /超时/
    )
    t.mock.timers.tick(101)
    await rejection
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(sleep(1000, controller.signal), /取消/)
    await assert.rejects(
        waitFor(() => true, controller.signal),
        /取消/
    )
})
