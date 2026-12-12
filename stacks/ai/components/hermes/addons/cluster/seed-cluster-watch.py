#!/usr/bin/env python3
"""Seed the cluster watchdog script and its Hermes cron job.

Runs as an init container after the profile exists. It copies the read-only
script into the profile's scripts directory, then creates or updates one cron
job by name. The job is deploy-owned, so its schedule, prompt and monitor
script follow the stack config; history and run state stay with the job.
"""

import json
import os
import shutil
import subprocess
import sys

NAME = "cluster-watch"
LEGACY_NAMES = ("cluster-watch-hourly",)


def _chown(path, user_id):
    for root, dirs, files in os.walk(path):
        os.chown(root, user_id, user_id)
        for entry in dirs + files:
            os.chown(os.path.join(root, entry), user_id, user_id)


def _read_job(jobs_path):
    try:
        with open(jobs_path, encoding="utf-8") as fh:
            jobs = json.load(fh).get("jobs", [])
    except FileNotFoundError:
        return None
    for name in (NAME, *LEGACY_NAMES):
        for job in jobs:
            if job.get("name") == name:
                return job
    return None


def _matches(job, schedule, prompt, deliver):
    if (
        job.get("name") != NAME
        or (job.get("schedule") or {}).get("expr") != schedule
        or job.get("prompt") != prompt
        or job.get("monitor_script") != "cluster-watch.py"
    ):
        return False
    if job.get("deliver") == deliver:
        return True
    platform, _, chat_id = deliver.partition(":")
    extra = job.get("deliver_extra") or {}
    return bool(chat_id) and job.get("deliver") == platform and extra.get("chat_id") == chat_id


def _is_paused(job):
    return bool(
        job.get("enabled") is False
        or job.get("state") == "paused"
        or job.get("paused_at")
    )


def main():
    data_path = os.environ["DATA_PATH"]
    seed_path = os.environ["SEED_PATH"]
    user_id = int(os.environ["USER_ID"])
    hermes = os.environ.get("HERMES_BIN", "/opt/hermes/.venv/bin/hermes")
    enabled = os.environ.get("WATCH_ENABLED", "true").lower() not in (
        "0",
        "false",
        "no",
        "off",
    )
    schedule = os.environ["WATCH_SCHEDULE"]
    deliver = os.environ.get("WATCH_DELIVER") or "local"
    env = {**os.environ, "HERMES_HOME": data_path, "HOME": data_path}
    jobs_path = os.path.join(data_path, "cron", "jobs.json")
    job = _read_job(jobs_path)

    if not enabled:
        if job is not None and not _is_paused(job):
            subprocess.run([hermes, "cron", "pause", job["id"]], check=True, env=env)
            print(f"{NAME} paused")
        else:
            print(f"{NAME} disabled")
        if os.path.isdir(os.path.join(data_path, "cron")):
            _chown(os.path.join(data_path, "cron"), user_id)
        return

    scripts = os.path.join(data_path, "scripts")
    os.makedirs(scripts, exist_ok=True)
    script = os.path.join(scripts, "cluster-watch.py")
    shutil.copyfile(os.path.join(seed_path, "cluster-watch.py"), script)
    os.chmod(script, 0o755)
    os.chown(script, user_id, user_id)

    with open(
        os.path.join(seed_path, "cluster-watch-prompt.txt"), encoding="utf-8"
    ) as fh:
        prompt = fh.read()

    paused = job is not None and _is_paused(job)
    if paused:
        subprocess.run([hermes, "cron", "resume", job["id"]], check=True, env=env)

    if job is not None and not paused and _matches(job, schedule, prompt, deliver):
        print(f"{NAME} already seeded")
    else:
        common = [
            "--name",
            NAME,
            "--monitor-script",
            "cluster-watch.py",
            "--deliver",
            deliver,
            "--no-wrap-response",
        ]
        if job is None:
            cmd = [hermes, "cron", "create", schedule, prompt, *common]
        else:
            cmd = [
                hermes,
                "cron",
                "edit",
                job["id"],
                "--name",
                NAME,
                "--schedule",
                schedule,
                "--prompt",
                prompt,
                *common,
            ]
        subprocess.run(cmd, check=True, env=env)

    if os.path.isdir(os.path.join(data_path, "cron")):
        _chown(os.path.join(data_path, "cron"), user_id)
    _chown(scripts, user_id)
    print(f"{NAME} schedule={schedule} deliver={deliver}")


if __name__ == "__main__":
    sys.exit(main())
