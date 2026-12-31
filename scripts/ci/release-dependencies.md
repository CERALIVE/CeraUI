## 📦 Dependency Chain

APT can install missing dependencies from configured repositories. `dpkg` alone does not fetch dependencies.

```
ceralive-device
├── cerastream (>> 2026.12.0)
├── systemd (>= 257)
├── udev, adduser, sudo, util-linux, procps (pkill)
├── gpgv, debian-archive-keyring
├── network-manager (nmcli)
└── modemmanager (mmcli)
```

### Offline APN Help payload

`ceralive-device` ships `/usr/share/ceralive/carriers/v1.json` and
`/usr/share/doc/ceralive-device/carriers/THIRD_PARTY_NOTICES.txt` as data
files (0644), not package dependencies. Both builders use `stage-carriers.sh`.
The backend embeds the reviewed catalog digest. Neither the browser bundle
nor a monthly report supplies the installed data. See the
[catalog maintenance guide](../carrier-catalog/README.md).
