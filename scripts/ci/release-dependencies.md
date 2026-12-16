## 📦 Dependency Chain

Installing `ceralive-device` will automatically pull in all dependencies:

```
srt (SRT library with bonding)
gstlibuvcsrc ─────┤
                  │
                  └── ceralive-device (this package)
                        ├── Depends: cerastream (>= 2026.12.0)
                        ├── Depends: cerastream-ipc-1
                        ├── Depends: network-manager (nmcli)
                        └── Depends: modemmanager (mmcli)
```
