import { now, one, run, tx } from "./db";

export class WorkerOwnershipError extends Error {
  constructor(message = "Другой worker уже запущен для этой базы") { super(message); this.name = "WorkerOwnershipError"; }
}

export function processIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Один локальный исполнитель на БД; живой PID не вытесняется из-за паузы heartbeat. */
export function acquireWorkerLease(workerId: string, pid = process.pid, alive = processIsAlive): boolean {
  return tx(() => {
    const current = one<{ worker_id: string | null; pid: number | null }>("SELECT worker_id,pid FROM worker_state WHERE id=1");
    if (current?.worker_id && (current.worker_id !== workerId || current.pid !== pid) && current.pid && alive(current.pid)) return false;
    const ts = now();
    run(`INSERT INTO worker_state(id,worker_id,pid,heartbeat_at,started_at,browser_open,browser_note) VALUES(1,?,?,?,?,0,NULL)
      ON CONFLICT(id) DO UPDATE SET worker_id=excluded.worker_id,pid=excluded.pid,heartbeat_at=excluded.heartbeat_at,
      started_at=excluded.started_at,browser_open=0,browser_note=NULL`, workerId, pid, ts, ts);
    return true;
  });
}

export function heartbeatWorkerLease(workerId: string, pid = process.pid): boolean {
  return Number(run("UPDATE worker_state SET heartbeat_at=? WHERE id=1 AND worker_id=? AND pid=?", now(), workerId, pid).changes) === 1;
}

export function releaseWorkerLease(workerId: string, pid = process.pid): boolean {
  return Number(run(`UPDATE worker_state SET worker_id=NULL,pid=NULL,heartbeat_at=NULL,browser_open=0,browser_note=NULL
    WHERE id=1 AND worker_id=? AND pid=?`, workerId, pid).changes) === 1;
}
