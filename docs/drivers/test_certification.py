"""Synthetic metadata tests only. Never retain evidence or execute an engine."""
import hashlib
import json
from pathlib import Path
import runpy
import tempfile
import unittest


GATE = runpy.run_path(str(Path(__file__).with_name("check-certification.py")))


class CertificationTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        path = self.root / "fixture.txt"
        content = b"synthetic metadata for offline checker tests only"
        path.write_bytes(content)
        self.sample = {
            "target": "hermes", "actualRoute": "acp-v1", "artifactRef": path.name,
            "kernelCommit": "0" * 40, "executableSha256": "1" * 64, "driverVersion": "test",
            "engineVersion": "test", "platform": "test", "routeId": "test",
            "profileRevision": "test", "scopeClass": "test", "identityDomain": "test",
            "checkId": "HT03", "scenario": "stream", "source": "fixture", "capability": "stream",
            "observedAt": "2026-01-01T00:00:00Z", "evidenceLevel": "fixture",
            "result": "passed", "limitations": ["metadata test"],
            "artifactSha256": hashlib.sha256(content).hexdigest(),
        }

    def assess(self, *changes):
        rows = [json.dumps(self.sample | update) for update in changes]
        (self.root / "hermes.jsonl").write_text("\n".join(rows))
        return GATE["assess"]("hermes", self.root)

    def test_no_engine_passes_without_evidence(self):
        for name in ("hermes", "opencode", "kimi-code", "qwen-code", "pi-rpc"):
            self.assertEqual(GATE["assess"](name, None)["certification"], "unassessed")
        row = self.assess({}, {"evidenceLevel": "declaration"})
        self.assertEqual(row["certification"], "unassessed")
        self.assertIn("stream", row["missingModelScenarios"])
        self.assertIn("HT03", row["missingProcessChecks"])

    def test_process_evidence_alone_cannot_qualify_a_model(self):
        row = self.assess({"evidenceLevel": "real-process"})
        self.assertEqual(row["certification"], "limited")
        self.assertIn("stream", row["missingModelScenarios"])
        self.assertNotIn("HT03", row["missingProcessChecks"])
        self.assertEqual(self.assess({}, {"result": "failed"})["certification"], "failed")

    def test_rejects_mixed_deployments_and_invalid_evidence(self):
        for change in [{"target": "pi-rpc"}, {"engineVersion": "another"},
                       {"identityDomain": "other"}, {"profileRevision": "next"},
                       {"actualRoute": "bridge-v1"}, {"artifactSha256": "f" * 64},
                       {"observedAt": "2026-01-01"}, {"artifactRef": "hermes.jsonl"},
                       {"evidenceLevel": "real-model", "checkId": "HT01"}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.assess({}, change)


if __name__ == "__main__":
    unittest.main()
