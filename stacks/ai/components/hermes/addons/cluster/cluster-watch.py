#!/usr/bin/env python3
"""Deterministic cluster-failure digest for the scheduled watchdog.

Prints one sorted line per problem, or exactly ``CLEAN`` when nothing is wrong.
Deliberately free of timestamps, counts and durations: identical output means
the situation is unchanged, which is what the cron monitor gate needs to
suppress repeat reports. Read-only (get/list only).
"""

import json
import os
import shutil
import subprocess
import sys
from datetime import datetime, timezone

KUBECONFIG = os.environ.get("KUBECONFIG") or "/opt/hermes-seed/kubeconfig"
KUBECTL = shutil.which("kubectl") or "/opt/data/.local/bin/kubectl"
LONGHORN = "longhorn-system"

BAD_WAITING = {
    "CrashLoopBackOff",
    "CreateContainerConfigError",
    "CreateContainerError",
    "ErrImagePull",
    "ImagePullBackOff",
    "InvalidImageName",
    "RunContainerError",
}
FAILED_BACKUPS = {"Error", "Failed"}
EVENT_REASONS = {"Evicted", "SystemOOM"}
BACKUP_HOURS = 48


def _parse_time(ts):
    if not ts:
        return None
    try:
        when = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        return when
    except Exception:  # noqa: BLE001 - unparseable timestamp is not a finding
        return None


def _within_hours(ts, hours):
    """True when an RFC3339 timestamp is inside the last *hours* (None -> False)."""
    when = _parse_time(ts)
    return bool(when) and (datetime.now(timezone.utc) - when).total_seconds() <= hours * 3600


def _older_than_hours(ts, hours):
    """True when an RFC3339 timestamp is older than *hours* (None -> False)."""
    when = _parse_time(ts)
    return bool(when) and (datetime.now(timezone.utc) - when).total_seconds() > hours * 3600


def kget(*args):
    try:
        p = subprocess.run(
            [KUBECTL, *args, "-o", "json"],
            capture_output=True,
            text=True,
            timeout=180,
            env={**os.environ, "KUBECONFIG": KUBECONFIG},
        )
    except Exception as exc:  # noqa: BLE001 - any failure must surface, not vanish
        return {"__error__": f"{type(exc).__name__}: {exc}"}
    if p.returncode != 0:
        first = (p.stderr or p.stdout or "").strip().splitlines()
        return {"__error__": (first[0] if first else f"kubectl exited {p.returncode}")}
    try:
        return json.loads(p.stdout)
    except Exception:  # noqa: BLE001
        return {"__error__": "kubectl returned unparseable JSON"}


def has_crd(name):
    return "__error__" not in kget("get", "crd", name)


def check_nodes(problems):
    nodes = kget("get", "nodes")
    if "__error__" in nodes:
        problems.append(f"MONITOR_ERROR kubectl get nodes: {nodes['__error__']}")
        return
    for node in nodes.get("items", []):
        name = node["metadata"]["name"]
        conds = {
            c["type"]: c["status"]
            for c in (node.get("status") or {}).get("conditions") or []
        }
        if conds.get("Ready") != "True":
            problems.append(f"NODE {name} Ready={conds.get('Ready')}")
        for ctype in ("MemoryPressure", "DiskPressure", "PIDPressure"):
            if conds.get(ctype) == "True":
                problems.append(f"NODE {name} {ctype}=True")
        if (node.get("spec") or {}).get("unschedulable"):
            problems.append(f"NODE {name} unschedulable=true")


def check_pods(problems):
    pods = kget("get", "pods", "-A")
    if "__error__" in pods:
        problems.append(f"MONITOR_ERROR kubectl get pods: {pods['__error__']}")
        return
    for pod in pods.get("items", []):
        ns = pod["metadata"]["namespace"]
        name = pod["metadata"]["name"]
        status = pod.get("status") or {}
        if pod["metadata"].get("deletionTimestamp"):
            continue
        phase = status.get("phase", "?")
        if phase not in ("Running", "Succeeded"):
            problems.append(f"POD {ns}/{name} phase={phase}")
        elif phase == "Running":
            ready = next(
                (c for c in status.get("conditions") or [] if c.get("type") == "Ready"),
                None,
            )
            if ready and ready.get("status") != "True":
                if _older_than_hours(ready.get("lastTransitionTime"), 10 / 60):
                    problems.append(f"POD {ns}/{name} Ready=False")
        for key in ("containerStatuses", "initContainerStatuses"):
            for cs in status.get(key) or []:
                waiting = (cs.get("state") or {}).get("waiting") or {}
                reason = waiting.get("reason")
                if reason in BAD_WAITING:
                    problems.append(
                        f"CONTAINER {ns}/{name} container={cs.get('name')} waiting={reason}"
                    )
                last = (cs.get("lastState") or {}).get("terminated") or {}
                if last.get("reason") == "OOMKilled" and _within_hours(
                    last.get("finishedAt"), 6
                ):
                    problems.append(f"OOMKILLED {ns}/{name} container={cs.get('name')}")


def check_pvcs(problems):
    pvcs = kget("get", "pvc", "-A")
    if "__error__" in pvcs:
        problems.append(f"MONITOR_ERROR kubectl get pvc: {pvcs['__error__']}")
        return
    for pvc in pvcs.get("items", []):
        ns = pvc["metadata"]["namespace"]
        name = pvc["metadata"]["name"]
        phase = (pvc.get("status") or {}).get("phase", "?")
        if phase == "Lost":
            problems.append(f"PVC {ns}/{name} phase=Lost")
        elif phase == "Pending" and _older_than_hours(
            pvc["metadata"].get("creationTimestamp"), 1
        ):
            problems.append(f"PVC {ns}/{name} phase=Pending")


def check_jobs(problems):
    jobs = kget("get", "jobs", "-A")
    if "__error__" in jobs:
        problems.append(f"MONITOR_ERROR kubectl get jobs: {jobs['__error__']}")
        return
    for job in jobs.get("items", []):
        failed = next(
            (
                c
                for c in (job.get("status") or {}).get("conditions") or []
                if c.get("type") == "Failed" and c.get("status") == "True"
            ),
            None,
        )
        if failed:
            when = (job.get("status") or {}).get("completionTime") or (
                job.get("status") or {}
            ).get("startTime")
            if not _within_hours(when, 48):
                continue
            name = f"{job['metadata']['namespace']}/{job['metadata']['name']}"
            problems.append(f"JOB {name} failed={failed.get('reason', '?')}")


def check_longhorn(problems):
    if not has_crd("volumes.longhorn.io"):
        return
    vols = kget("-n", LONGHORN, "get", "volumes.longhorn.io")
    if "__error__" in vols:
        problems.append(f"MONITOR_ERROR longhorn volumes: {vols['__error__']}")
    else:
        for vol in vols.get("items", []):
            name = vol["metadata"]["name"]
            status = vol.get("status") or {}
            state, robustness = status.get("state", "?"), status.get("robustness", "?")
            if robustness in ("degraded", "faulted"):
                problems.append(f"VOLUME {name} {state}/{robustness}")
            elif state == "attached" and robustness != "healthy":
                problems.append(f"VOLUME {name} {state}/{robustness}")

    nodes = kget("-n", LONGHORN, "get", "nodes.longhorn.io")
    if "__error__" in nodes:
        problems.append(f"MONITOR_ERROR longhorn nodes: {nodes['__error__']}")
    else:
        for node in nodes.get("items", []):
            name = node["metadata"]["name"]
            conds = {
                c["type"]: c["status"]
                for c in (node.get("status") or {}).get("conditions") or []
            }
            if conds.get("Ready") != "True":
                problems.append(f"LONGHORN_NODE {name} Ready={conds.get('Ready')}")

    backups = kget("-n", LONGHORN, "get", "backups.longhorn.io")
    if "__error__" in backups:
        problems.append(f"MONITOR_ERROR longhorn backups: {backups['__error__']}")
    else:
        for backup in backups.get("items", []):
            state = (backup.get("status") or {}).get("state", "?")
            if state in FAILED_BACKUPS:
                problems.append(f"BACKUP {backup['metadata']['name']} {state}")

    backup_vols = kget("-n", LONGHORN, "get", "backupvolumes.longhorn.io")
    if "__error__" in backup_vols:
        problems.append(f"MONITOR_ERROR longhorn backup volumes: {backup_vols['__error__']}")
        return
    backup_by_volume = {}
    for backup in backup_vols.get("items", []):
        source = (backup.get("spec") or {}).get("volumeName") or (
            backup["metadata"].get("labels") or {}
        ).get("backup-volume")
        if source:
            backup_by_volume[source] = backup
    for vol in (vols.get("items", []) if "__error__" not in vols else []):
        labels = vol["metadata"].get("labels") or {}
        if labels.get("recurring-job-group.longhorn.io/backup") != "enabled":
            continue
        if (vol.get("status") or {}).get("state") != "attached":
            continue
        if not _older_than_hours(vol["metadata"].get("creationTimestamp"), BACKUP_HOURS):
            continue
        name = vol["metadata"]["name"]
        backup = backup_by_volume.get(name)
        if backup is None:
            problems.append(f"BACKUP_VOLUME {name} missing")
            continue
        last = (backup.get("status") or {}).get("lastBackupAt")
        if not last or _older_than_hours(last, BACKUP_HOURS):
            problems.append(f"BACKUP_VOLUME {name} stale")


def check_certs(problems):
    if not has_crd("certificates.cert-manager.io"):
        return
    certs = kget("get", "certificates.cert-manager.io", "-A")
    if "__error__" in certs:
        problems.append(f"MONITOR_ERROR kubectl get certificates: {certs['__error__']}")
        return
    for cert in certs.get("items", []):
        name = f"{cert['metadata']['namespace']}/{cert['metadata']['name']}"
        status = cert.get("status") or {}
        ready = next(
            (c for c in status.get("conditions") or [] if c.get("type") == "Ready"),
            None,
        )
        if ready and ready.get("status") != "True":
            problems.append(f"CERT {name} Ready={ready.get('status')}")
        not_after = _parse_time(status.get("notAfter"))
        if not not_after:
            continue
        remaining = (not_after - datetime.now(timezone.utc)).total_seconds() / 3600
        if remaining <= 0:
            problems.append(f"CERT {name} expired")
        elif remaining <= 24 * 7:
            problems.append(f"CERT {name} expires<7d")
        elif remaining <= 24 * 30:
            problems.append(f"CERT {name} expires<30d")


def check_events(problems):
    events = kget("get", "events", "-A", "--field-selector", "type=Warning")
    if "__error__" in events:
        problems.append(f"MONITOR_ERROR kubectl get events: {events['__error__']}")
        return
    for event in events.get("items", []):
        reason = event.get("reason") or "?"
        if reason not in EVENT_REASONS:
            continue
        when = event.get("lastTimestamp") or event.get("eventTime")
        if not _within_hours(when, 2):
            continue
        obj = event.get("involvedObject") or {}
        where = "/".join(filter(None, [obj.get("namespace"), obj.get("name")])) or "?"
        problems.append(f"EVENT {reason} {obj.get('kind', '?')} {where}")


def main():
    problems = []
    check_nodes(problems)
    check_pods(problems)
    check_pvcs(problems)
    check_jobs(problems)
    check_longhorn(problems)
    check_certs(problems)
    check_events(problems)

    if not problems:
        print("CLEAN")
        return 0
    for line in sorted(set(problems)):
        print(line)
    return 0


if __name__ == "__main__":
    sys.exit(main())
