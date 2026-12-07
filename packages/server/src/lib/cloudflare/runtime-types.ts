/** A Fetch request, or the equivalent header view exposed by an HTTP router. */
export type RuntimeHeaders = Request | {
  header(name: string): string | undefined;
  raw?: Request;
};

export interface WorkerBackground {
  waitUntil(task: Promise<unknown>): void;
}
