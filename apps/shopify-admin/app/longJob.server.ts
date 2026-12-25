/**
 * Runs a job that can take many minutes and answers with its result. The
 * host's proxy closes a connection that sends nothing for about a minute, and
 * stops an idle machine, which would cut the job off half way. So a job that
 * takes longer than `quietMs` starts its answer with spaces (which JSON
 * ignores) and sends one more every `quietMs` until it is done.
 *
 * The 200 status is already sent by then. If the job then fails, the answer
 * carries its error and is broken off, so the caller (curl) still fails.
 */
export async function longJob(work: () => Promise<Response>, quietMs = 15_000): Promise<Response> {
  const job = work();
  const wait = () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const quiet = new Promise<null>((r) => (timer = setTimeout(() => r(null), quietMs)));
    return Promise.race([job, quiet]).finally(() => clearTimeout(timer));
  };
  const quick = await wait();
  if (quick) return quick;
  const text = new TextEncoder();
  let closed = false;
  let answered = false;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (s: string) => {
        if (!closed) controller.enqueue(text.encode(s));
      };
      try {
        send(" ");
        let done: Response | null;
        while (!(done = await wait())) send(" ");
        send(await done.text());
        answered = true;
        if (closed) return;
        if (!done.ok) throw new Error(`The job answered ${done.status}`);
        controller.close();
      } catch (e) {
        console.error("A long job failed", e);
        if (!answered) send(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
        // Let the error text reach the caller before the connection is broken off.
        await new Promise((r) => setTimeout(r, 50));
        if (!closed) controller.error(e);
      }
    },
    cancel() {
      closed = true; // the caller hung up; the job itself carries on
    },
  });
  return new Response(body, { headers: { "Content-Type": "application/json", "Cache-Control": "no-store, no-transform" } });
}
