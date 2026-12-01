import subprocess
import unittest
from unittest.mock import patch

from scripts import autoupdate_upstream as updater


class GoModTidyTests(unittest.TestCase):
    @staticmethod
    def result(status, stderr=""):
        return subprocess.CompletedProcess(["go", "mod", "tidy"], status, stderr=stderr)

    def test_retries_http2_stream_failure(self):
        diagnostic = 'go: module: read "https://proxy.golang.org/example.mod": stream error: stream ID 205; INTERNAL_ERROR; received from peer\n'
        with patch.object(updater.subprocess, "run", side_effect=[self.result(1, diagnostic), self.result(0)]) as run, patch("time.sleep") as sleep:
            updater.go_mod_tidy()
        self.assertEqual(run.call_count, 2)
        sleep.assert_called_once()

    def test_does_not_retry_checksum_failure(self):
        diagnostic = "go: verifying module: checksum mismatch\n"
        with patch.object(updater.subprocess, "run", return_value=self.result(1, diagnostic)) as run, patch("time.sleep") as sleep:
            with self.assertRaises(subprocess.CalledProcessError):
                updater.go_mod_tidy()
        run.assert_called_once()
        sleep.assert_not_called()

    def test_persistent_transport_failure_still_fails(self):
        diagnostic = 'go: read "https://proxy.golang.org/example.mod": stream error: stream ID 5; INTERNAL_ERROR; received from peer\n'
        with patch.object(updater.subprocess, "run", return_value=self.result(1, diagnostic)) as run, patch("time.sleep") as sleep:
            with self.assertRaises(subprocess.CalledProcessError):
                updater.go_mod_tidy()
        self.assertEqual(run.call_count, 3)
        self.assertEqual(sleep.call_count, 2)

    def test_integrity_failure_takes_precedence_over_transport_error(self):
        diagnostic = 'go: read "https://proxy.golang.org/example.mod": stream error: stream ID 5; INTERNAL_ERROR; received from peer\ngo: verifying another module: checksum mismatch\n'
        with patch.object(updater.subprocess, "run", return_value=self.result(1, diagnostic)) as run, patch("time.sleep"):
            with self.assertRaises(subprocess.CalledProcessError):
                updater.go_mod_tidy()
        run.assert_called_once()
