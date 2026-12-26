## 📦 Dependency Chain

APT can install missing dependencies from configured repositories. `dpkg` alone does not fetch dependencies.

```
ceralive-device
├── cerastream (>> 2026.12.0)
├── systemd (>= 257)
├── udev, adduser, sudo, util-linux, procps (pkill)
├── gpgv, debian-archive-keyring
├── network-manager (nmcli)
├── modemmanager (mmcli)
└── mobile-broadband-provider-info (APN database)
```
