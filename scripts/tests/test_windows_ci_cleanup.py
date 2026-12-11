"""Regression coverage for observed Windows emulation teardown failures."""
import sys
from pathlib import Path
import subprocess
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import windows_ci_cleanup as cleanup


class CleanupTests(unittest.TestCase):
    def test_transient_windows_lock_is_retried_then_removed(self):
        temporary = Mock()
        temporary.cleanup.side_effect = [PermissionError('image still mapped'), None]
        with patch.object(cleanup.os, 'name', 'nt'), patch.object(cleanup.time, 'sleep') as sleep:
            cleanup.cleanup_temporary_directory(temporary)
        self.assertEqual(temporary.cleanup.call_count, 2)
        sleep.assert_called_once_with(0.25)

    def test_persistent_windows_lock_still_fails_after_ten_seconds(self):
        temporary = Mock()
        temporary.cleanup.side_effect = PermissionError('persistent lock')
        with patch.object(cleanup.os, 'name', 'nt'), patch.object(cleanup.time, 'sleep') as sleep:
            with self.assertRaisesRegex(PermissionError, 'persistent lock'):
                cleanup.cleanup_temporary_directory(temporary)
        self.assertEqual(temporary.cleanup.call_count, 41)
        self.assertEqual(sleep.call_count, 40)

    def test_other_errors_are_not_retried(self):
        for os_name, error in [('posix', PermissionError('denied')), ('nt', OSError('disk error'))]:
            with self.subTest(os=os_name, error=error):
                temporary = Mock()
                temporary.cleanup.side_effect = error
                with patch.object(cleanup.os, 'name', os_name), patch.object(cleanup.time, 'sleep') as sleep:
                    with self.assertRaises(type(error)):
                        cleanup.cleanup_temporary_directory(temporary)
                temporary.cleanup.assert_called_once_with()
                sleep.assert_not_called()

    def test_real_temporary_directory_is_removed_after_scope(self):
        with cleanup.temporary_directory(prefix='opsdeck-cleanup-test-') as directory:
            path = Path(directory)
            (path / 'test.exe').write_bytes(b'test data')
            self.assertTrue(path.exists())
        self.assertFalse(path.exists())

    def test_kill_fallback_waits_until_exit(self):
        process = Mock(pid=1234)
        process.wait.side_effect = [subprocess.TimeoutExpired('application', 8), 1]
        killed = subprocess.CompletedProcess([], 0, 'terminated', '')
        with patch.object(cleanup.subprocess, 'run', return_value=killed) as run:
            result = cleanup.stop_windows_process(process)
        process.kill.assert_called_once_with()
        self.assertEqual(process.wait.call_count, 2)
        self.assertEqual(run.call_args.kwargs['timeout'], 15)
        self.assertTrue(result['forcedRootKill'])
        self.assertTrue(result['processExitConfirmed'])
        self.assertEqual(result['exitCodeAfterCleanup'], 1)

    def test_unresponsive_process_still_fails(self):
        process = Mock(pid=1234)
        process.wait.side_effect = subprocess.TimeoutExpired('application', 8)
        killed = subprocess.CompletedProcess([], 0, '', '')
        with patch.object(cleanup.subprocess, 'run', return_value=killed):
            with self.assertRaises(subprocess.TimeoutExpired):
                cleanup.stop_windows_process(process)
        process.kill.assert_called_once_with()
        self.assertEqual(process.wait.call_count, 2)

    def test_taskkill_timeout_still_requires_root_exit(self):
        process = Mock(pid=1234)
        process.wait.return_value = 0
        with patch.object(cleanup.subprocess, 'run', side_effect=subprocess.TimeoutExpired('taskkill', 15)):
            result = cleanup.stop_windows_process(process)
        self.assertTrue(result['taskkillTimedOut'])
        self.assertTrue(result['processExitConfirmed'])
        process.wait.assert_called_once_with(timeout=8)

    def test_taskkill_launch_or_output_error_still_waits_for_root_exit(self):
        for error in [OSError('taskkill could not start'), UnicodeDecodeError('utf8', b'\xff', 0, 1, 'invalid')]:
            with self.subTest(error=error):
                process = Mock(pid=1234)
                process.wait.return_value = 0
                with patch.object(cleanup.subprocess, 'run', side_effect=error):
                    with self.assertRaises(type(error)):
                        cleanup.stop_windows_process(process)
                process.wait.assert_called_once_with(timeout=8)


if __name__ == '__main__':
    unittest.main()
