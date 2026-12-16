"""Give the GitHub-hosted upgrade fixture a controlling terminal."""
import errno
import os
from pathlib import Path
import pty
import re
import selectors
import signal
import sys
import time

pid, terminal = pty.fork()
if pid == 0:
    os.execve(sys.argv[1], sys.argv[1:], os.environ)

selector = selectors.DefaultSelector()
selector.register(terminal, selectors.EVENT_READ)
deadline = time.monotonic() + 100
output = bytearray()
answered = False
try:
    while selector.select(max(0, deadline - time.monotonic())):
        try:
            data = os.read(terminal, 65536)
        except OSError as error:
            if error.errno == errno.EIO:
                break
            raise
        if not data:
            break
        output.extend(data)
        if not answered:
            prompt = re.search(rb"Type apply ([a-f0-9]{64}) to approve this plan\.", output)
            if prompt:
                if file := os.environ.get("AWB_FIXTURE_EDIT_AT_REVIEW"):
                    with Path(file).open("ab") as changed:
                        changed.write(b"\n# Changed during review\n")
                answer = b"decline" if os.environ.get("AWB_FIXTURE_DECLINE") else b"apply " + prompt[1]
                os.write(terminal, answer + b"\n")
                answered = True
            elif b"Trust awb's Codex hooks now? [y/N] " in output:
                os.write(terminal, b"yes\n")
                answered = True
    else:
        os.kill(pid, signal.SIGKILL)
        print("upgrade fixture timed out", file=sys.stderr)
finally:
    os.close(terminal)
    _, status = os.waitpid(pid, 0)
    sys.stdout.buffer.write(output)
    result = os.waitstatus_to_exitcode(status)
    sys.exit(128 - result if result < 0 else result)
