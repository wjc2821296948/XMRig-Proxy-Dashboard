import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / ".github/qa/agent/run-sandbox.sh"


class RunSandboxTests(unittest.TestCase):
    def test_report_handoff_stops_model_code_and_rejects_non_regular_files(self):
        script = SCRIPT.read_text(encoding="utf-8")
        handoff = script[script.index('docker exec "$agent_name" python /app/run_explorer.py'):]
        self.assertIn('docker rm -f "$agent_name"', handoff)
        self.assertIn('if [ ! -f "$report_source" ] || [ -L "$report_source" ]; then', handoff)
        self.assertIn('cp --remove-destination -- "$report_source" "$report_file"', handoff)


if __name__ == "__main__":
    unittest.main()
