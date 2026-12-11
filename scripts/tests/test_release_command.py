"""Native diagnostics must survive Windows legacy console encodings."""
import io
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import collect_release_support as support


class CommandDiagnosticsTests(unittest.TestCase):
    def test_unicode_failure_is_saved_and_original_exit_is_not_masked(self):
        output = '应用窗口无法捕获: \ufffd — foreground failure\n'
        result = subprocess.CompletedProcess(['pwsh'], 17, output)
        raw = io.BytesIO()
        console = io.TextIOWrapper(raw, encoding='cp1252')
        with tempfile.TemporaryDirectory() as temporary:
            report = Path(temporary) / 'capture.log'
            with patch.object(support.subprocess, 'run', return_value=result), patch.object(support.sys, 'stdout', console):
                with self.assertRaisesRegex(RuntimeError, r'Command failed \(17\): pwsh'):
                    support.command(['pwsh'], output_path=report)
            self.assertEqual(report.read_text(encoding='utf8'), output)
            self.assertIn(b'\\ufffd', raw.getvalue())
            self.assertIn(b'foreground failure', raw.getvalue())

    def test_utf8_success_retains_exact_output_and_return_value(self):
        output = '就绪 ✓\n'
        result = subprocess.CompletedProcess(['pwsh'], 0, output)
        with patch.object(support.subprocess, 'run', return_value=result), patch.object(support.sys, 'stdout', io.StringIO()) as console:
            self.assertEqual(support.command(['pwsh']), output)
        self.assertEqual(console.getvalue(), output)


if __name__ == '__main__':
    unittest.main()
