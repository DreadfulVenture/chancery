"""Suite-wide environment, armed before any test module imports the daemon.

Write auth (DV-268) is fail-secure: a daemon with no credential configured
refuses every state-changing call. The tests that exercise credentialed
behavior stamp their fixtures from the daemon's own constant, so the suite
needs the constant armed — a deployment-style MEMORY_DAEMON_TOKEN in the
environment wins; the suite's own value covers a shell that set nothing.
"""

import os

os.environ.setdefault("MEMORY_DAEMON_TOKEN", "suite-token")
