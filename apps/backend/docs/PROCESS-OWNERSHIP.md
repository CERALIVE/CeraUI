# Backend process and network ownership

[Backend conventions](../README.md#conventions) · [Update recovery](../../../docs/UPDATE-RECOVERY.md)

## Helper retirement

Disruptive helper mutations use checked request-owned process groups, then the
baked descriptor's submitted unit jobs. Success/exit 1 is not descendant retirement;
only actual child exit plus ESRCH from the negative owned PGID settles that boundary.
Fixed root-only spawning retains child-only timeout signaling and partial output.

### Dispatch evidence

Only the runner's own pre-spawn checks/preparation/abort or Bun Error tags
`socketpair`/`fcntl`/`posix_spawn` prove no dispatch and release without probes/retries,
preserving the original error. Audited at bun-v1.4.2..v1.5.0; classification unchanged.

### Launcher identity

Bun 1.4.3 added kill-then-reap on `pidfd_open` failure (oven-sh/bun#40080, f86be9d).
Exec can still precede that throw without a handle. This, absent/unknown tags and non-Error throws
recover through the launcher's pre-exec `$$` file, never a census. The checked launcher
execs `/usr/bin/bash -c` with a builtin write-before-exec contract; write failure exits 125
before helper effects.

One UUID file is exclusively precreated in root-owned `0700`
`/run/ceralive/addon-launch/`; its retained FD survives early unlink. Normal handles
never read it. A valid identity (2 to 2147483647) uses group-plus-unit proof; invalid/unreadable
bytes stay UNKNOWN.

Empty pidfd identity releases immediately under the fixed-Bun
assumption that every naturally reachable post-exec throw reaps first; untagged/future
absence gets cancellable 100/200/400 ms re-reads, not independent death proof. Reaudit
any runtime/options change.

Cleanup follows retirement/no dispatch, best-effort and
inode-checked. First-use sweep has no current active files; crash residue is not adopted,
UUID-bound and reboot-cleared. First-observation cancellation schedules no late retry.

### Limits of the evidence

The tag proof is specific to those audited fixed options, not a generic errno whitelist.
Zombies can over-hold; session-changing descendants and delegated daemon/manager
work are outside group containment. Generic outer census and direct unit evidence
remain separate from normal group authority.

Restart clears process-local holds, not proof of external completion;
the service cgroup's mixed kill policy still applies. D249/D257 and the missing total
preparation deadline are unchanged. See [update recovery](../../../docs/UPDATE-RECOVERY.md)
for the exact source anchors/limits and outstanding BOTH-board launcher/retirement/restart/pidfd drills,
including installed Bash, `/run` sandbox permissions and per-step file write/removal.

Forcing post-exec pidfd failure on an installed image needs privileged instrumentation;
unprivileged host seccomp evidence does not qualify it.

## Host uplink election

Confirmed generic family success survives a joined sibling observation exception.
An unsuccessful unbound observation exception stays UNKNOWN while repository
candidates are still observed; UNKNOWN alone never authorizes route release.
Host-uplink observers isolate repository exceptions as typed UNKNOWN and drain
submitted siblings before releasing the election flight.

UNKNOWN is never
repository success or permission to release an owned preference. Independent
generic connectivity still supplies the existing fallback. See
[`HOST-UPLINK-ELECTION.md`](../../../docs/HOST-UPLINK-ELECTION.md).

Repository success on the first/default candidate stops speculative sibling
probes. Only a failed first candidate opens a four-worker, input-ordered pool;
held preferences independently observe natural winners through that same ceiling.
Natural recovery carries its proven path identity into the serialized route
writer.

A changed/unusable natural winner or expired proof withholds deletion,
resets recovery, and keeps maintenance armed; release remains forward-only.
The coordinator delegates default-interface observation and natural-recovery
coordination to small network modules; route serialization stays in the writer.

The retained-realm kernel regression explicitly probes kernel support and prints
a skip reason when realms are erased. A mandatory target-shape regression covers
the same recovery identity without realm/classid support.
