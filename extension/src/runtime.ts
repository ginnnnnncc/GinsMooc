// Both Firefox's browser API and Chromium's chrome API expose runtime ports.
export function extensionRuntime(): typeof chrome.runtime {
    const globals = globalThis as typeof globalThis & { browser?: { runtime: typeof chrome.runtime } }
    const runtime = globals.browser?.runtime || globals.chrome?.runtime
    if (!runtime) throw new Error("扩展通信不可用，请重新加载扩展")
    return runtime
}
