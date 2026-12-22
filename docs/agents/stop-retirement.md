# Stop retirement

Stop admits a producer and a release target once. Closing the browser or the
engine observer does not change that admission. A browser can ask again, but
does not supply release evidence or authorize another engine mutation.

The authority flight keeps the strongest requested cause until the engine
answers it. A later press can retry an unanswered `operator` cause; an
observer reconnect alone cannot. Every write rechecks the admitted binding.
A known successor fences writes immediately, even while local cleanup or
the upgrade socket's hello is pending.

The released legacy engine serializes Stop behind an admitted Apply. Give that
Apply its full budget, preserve its actual verdict, and give the subsequent
Stop a fresh budget. The authority engine can arbitrate a targeted cut while
Apply is held. The RPC caller's deadline answers pending without ending either
engine-side operation.

| Evidence | Go Live | Local cleanup |
| --- | --- | --- |
| No matching release yet | Blocked | Wait; do not sweep a possibly live owner |
| Observer dropped | Blocked | Reattach read-only with the same admitted identity |
| Matching release on the same producer | Blocked until cleaned | Sweep once, then admit Idle; authority rechecks with a new snapshot |
| Local sweep failed | Blocked | Keep the original attempt and target, but not its old Idle as readiness. Explicit retry and background reconciliation use the same read, cleanup and post-cleanup read sequence. |
| Producer replaced before Stop confirms | Blocked until a separate handback read | Retire only the old local owner; never certify release from the replacement. |
| Matched quarantine | Blocked until the same engine releases late or the streaming service restarts | Keep the typed failure even if local cleanup also fails. Never resend Stop. |
| Same authority instance, fresh Idle and vacancy, `last_end` naming this stream as `quarantined` | Reopens after local handback | The work that outlasted the engine's limit has released everything. Admission only: the old Stop stays failed. |
| Different authority instance, fresh Idle and vacancy | Reopens after local handback | Missing or mismatched history does not block this admission-only read, including if the old Stop reply was lost. |
| Instance-less legacy engine reporting fresh Idle | Reopens after local handback | A restart is not required. An old Stop still needs its own confirmation, never bare Idle. |
| Same authority instance whose vacant report names no end, or another stream's | Blocked | It may predate the Stop. It is unknown, not release. |
| Same authority instance with an unresolved Stop, or any occupied or retiring engine | Blocked | Only matching release or a later admissible handback can reopen Start. |
| Observation budget exhausted | Blocked | Keep the original proof identity; report unconfirmed rather than inferring Idle |

The instance UUID distinguishes an authority-engine restart from reconnecting
to the same process. CeraUI never examines the control socket's filesystem
identity. On a legacy engine without an instance ID, the owner policy trusts
fresh Idle for admission, not as a finding that the service restarted.
A matching `stop_settlement` UUID, not bare Idle, confirms
ordinary legacy Stop. The in-memory ticket survives browser and watcher
reconnects, not a forced CeraUI backend restart.

The quarantine recovery hold is separate from both a generic replacement fence
and the blocked-camera guard. Replugging a camera can recover that attachment
but does not clear a session quarantine. A fresh authority snapshot must show
vacancy; a legacy status read must show Idle, not a retiring or live stream.
An engine that can release late stays healthy, so nothing restarts it or drops
a connection. The settled-engine monitor takes the fresh snapshot every 15 s
while the hold lasts. An engine without late release never reports vacancy
after a quarantine, so only its replacement reopens Start.
These are admission facts only. CeraUI does not automatically start a stream,
and the engine makes the final admission decision on a fresh Start.

`canReadStopHandback` owns the admission-only identity rule. Cold
attach can diagnose retained quarantine from a current authority snapshot.
A quarantine found that way, or after a failed Start, holds the same record as
a Stop and reopens on the same evidence. Each held read first settles a Start
reservation still owed: a replaced engine cannot owe one, and without that
step its vacancy could never clear the launch record.
Matching history can still identify quarantine when replacement happens before
the old Stop reply. Neither path invents a historical success. After handback,
Live shows “Stop not confirmed” until another stream is live.

Stop admission retains one record for the original attempt. A retry can read
that record; it cannot create a second Stop write from an old legacy reply.
The post-cleanup read uses a new subscription, not the vacancy that permitted
cleanup. A dispatched legacy Stop keeps the connection factory that sent it
for that read. A capture-parked legacy Stop that has not been sent can settle
from the current run's own Idle frame; neither an authority retirement nor
a reconnect to a successor gets that shortcut. A later confirmed release
requires the original target, not successor history. A handback opens Start
without confirming the old request.

Live separates the history it displays from the evidence a pending claim can
consume. A handback has an opaque `stop_outcome_id`; a new Stop claim records
the previously observed ID and accepts only fresh, current-link evidence.
The backend discards the prior display outcome when another stream generation
begins or a new Stop is admitted. Older backends without the ID can still
qualify a newly delivered recovery flag, not a flag the claim inherited.

Stop intent disarms restoration immediately. System Events report the Stop's
terminal outcome separately; a repeated Stop on Idle is not another stream
end. The duration may be absent for a session adopted after backend startup.
While restoration is armed, an acknowledged camera switch updates the same
restore record whether it came from Live's picker or Apply. The source and
stable ID move together; the picker does not overwrite the running pipeline.
Timing belongs to the local stream generation, not the Events emitter.
Passive loss retains that generation's timing while it waits for cleanup and
positive end evidence, including across Apply. An externally adopted
successor has no known start time and cannot inherit the previous duration.
