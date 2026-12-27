/* eslint-env node, es2021 */
const test = require("node:test")
const assert = require("node:assert/strict")
const {
    requestPlan,
    VERSION,
    validateResponse,
    parseProgress,
    supportedPage,
    MAX_RESPONSE_BYTES
} = require("../.test-build/sources.cjs")

test("brokerProtocol: fixed operations, immutable form serialization and no credentials/referrer", () => {
    const request = {
        operation: "selectQustion",
        params: { tid: 123 },
        data: { oidList: [1, 2], titleList: ["synthetic <img>"] }
    }
    const before = JSON.stringify(request)
    const plan = requestPlan(request)
    assert.equal(plan.url, "https://ginnnnnn.top/api/mooc/test/123")
    assert.equal(plan.init.method, "POST")
    assert.equal(plan.init.credentials, "omit")
    assert.equal(plan.init.redirect, "error")
    assert.equal(plan.init.referrerPolicy, "no-referrer")
    assert.equal(new URLSearchParams(plan.init.body).get("oidList"), "[1,2]")
    assert.equal(JSON.stringify(request), before)
    assert.equal(
        requestPlan({ operation: "getNotice", params: { version: `v${VERSION}` } }).url,
        `https://ginnnnnn.top/api/mooc/notice/extension?version=v${VERSION}`
    )
    assert.equal(requestPlan({ operation: "getAnnouncement" }).url, "https://ginnnnnn.top/api/mooc/announcement")
    assert.equal(
        requestPlan({ operation: "checkTestExist", params: { tid: "456", type: "isExisting" } }).url,
        "https://ginnnnnn.top/api/mooc/test/456?type=isExisting"
    )
    assert.equal(requestPlan({ operation: "refreshCourse", params: { tid: 789 } }).stream, true)
})
test("brokerProtocol: refuses arbitrary URLs, CSRF/RPC, unexpected keys and oversized data", () => {
    for (const input of [
        null,
        {},
        { operation: "fetch", url: "https://evil.invalid/" },
        { operation: "getNewExamInfo" },
        { operation: "getNotice", params: { version: `v${VERSION}`, csrfKey: "synthetic" } },
        { operation: "selectQustion", params: { tid: "../../evil" } },
        { operation: "selectQustion", params: { tid: 1 }, data: { cookies: "synthetic" } },
        { operation: "selectQustion", params: { tid: 1 }, data: { oidList: [NaN] } },
        { operation: "selectQustion", params: { tid: 1 }, data: { titleList: ["x".repeat(4001)] } },
        { operation: "selectQustion", params: { tid: 1 }, data: { titleList: Array(200).fill("中".repeat(4000)) } },
        { operation: "getAnnouncement", headers: { Cookie: "synthetic" } }
    ])
        assert.throws(() => requestPlan(input))
    assert.equal(MAX_RESPONSE_BYTES, 2 * 1024 * 1024)
})
test("brokerProtocol: response schemas and progress reject malformed/API failures", () => {
    validateResponse("getNotice", { status: 200, data: { id: 1, content: "<svg onload=evil()>" } })
    validateResponse("selectQustion", {
        status: 200,
        data: { choiceAns: [1], completionAns: { synthetic: { title: "q", stdAnswer: "a" } } }
    })
    assert.throws(() => validateResponse("getNotice", { status: 404, data: {}, msg: "not found" }), /not found/)
    assert.throws(() => validateResponse("selectQustion", { status: 200, data: { choiceAns: ["<img>"] } }))
    assert.throws(() => validateResponse("checkTestExist", { status: 200, data: {} }))
    assert.throws(() => validateResponse("getAnnouncement", { status: 200, data: {} }))
    assert.deepEqual(parseProgress('{"total":2,"finished":1}'), { total: 2, finished: 1 })
    assert.throws(() => parseProgress('{"total":1,"finished":2}'))
    assert.throws(() => parseProgress("not json"))
})
test("brokerProtocol: exact page origin and supported paths only", () => {
    for (const path of ["/learn/fixture", "/mooc/learn/fixture", "/spoc/fixture", "/newExam.html"])
        assert.equal(supportedPage("https://www.icourse163.org" + path), true)
    for (const url of [
        "http://www.icourse163.org/learn/x",
        "https://www.icourse163.org.evil.invalid/learn/x",
        "https://www.icourse163.org:444/learn/x",
        "https://www.icourse163.org/fixture",
        "about:blank"
    ])
        assert.equal(supportedPage(url), false)
})

test("brokerProtocol: nullable progress fields and exact decimal counts retain terminal semantics", () => {
    const parse = (frame) => parseProgress(JSON.stringify(frame))
    assert.equal(parse({ status: 200, msg: "done", total: null, finished: null }), "done")
    assert.deepEqual(parse({ status: null, total: 10, finished: 5 }), { total: 10, finished: 5 })
    assert.deepEqual(parse({ status: 200, total: "10", finished: "5" }), { status: 200, total: 10, finished: 5 })
    assert.deepEqual(parse({ total: "9007199254740991", finished: "0" }), {
        total: Number.MAX_SAFE_INTEGER,
        finished: 0
    })
    for (const total of [0, 1])
        assert.deepEqual(parse({ status: 200, total, finished: 0 }), { status: 200, total, finished: 0 })
    for (const invalid of ["-1", "1.5", "9007199254740992", "5e0", " 1", "", true, -1, 1.5, null, undefined]) {
        assert.throws(() => parse({ status: 200, total: invalid, finished: 0 }), /无效更新进度/)
        assert.throws(() => parse({ status: 200, total: 10, finished: invalid }), /无效更新进度/)
    }
    assert.throws(() => parse({ status: null, total: "5", finished: "10" }), /无效更新进度/)
})

test("brokerProtocol: optional answer collections, sparse entries and decimal IDs normalize without mutating input", () => {
    const normalize = (data) => validateResponse("selectQustion", { status: 200, data }).data
    assert.deepEqual(normalize({ choiceAns: null, completionAns: null, homeworkAns: null }), {})
    const input = {
        choiceAns: ["0042", 42, null, "", "9007199254740993"],
        homeworkAns: [null, { answer: "x" }, { answer: null }, { answer: "  " }],
        completionAns: {
            q: { title: null, stdAnswer: "1<x" },
            empty: null,
            blank: { title: "ignored", stdAnswer: null }
        }
    }
    assert.deepEqual(normalize(input), {
        choiceAns: [42, "9007199254740993"],
        homeworkAns: { 1: { answer: "x" } },
        completionAns: { q: { stdAnswer: "1<x" } }
    })
    assert.equal(input.choiceAns[0], "0042")
    for (const item of [
        { choiceAns: ["0"] },
        { choiceAns: [-1] },
        { homeworkAns: "invalid" },
        { homeworkAns: [{ answer: 1 }] },
        { completionAns: { q: { title: {}, stdAnswer: "x" } } },
        null
    ])
        assert.throws(() => normalize(item), /无效答案/)
    assert.throws(() => validateResponse("selectQustion", { status: 400, msg: "failed", data: input }), /failed/)
    assert.throws(() => validateResponse("selectQustion", { status: "200", data: input }))
    assert.throws(() => validateResponse("checkTestExist", { status: 200, data: { existing: 1 } }))
    assert.equal(validateResponse("getNotice", { status: 200, data: null }).data, null)
    assert.equal(validateResponse("getNotice", { status: 200, data: { id: "007", content: "ok" } }).data.id, 7)
    assert.throws(() => validateResponse("getNotice", { status: 200, data: { id: "1bad", content: "ok" } }))
    assert.equal(VERSION, "2.2.3")
})
