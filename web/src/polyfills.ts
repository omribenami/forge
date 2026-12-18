// The HY300 projector's Fully Kiosk runs Android System WebView 83 (Chrome 83, 2020). The build
// target covers syntax; this covers the newer built-ins the bundle (three.js) calls.
function at<T>(this: ArrayLike<T>, index: number): T | undefined {
  const i = Math.trunc(index) || 0;
  return this[i < 0 ? this.length + i : i];
}
for (const proto of [Array.prototype, String.prototype, Object.getPrototypeOf(Int8Array.prototype)]) {
  if (!('at' in proto)) Object.defineProperty(proto, 'at', { value: at, writable: true, configurable: true });
}
// three.js's geometry/texture caches use WeakRef + FinalizationRegistry only as a backstop for objects
// collected without dispose(); without them those caches just keep such entries (Chrome 84 added both).
const g = globalThis as { FinalizationRegistry?: unknown; WeakRef?: unknown };
if (typeof g.WeakRef === 'undefined') {
  g.WeakRef = class<T> {
    constructor(private readonly target: T) {}
    deref(): T { return this.target; }
  };
}
if (typeof g.FinalizationRegistry === 'undefined') {
  g.FinalizationRegistry = class {
    register(): void {}
    unregister(): boolean { return false; }
  };
}
export {};

// Fully Kiosk's older WebView otherwise stops during Playground setup,
// before the websocket connection and REST scene fallback are registered.
if (typeof Element.prototype.replaceChildren !== 'function') {
  Object.defineProperty(Element.prototype, 'replaceChildren', {
    configurable: true, writable: true,
    value(this: Element, ...nodes: (Node | string)[]) {
      const content = document.createDocumentFragment();
      content.append(...nodes);
      this.textContent = '';
      this.appendChild(content);
    },
  });
}
