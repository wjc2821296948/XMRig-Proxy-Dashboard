import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / ".github/qa/agent/run-sandbox.sh"


class SandboxCleanupTests(unittest.TestCase):
    def test_host_firewall_rule_is_removed_even_when_network_cleanup_fails(self):
        source = SCRIPT.read_text(encoding="utf-8")
        cleanup_start = source.index("cleanup() {")
        cleanup_end = source.index("\n}\ntrap cleanup EXIT", cleanup_start)
        cleanup = source[cleanup_start:cleanup_end]

        self.assertIn('sudo iptables -w -D INPUT -i "$bridge" -j DROP', cleanup)
        self.assertNotIn("docker network inspect", cleanup)
        self.assertIn('if [ "$host_ingress_blocked" = true ] && [ -n "$bridge" ]; then', cleanup)

    def test_firewall_cleanup_is_armed_before_rule_insertion(self):
        source = SCRIPT.read_text(encoding="utf-8")
        armed = source.index("host_ingress_blocked=true")
        inserted = source.index('sudo iptables -w -I INPUT 1 -i "$bridge" -j DROP')
        self.assertLess(armed, inserted)

    def test_temporary_host_listener_is_stopped_and_reaped(self):
        source = SCRIPT.read_text(encoding="utf-8")
        cleanup_start = source.index("cleanup() {")
        cleanup_end = source.index("\n}\ntrap cleanup EXIT", cleanup_start)
        cleanup = source[cleanup_start:cleanup_end]
        self.assertIn('kill "$host_test_pid"', cleanup)
        self.assertIn('wait "$host_test_pid"', cleanup)

    def test_relay_state_cleanup_is_independent_of_workspace_cleanup(self):
        source = SCRIPT.read_text(encoding="utf-8")
        cleanup_start = source.index("cleanup() {")
        cleanup_end = source.index("\n}\ntrap cleanup EXIT", cleanup_start)
        cleanup = source[cleanup_start:cleanup_end]
        state_guard = cleanup.index('if [ -n "$relay_state_dir" ]; then')
        workspace_guard = cleanup.index('if [ -n "$sandbox_io_dir" ]; then')
        self.assertLess(state_guard, workspace_guard)
        self.assertNotIn('if [ -n "$sandbox_io_dir" ]; then\n    # The relay state', cleanup)

    def test_workspace_cleanup_tolerates_unremovable_privileged_state(self):
        source = SCRIPT.read_text(encoding="utf-8")
        cleanup_start = source.index("cleanup() {")
        cleanup_end = source.index("\\n}\\ntrap cleanup EXIT", cleanup_start)
        cleanup = source[cleanup_start:cleanup_end]
        self.assertIn('rm -rf -- "$sandbox_io_dir" >/dev/null 2>&1 || true', cleanup)

    def test_relay_state_directory_is_removed_with_privilege(self):
        source = SCRIPT.read_text(encoding="utf-8")
        cleanup_start = source.index("cleanup() {")
        cleanup_end = source.index("\n}\ntrap cleanup EXIT", cleanup_start)
        cleanup = source[cleanup_start:cleanup_end]
        self.assertIn('sudo rm -rf -- "$relay_state_dir"', cleanup)
        self.assertLess(cleanup.index('sudo rm -rf -- "$relay_state_dir"'), cleanup.index('rm -rf -- "$sandbox_io_dir"'))


if __name__ == "__main__":
    unittest.main()
