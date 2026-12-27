import { readFileSync } from "node:fs"

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"))
export function manifestFor(target) {
    const firefox = target === "firefox"
    return {
        manifest_version: 3,
        name: "GinsMooc Extension",
        version,
        description: "查询 MOOC 答案与辅助互评；使用前请阅读第三方数据传输说明。",
        icons: Object.fromEntries([16, 32, 48, 128].map((size) => [size, `icons/favicon${size}.png`])),
        author: "原作者 ginnnnnncc；Firefox 本地移植",
        homepage_url: "https://github.com/ginnnnnncc/GinsMooc",
        host_permissions: ["https://ginnnnnn.top/*"],
        background: firefox ? { scripts: ["background.js"] } : { service_worker: "background.js" },
        content_scripts: [
            {
                matches: [
                    "https://www.icourse163.org/learn/*",
                    "https://www.icourse163.org/mooc/learn/*",
                    "https://www.icourse163.org/spoc/*",
                    ...["/newExam", "/mooc/main/newExam"].flatMap((path) =>
                        ["", ".html"].flatMap((extension) => {
                            const url = "https://www.icourse163.org" + path + extension
                            return [url, url + "?*"]
                        })
                    )
                ],
                js: ["content-scripts/main.js"],
                css: ["content-scripts/main.css"],
                run_at: "document_end"
            }
        ],
        ...(firefox
            ? {
                  browser_specific_settings: {
                      gecko: {
                          id: "ginsmooc-firefox-port@local.invalid",
                          strict_min_version: "140.0",
                          data_collection_permissions: {
                              required: ["websiteContent", "browsingActivity", "websiteActivity"]
                          }
                      }
                  }
              }
            : {})
    }
}
