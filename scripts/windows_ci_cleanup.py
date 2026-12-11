"""Bounded teardown of disposable Windows acceptance processes and directories."""
from contextlib import contextmanager
import os
import subprocess
import tempfile
import time


def cleanup_temporary_directory(temporary):
    # Windows can retain an executable mapping briefly after process exit,
    # especially under x64 emulation. Never turn a persistent lock into success.
    for attempt in range(41):
        try:
            temporary.cleanup()
            if attempt:
                print(f'Windows temporary-directory cleanup completed after {attempt} retries.')
            return
        except PermissionError:
            if os.name != 'nt' or attempt == 40:
                raise
            time.sleep(0.25)


@contextmanager
def temporary_directory(*, prefix):
    temporary = tempfile.TemporaryDirectory(prefix=prefix)
    try:
        yield temporary.name
    finally:
        cleanup_temporary_directory(temporary)


def stop_windows_process(process):
    """Terminate this launched process tree and confirm root-process exit."""
    result = {'taskkillExitCode': None, 'taskkillTimedOut': False, 'forcedRootKill': False}
    try:
        try:
            killed = subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'],
                                    capture_output=True, text=True, timeout=15)
            result['taskkillExitCode'] = killed.returncode
            result['taskkillOutput'] = (killed.stdout + killed.stderr).strip()[-1000:]
        except subprocess.TimeoutExpired:
            result['taskkillTimedOut'] = True
    finally:
        # A taskkill launch/decoding error must still clean up the app before
        # propagating that error and failing the acceptance job.
        try:
            result['exitCodeAfterCleanup'] = process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            result['forcedRootKill'] = True
            process.kill()
            # TerminateProcess is asynchronous; a second timeout must fail the job.
            result['exitCodeAfterCleanup'] = process.wait(timeout=8)
    result['processExitConfirmed'] = True
    return result
