"""Read public run evidence using gh and the job's read-only token."""
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile

from sign_apk import require

REPO = "Aryankbd16/habitline"
BRANCH = "habitline_checkpointBranch"


def api(path):
    return json.loads(subprocess.check_output(["gh", "api", f"repos/{REPO}/{path}"]))


def approved_environment(entry):
    name = entry["environment"]
    require(os.environ["GITHUB_REPOSITORY"].lower() == REPO.lower()
            and os.environ["GITHUB_REF"] == "refs/heads/" + BRANCH, "Unexpected release context")
    environment = api("environments/" + name)
    rules = environment["protection_rules"]
    require(environment.get("deployment_branch_policy", {}).get("custom_branch_policies"),
            "Restricted deployment branch required")
    policies = api("environments/" + name + "/deployment-branch-policies")
    require(policies["total_count"] == 1 and
            [(p["type"], p["name"]) for p in policies["branch_policies"]] == [("branch", BRANCH)],
            "Unexpected deployment branches or tags")
    if name == "android-release":
        require(os.environ.get("GITHUB_EVENT_NAME") == "workflow_dispatch",
                "Production signing requires a manual dispatch")
        return
    require(any(r["type"] == "required_reviewers" and r.get("prevent_self_review")
                and r.get("reviewers") for r in rules), "Independent environment approval required")
    require(environment.get("can_admins_bypass") is False, "Administrator bypass must be disabled")
    run = os.environ["GITHUB_RUN_ID"]
    approvals = api(f"actions/runs/{run}/approvals")
    require(any(a["state"].lower() == "approved" and
                a["user"]["login"].lower() not in {os.environ["GITHUB_ACTOR"].lower(),
                                                   os.environ["GITHUB_TRIGGERING_ACTOR"].lower()}
                and any(e["name"] == name for e in a["environments"]) for a in approvals),
            "Independent approval missing for this run")


def evidence(target, entry, run_id):
    run_id = str(run_id)
    require(re.fullmatch("[1-9][0-9]*", run_id), "Invalid evidence run")
    run = api("actions/runs/" + run_id)
    require(run["conclusion"] == "success" and run["head_branch"] == BRANCH
            and run["head_repository"]["full_name"].lower() == REPO.lower()
            and run["event"] == "workflow_dispatch"
            and run["path"] == ".github/workflows/android-apk.yml", "Unexpected evidence run")
    jobs = api(f"actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs?per_page=100")["jobs"]
    job_name = "sign" if target == "production" else "sign-preview2"
    require(any(j["name"] == job_name and j["conclusion"] == "success"
                and any(s["name"] == "Preserve public signing evidence" and s["conclusion"] == "success"
                        for s in j["steps"]) for j in jobs), "Missing successful evidence job")
    name = f"{target}-signing-evidence-{run_id}-{run['run_attempt']}"
    with tempfile.TemporaryDirectory() as directory:
        download(run_id, name, directory)
        data = json.loads((Path(directory) / "evidence.json").read_text())
    require(str(data["run"]) == run_id and str(data["attempt"]) == str(run["run_attempt"])
            and data["commit"] == run["head_sha"] and data["package"] == entry["package"]
            and data["environment"] == entry["environment"] and data["keyId"] == entry["key"]
            and data["registryMatch"] is True and data["debuggable"] is False
            and data["signerSHA256"] == entry["sha256"]
            and re.fullmatch("[0-9a-f]{64}", data["apkSHA256"]), "Evidence mismatch")
    return data


def download(run, artifact, directory):
    subprocess.run(["gh", "run", "download", str(run), "--repo", REPO, "--name", artifact,
                    "--dir", directory], check=True)


def previous_release(entry, code):
    baseline = entry.get("lastDistribution")
    require(isinstance(baseline, dict) and baseline.get("package") == entry["package"],
            "Reviewed last distribution metadata required")
    old = baseline.get("versionCode")
    require(type(old) is int and 0 <= old < code, "Version code must increase")
    if old == 0:
        require(baseline.get("firstDistribution") is True, "First distribution must be confirmed")
    elif baseline.get("signerTransition") == "legacy-debug":
        require(entry["package"] == "com.habitline" and baseline.get("versionName") and
                str(baseline.get("run", "")).isdigit() and
                str(baseline.get("artifactId", "")).isdigit() and baseline.get("artifact"),
                "Incomplete owner-confirmed legacy distribution")
    else:
        require(re.fullmatch("[0-9a-f]{64}", baseline.get("apkSHA256", "")) and
                baseline.get("versionName") and baseline.get("artifact") and
                str(baseline.get("run", "")).isdigit(), "Incomplete previous APK evidence")
    return baseline


def check_published_versions(target, baseline):
    # Compare against all retained artifact pages, including expired entries still listed.
    page = 1
    pattern = re.compile(rf"habitline-{target}-.+-code([0-9]+)-[0-9]+-[0-9]+")
    legacy = re.compile(r"habitline-.+-code([0-9]+)-permanent-release-[0-9]+-[0-9]+")
    while True:
        items = api(f"actions/artifacts?per_page=100&page={page}")["artifacts"]
        for item in items:
            match = pattern.fullmatch(item["name"])
            if target == "production" and not match:
                match = legacy.fullmatch(item["name"])
            if match:
                require("signerTransition" not in baseline,
                        "A permanent APK was published; review the latest actual distribution")
                require(int(match[1]) <= baseline["versionCode"], "Distribution baseline is stale")
        if len(items) < 100:
            return
        page += 1


def published_baseline(target, baseline):
    run_id = baseline["run"]
    run = api(f"actions/runs/{run_id}")
    require(run["conclusion"] == "success" and
            run["path"] == ".github/workflows/android-apk.yml",
            "Previous APK must come from a successful Android APK run")
    attempt = run["run_attempt"]
    version = baseline["versionName"]
    code = baseline["versionCode"]
    suffix = f"{run_id}-{attempt}"
    names = {f"habitline-{target}-{version}-code{code}-{suffix}"}
    if target == "production":
        names.add(f"habitline-{version}-code{code}-permanent-release-{suffix}")
    require(baseline["artifact"] in names, "Previous APK must be a published signed artifact")
    jobs = api(f"actions/runs/{run_id}/attempts/{attempt}/jobs?per_page=100")["jobs"]
    job_name = "sign" if target == "production" else "sign-preview2"
    require(any(job["name"] == job_name and job["conclusion"] == "success" and
                any(step["name"] in ("Publish approved APK", "Upload verified signed APK") and
                    step["conclusion"] == "success" for step in job["steps"])
                for job in jobs), "Previous APK publication step did not succeed")


def require_candidate_regressions(run_id, commit):
    require(re.fullmatch(r"[1-9][0-9]*", run_id) and re.fullmatch(r"[0-9a-f]{40}", commit),
            "Invalid candidate regression run or commit")
    run = api(f"actions/runs/{run_id}")
    require(run["status"] == "completed" and run["conclusion"] == "success" and run["event"] == "push"
            and run["path"] == ".github/workflows/android-apk.yml" and run["head_branch"] == BRANCH
            and run["head_sha"] == commit and run["head_repository"]["full_name"].lower() == REPO.lower(),
            "Candidate requires successful push CI for this exact checkpoint commit")
    jobs = api(f"actions/runs/{run_id}/attempts/{run['run_attempt']}/jobs?per_page=100")["jobs"]
    for job_name, gate in (("build", "Require completed Android regression checks"),
                           ("web-regressions", "Require completed web regression checks")):
        require(any(job["name"] == job_name and job["conclusion"] == "success" and
                    any(step["name"] == gate and step["conclusion"] == "success" for step in job["steps"])
                    for job in jobs), f"Candidate requires the successful {job_name} regression gate")
