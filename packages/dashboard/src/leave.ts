// A page with unsaved work (the Files editor) says so before the cockpit switches to another page.
let guard: (() => boolean) | null = null;

/** Set by the page that has unsaved work; null when it closes. The guard asks the person and says whether to leave. */
export function setLeaveGuard(g: (() => boolean) | null): void {
  guard = g;
}

/** May the cockpit switch to another page now? */
export function mayLeave(): boolean {
  return guard ? guard() : true;
}
