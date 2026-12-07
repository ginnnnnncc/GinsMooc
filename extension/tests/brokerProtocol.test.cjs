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
