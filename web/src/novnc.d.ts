/** The part of noVNC the page uses (the package has no types). */
declare module "@novnc/novnc" {
  export default class RFB extends EventTarget {
    constructor(
      target: HTMLElement,
      channel: string | WebSocket,
      options?: { shared?: boolean }
    )
    viewOnly: boolean
    scaleViewport: boolean
    background: string
    disconnect(): void
    focus(): void
    clipboardPasteFrom(text: string): void
  }
}
