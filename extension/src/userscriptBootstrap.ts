import contentCss from "./content.css?raw"
import { hasThirdPartyConsent, setBrokerTransport } from "./brokerClient"
import { createUserscriptTransport } from "./userscriptTransport"

function injectStyles(css: string): void {
    const normalized = css.replace(/\r\n/g, "\n")
    const globals = globalThis as typeof globalThis & {
        GM_addStyle?: (text: string) => void
        GM?: { addStyle?: (text: string) => void }
    }
    if (typeof globals.GM_addStyle === "function") {
        globals.GM_addStyle(normalized)
        return
    }
    if (typeof globals.GM?.addStyle === "function") {
        globals.GM.addStyle(normalized)
        return
    }
    if (!document.getElementById("GinsMooc-style")) {
        const style = document.createElement("style")
        style.id = "GinsMooc-style"
        style.textContent = normalized
        ;(document.head || document.documentElement)?.append(style)
    }
}

injectStyles(contentCss)
setBrokerTransport(createUserscriptTransport({ checkConsent: hasThirdPartyConsent }))
