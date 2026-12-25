"""Give the GitHub-hosted upgrade fixture a controlling terminal."""
import ctypes
import errno
import os
from pathlib import Path
import pty
import re
import selectors
import signal
import struct
import sys
import time


def interrupt_publication(argv, target):
    """Stop at the syscall boundary after the selected path is published."""
    libc = ctypes.CDLL(None, use_errno=True)
    libc.ptrace.argtypes = (ctypes.c_uint, ctypes.c_int, ctypes.c_void_p, ctypes.c_void_p)
    libc.ptrace.restype = ctypes.c_long

    def ptrace(request, child, address=0, data=0):
        result = libc.ptrace(request, child, address, data)
        if result == -1:
            error = ctypes.get_errno()
            raise OSError(error, os.strerror(error))

    def identity():
        try:
            entry = target.lstat()
        except FileNotFoundError:
            return None
        return entry.st_dev, entry.st_ino

    before = identity()
    child = os.fork()
    if child == 0:
        ptrace(0, 0)  # PTRACE_TRACEME
        os.execve(argv[0], argv, os.environ)

    _, status = os.waitpid(child, 0)
    if not os.WIFSTOPPED(status) or os.WSTOPSIG(status) != signal.SIGTRAP:
        raise RuntimeError(f"upgrade child did not stop on exec: {status}")
    ptrace(0x4200, child, data=0x100001)  # SETOPTIONS: EXITKILL | TRACESYSGOOD
    syscall = ctypes.create_string_buffer(128)
    pending_signal = 0
    publication = False
    while True:
        ptrace(24, child, data=pending_signal)  # PTRACE_SYSCALL
        _, status = os.waitpid(child, 0)
        if not os.WIFSTOPPED(status):
            return status
        pending_signal = os.WSTOPSIG(status)
        if pending_signal != (signal.SIGTRAP | 0x80):
            continue
        pending_signal = 0
        ptrace(0x420E, child, ctypes.sizeof(syscall), ctypes.addressof(syscall))
        # Linux ptrace_syscall_info has a shared header, then nr or rval at offset 24.
        operation, architecture = struct.unpack_from("=B3xI", syscall)
        if architecture != 0xC000003E:  # AUDIT_ARCH_X86_64
            raise RuntimeError(f"unexpected syscall architecture: {architecture:#x}")
        value, = struct.unpack_from("=q", syscall, 24)
        if operation == 1:  # PTRACE_SYSCALL_INFO_ENTRY
            publication = value in {82, 86, 87, 263, 264, 265, 316}  # rename, link, unlink variants
        elif operation == 2 and publication and value == 0 and identity() != before:
            os.kill(child, signal.SIGKILL)
            _, status = os.waitpid(child, 0)
            return status


def exit_status(status):
    result = os.waitstatus_to_exitcode(status)
    return 128 - result if result < 0 else result


pid, terminal = pty.fork()
if pid == 0:
    if target := os.environ.get("AWB_FIXTURE_INTERRUPT_AFTER_WRITE"):
        sys.exit(exit_status(interrupt_publication(sys.argv[1:], Path(target))))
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
            prompt = re.search(rb"Type ((?:apply|rollback) [a-f0-9]{64}) to approve this plan\.", output)
            if prompt:
                if file := os.environ.get("AWB_FIXTURE_EDIT_AT_REVIEW"):
                    with Path(file).open("ab") as changed:
                        changed.write(b"\n# Changed during review\n")
                answer = b"decline" if os.environ.get("AWB_FIXTURE_DECLINE") else prompt[1]
                os.write(terminal, answer + b"\n")
                answered = True
    else:
        os.killpg(pid, signal.SIGKILL)
        print("upgrade fixture timed out", file=sys.stderr)
finally:
    os.close(terminal)
    _, status = os.waitpid(pid, 0)
    sys.stdout.buffer.write(output)
    sys.exit(exit_status(status))
