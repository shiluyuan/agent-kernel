#!/usr/bin/env python3
"""Offline CI gate for operator-reviewed, redacted evidence. Never executes a CLI."""
import argparse
import hashlib
import json
import re
from datetime import datetime
from pathlib import Path

BASE = Path(__file__).resolve().parent
PLAN = json.loads((BASE / "harness-certification.json").read_text(encoding="utf8"))
SCENARIOS = {
    "new-session": "HT03", "two-turns": "HT03", "stream": "HT03",
    "read-only-tool": "HT04", "deny": "HT04", "cancel": "HT05",
    "retire": "HT05", "workspace-isolation": "HT09", "blocked-input": "HT02",
}
IDENTITY = ("kernelCommit", "driverVersion", "engineVersion", "platform", "routeId",
            "profileRevision", "scopeClass", "actualRoute", "identityDomain", "executableSha256")


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def assess(target, directory):
    report = json.loads((BASE / "reports" / (target + ".json")).read_text(encoding="utf8"))
    spec = next(item for item in PLAN["targets"] if item["id"] == target)
    require(report["target"] == target and report["backend"] == spec["backendOrTransport"],
            "mismatched target")
    required = set(spec["applicableChecks"])
    scenarios = set(SCENARIOS) | set(report["requiredScenarios"])
    process, model, key, failure = set(), set(), None, False
    path = directory / (target + ".jsonl") if directory else None
    rows = path.read_text(encoding="utf8").splitlines() if path and path.is_file() else []
    for line in rows:
        row = json.loads(line)
        require(row["target"] == target and row["actualRoute"] == report["backend"],
                "wrong engine or adapter")
        require(all(x in row for x in PLAN["requiredEvidence"]), "missing evidence fields")
        require(all(isinstance(row[x], str) and row[x].strip() for x in
                    (*IDENTITY, "checkId", "capability", "scenario", "artifactRef", "source")),
                "missing identity or source")
        require(isinstance(row["limitations"], list), "expected limitations array")
        require(datetime.fromisoformat(row["observedAt"].replace("Z", "+00:00")).tzinfo,
                "missing observation time zone")
        require(re.fullmatch("[0-9a-f]{40}", row["kernelCommit"]) and
                re.fullmatch("[0-9a-f]{64}", row["executableSha256"]), "missing version pin")
        identity = tuple(row[field] for field in IDENTITY)
        require(key is None or key == identity, "cannot combine distinct deployments")
        key = identity
        require(row["evidenceLevel"] in PLAN["evidenceLevels"] and
                row["result"] in PLAN["certificationStates"] and row["checkId"] in required,
                "invalid check or outcome")
        artifact = (directory / row["artifactRef"]).resolve(strict=True)
        require(artifact.is_relative_to(directory.resolve()) and artifact.is_file()
                and artifact != path.resolve() and 0 < artifact.stat().st_size <= 16777216,
                "expected local non-empty redacted artifact (max 16 MiB)")
        require(hashlib.sha256(artifact.read_bytes()).hexdigest() == row["artifactSha256"],
                "artifact checksum changed")
        failure |= row["result"] == "failed"
        if row["result"] != "passed":
            continue
        if row["evidenceLevel"] == "real-process":
            process.add(row["checkId"])
        if row["evidenceLevel"] == "real-model":
            scenario = row["scenario"]
            require(SCENARIOS.get(scenario, row["checkId"]) == row["checkId"], "misclassified scenario")
            model.add(scenario)
    state = "unassessed"
    if failure:
        state = "failed"
    elif required <= process and scenarios <= model:
        state = "passed"
    elif process or model:
        state = "limited"
    return {"target": target, "certification": state,
            "missingProcessChecks": sorted(required - process), "missingModelScenarios": sorted(scenarios - model)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--evidence", type=Path, help="Directory of reviewed TARGET.jsonl rows and artifacts")
    parser.add_argument("--target", choices=sorted(p.stem for p in (BASE / "reports").glob("*.json")))
    parser.add_argument("--require-passed", action="store_true")
    args = parser.parse_args()
    targets = [args.target] if args.target else ["hermes", "opencode", "kimi-code", "qwen-code", "pi-rpc"]
    results = [assess(target, args.evidence) for target in targets]
    print(json.dumps(results, indent=2))
    if args.require_passed and any(r["certification"] != "passed" for r in results):
        raise SystemExit(1)
