declare function useApi<T = unknown>(
  url: string,
  options?: { method?: string; body?: unknown }
): Promise<T>


/** The app shell helpers from public/app-shell.js. */
interface FluxShell {
  native: Record<string, any>
  /** addEventListener that stays until removed; returns an unsubscribe function. */
  on(target: EventTarget, type: string, fn: (event: any) => void, options?: AddEventListenerOptions | boolean): () => void
  emit(name: string, detail?: unknown): void
  /** setInterval that runs until stopped (never slowed in a hidden tab); returns a stop function. */
  every(ms: number, fn: () => void): () => void
  /** setTimeout that is never slowed; returns a cancel function. */
  later(ms: number, fn: () => void): () => void
  isAppPath(pathname: string): boolean
  navigate(url: string): void
  toast(options: string | { title: string; text?: string; tone?: "neutral" | "ok" | "warn" | "error"; id?: string; timeout?: number; action?: { label: string; href?: string; run?: () => void } }): () => void
  sidebar(state?: "collapsed" | "expanded"): "collapsed" | "expanded"
  theme(mode?: "dark" | "light"): "dark" | "light"
  canGoBack(): boolean
  hard(url: string): void
}

interface Window {
  __flux?: FluxShell
}
