// A workflow run open on screen, as a window reports it among its sessions in view (attention:viewing):
// main leaves out the notification of a decision that run is waiting on. Pure, shared by main and renderer.

/** The id a window reports for the workflow run it shows */
export const runInViewId = (runId: string): string => `run:${runId}`
