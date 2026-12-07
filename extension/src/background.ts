import { createBroker } from "./broker"
import { extensionRuntime } from "./runtime"

const runtime = extensionRuntime()
runtime.onConnect.addListener(createBroker(runtime.id))
