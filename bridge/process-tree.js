const { execFileSync } = require("node:child_process");

function parsePsTable(stdout) {
  const rows = [];
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 3) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    if (!Number.isInteger(pid) || pid <= 1) continue;
    rows.push({ pid, ppid: Number.isInteger(ppid) ? ppid : 0, pgid: Number.isInteger(pgid) ? pgid : 0 });
  }
  return rows;
}

function readProcessTable() {
  if (process.platform === "win32") return [];
  try {
    const out = execFileSync("ps", ["-axo", "pid=,ppid=,pgid="], {
      encoding: "utf8",
      timeout: 1500,
      stdio: ["ignore", "pipe", "ignore"]
    });
    return parsePsTable(out);
  } catch {
    return [];
  }
}

function collectDescendantTree(rootPid, rows = null) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 1) {
    return { pids: [], pgids: [], selfPgid: 0 };
  }
  const table = Array.isArray(rows) ? rows : readProcessTable();
  const byParent = new Map();
  const byPid = new Map();
  for (const row of table) {
    byPid.set(row.pid, row);
    let list = byParent.get(row.ppid);
    if (!list) {
      list = [];
      byParent.set(row.ppid, list);
    }
    list.push(row);
  }

  const selfPid = process.pid;
  const selfPgid = byPid.get(selfPid)?.pgid || 0;

  const visited = new Set([root]);
  const bfsOrder = [];
  const pgidSet = new Set();

  const rootRow = byPid.get(root);
  if (rootRow && rootRow.pgid > 1 && rootRow.pgid !== selfPgid) {
    pgidSet.add(rootRow.pgid);
  }

  const queue = [root];
  while (queue.length > 0) {
    const current = queue.shift();
    const children = byParent.get(current) || [];
    for (const child of children) {
      if (child.pid === selfPid || visited.has(child.pid)) continue;
      visited.add(child.pid);
      bfsOrder.push(child.pid);
      if (child.pgid > 1 && child.pgid !== selfPgid) {
        pgidSet.add(child.pgid);
      }
      queue.push(child.pid);
    }
  }

  // Deepest leaves first so child commands (adb/python3/zsh) stop before parent exits
  const pids = bfsOrder.reverse();
  return { pids, pgids: Array.from(pgidSet), selfPgid };
}

function safeKill(target, signal) {
  if (!Number.isInteger(target) || target === 0 || target === 1 || target === -1) return false;
  try {
    process.kill(target, signal);
    return true;
  } catch {
    return false;
  }
}

function signalTree(rootPid, snapshot, signal) {
  const { pids, pgids, selfPgid } = snapshot;
  for (const pid of pids) {
    if (pid !== process.pid) {
      safeKill(pid, signal);
    }
  }
  for (const pgid of pgids) {
    if (pgid > 1 && pgid !== selfPgid) {
      safeKill(-pgid, signal);
    }
  }
  if (rootPid > 1 && rootPid !== process.pid) {
    if (rootPid !== selfPgid) {
      safeKill(-rootPid, signal);
    }
    safeKill(rootPid, signal);
  }
}

function killProcessTree(childOrPid, optionsOrForceMs = 200) {
  const isChildObj = Boolean(childOrPid && typeof childOrPid === "object");
  const rootPid = isChildObj ? Number(childOrPid.pid) : Number(childOrPid);
  const forceAfterMs =
    typeof optionsOrForceMs === "number"
      ? optionsOrForceMs
      : Number.isFinite(optionsOrForceMs?.forceAfterMs)
        ? optionsOrForceMs.forceAfterMs
        : 200;

  if (!Number.isInteger(rootPid) || rootPid <= 1) {
    return null;
  }

  if (process.platform === "win32") {
    if (isChildObj) {
      try { childOrPid.kill("SIGTERM"); } catch {}
      if (forceAfterMs > 0) {
        const t = setTimeout(() => {
          try { childOrPid.kill("SIGKILL"); } catch {}
        }, forceAfterMs);
        t.unref();
        return t;
      }
      try { childOrPid.kill("SIGKILL"); } catch {}
    }
    return null;
  }

  // Snapshot BEFORE sending any signal so children cannot escape by reparenting to PID 1
  const initial = collectDescendantTree(rootPid);
  const trackedPids = new Set(initial.pids);
  const trackedPgids = new Set(initial.pgids);

  if (forceAfterMs <= 0) {
    signalTree(rootPid, initial, "SIGKILL");
    return null;
  }

  signalTree(rootPid, initial, "SIGTERM");

  const timer = setTimeout(() => {
    // Re-scan in case rootPid spawned one more child before dying, and sweep original survivors
    const table = readProcessTable();
    const alivePids = new Set(table.map((r) => r.pid));
    const alivePgids = new Set(table.map((r) => r.pgid));
    const latest = collectDescendantTree(rootPid, table);
    const selfPgid = latest.selfPgid || initial.selfPgid;

    for (const pid of latest.pids) trackedPids.add(pid);
    for (const pgid of latest.pgids) trackedPgids.add(pgid);

    const remainingPids = Array.from(trackedPids).filter((pid) => alivePids.has(pid) && pid !== process.pid);
    const remainingPgids = Array.from(trackedPgids).filter((pgid) => alivePgids.has(pgid) && pgid > 1 && pgid !== selfPgid);

    signalTree(
      alivePids.has(rootPid) ? rootPid : 0,
      { pids: remainingPids, pgids: remainingPgids, selfPgid },
      "SIGKILL"
    );
  }, forceAfterMs);
  timer.unref();
  return timer;
}

module.exports = {
  parsePsTable,
  collectDescendantTree,
  killProcessTree
};
